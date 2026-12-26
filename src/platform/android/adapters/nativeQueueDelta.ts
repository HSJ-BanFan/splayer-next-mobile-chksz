import type { PlaybackContext, Track, TrackFee } from "@shared/types/player";
import { insertManyToQueue, queue, queueEntries, queueGeneration } from "@/stores/queue";
import { useStatusStore } from "@/stores/status";
import { trackIdentity } from "@/utils/track/identity";
import type { NativeAppendedTrackDelta } from "../plugins/player";
import { playerPlugin } from "../plugins/player";
import {
  extendPlaybackOccurrenceQueue,
  getPlaybackOccurrenceSnapshot,
  type PlaybackOccurrenceBinding,
} from "./playbackOccurrence";

/** 单次可落地的增量曲目上限，与原生 delta 缓存容量保持一致 */
const MAX_DELTA_TRACKS = 64;

/** 增量落地结果 */
export interface NativeDeltaApplyResult {
  /** 本次新插入 Pinia 队列的曲目数 */
  inserted: number;
  /** 新插入下标与原生 mediaId 的绑定关系 */
  bindings: PlaybackOccurrenceBinding[];
}

/** 合并并发触发的原生增量落地 */
let applying: Promise<NativeDeltaApplyResult> | null = null;

/**
 * 将原生桥接返回的轻量 Track JSON 解析为队列曲目
 * @param delta - 单条待同步增量
 * @returns 可落入 Pinia 队列的 Track，字段不合法时返回 null
 */
const parseDeltaTrack = (delta: NativeAppendedTrackDelta): Track | null => {
  const raw = delta.track;
  if (!raw || typeof raw !== "object") return null;
  const rawId = raw.id;
  const id =
    typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : delta.trackId;
  if (!id || id !== delta.trackId) return null;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) return null;
  const artists: Track["artists"] = [];
  if (Array.isArray(raw.artists)) {
    for (const item of raw.artists) {
      if (!item || typeof item !== "object") continue;
      const artist = item as { id?: unknown; name?: unknown };
      const name = typeof artist.name === "string" ? artist.name.trim() : "";
      if (!name) continue;
      const artistId =
        typeof artist.id === "string" || typeof artist.id === "number"
          ? String(artist.id)
          : undefined;
      artists.push(artistId ? { id: artistId, name } : { name });
    }
  }
  const albumRaw =
    raw.album && typeof raw.album === "object"
      ? (raw.album as { id?: unknown; name?: unknown; cover?: unknown })
      : null;
  const albumName = typeof albumRaw?.name === "string" ? albumRaw.name.trim() : "";
  const albumCover = typeof albumRaw?.cover === "string" ? albumRaw.cover.trim() : "";
  const albumId =
    typeof albumRaw?.id === "string" || typeof albumRaw?.id === "number" ? String(albumRaw.id) : "";
  const cover = typeof raw.cover === "string" ? raw.cover.trim() : "";
  const durationValue = Number(raw.duration);
  const algorithm =
    typeof raw.algorithm === "string" && raw.algorithm.trim()
      ? raw.algorithm.trim()
      : typeof delta.algorithm === "string" && delta.algorithm.trim()
        ? delta.algorithm.trim()
        : undefined;
  const recommended =
    typeof raw.recommended === "boolean"
      ? raw.recommended
      : typeof delta.recommended === "boolean"
        ? delta.recommended
        : undefined;
  const moreRcmd = raw.moreRcmd === true || delta.moreRcmd === true;
  const feeValue = Number(raw.fee);
  const track: Track = {
    id,
    source: "netease",
    title,
    artists,
    duration: Number.isFinite(durationValue) && durationValue > 0 ? Math.round(durationValue) : 0,
    ...(albumRaw && albumName
      ? {
          album: {
            ...(albumId ? { id: albumId } : {}),
            name: albumName,
            ...(albumCover ? { cover: albumCover } : {}),
          },
        }
      : {}),
    ...(cover ? { cover } : {}),
    ...(moreRcmd ? { moreRcmd: true } : {}),
    ...(recommended !== undefined ? { recommended } : {}),
    ...(algorithm ? { algorithm } : {}),
    ...(Number.isInteger(feeValue) && [0, 1, 4, 8].includes(feeValue)
      ? { fee: feeValue as TrackFee }
      : {}),
  };
  if (delta.itemKey && delta.itemKey !== trackIdentity(track)) return null;
  return track;
};

/**
 * 把未确认的原生追加曲目按顺序落入 Pinia 队列，并在落地后确认 delta
 *
 * 确认前校验队列代次与心动模式状态，中途清空队列/退出心动模式会放弃且不 ack，
 * 以便下次回前台或重建后重放；重复调用幂等，不触发 `playerPlugin.load`
 * @returns 本次插入数量与 mediaId 绑定关系
 */
const runApplyNativeAppendedTracks = async (): Promise<NativeDeltaApplyResult> => {
  const empty: NativeDeltaApplyResult = { inserted: 0, bindings: [] };
  const status = useStatusStore();
  if (!status.heartMode) return empty;
  if (typeof playerPlugin.nativeAppendedTracks !== "function") return empty;

  const generationBefore = queueGeneration.value;
  const lengthBefore = queue.value.length;
  let response: Awaited<ReturnType<typeof playerPlugin.nativeAppendedTracks>>;
  try {
    response = await playerPlugin.nativeAppendedTracks();
  } catch (error) {
    console.warn("[android:player] 读取原生追加曲目增量失败", error);
    return empty;
  }
  if (!response || !Array.isArray(response.tracks)) return empty;
  // 请求期间退出心动模式、清空或替换队列时必须放弃，且不能 ack 让增量可重放
  if (!status.heartMode) return empty;
  if (queueGeneration.value !== generationBefore || queue.value.length !== lengthBefore) {
    return empty;
  }

  const occurrence = getPlaybackOccurrenceSnapshot();
  const mappedMediaIds = new Set(occurrence.keys);
  const existingTrackIds = new Set(queue.value.map((track) => track.id));
  const inserted: Track[] = [];
  const bindings: PlaybackOccurrenceBinding[] = [];
  const pending = response.tracks.slice(-MAX_DELTA_TRACKS);
  for (const delta of pending) {
    if (!delta || typeof delta.mediaId !== "string" || !delta.mediaId.trim()) continue;
    const mediaId = delta.mediaId.trim();
    // 已绑定过该 mediaId 说明增量已在队列落地，跳过插入等待幂等确认
    if (mappedMediaIds.has(mediaId)) continue;
    const track = parseDeltaTrack(delta);
    if (!track) continue;
    if (existingTrackIds.has(track.id)) continue;
    existingTrackIds.add(track.id);
    mappedMediaIds.add(mediaId);
    inserted.push(track);
    bindings.push({ index: lengthBefore + inserted.length - 1, mediaId });
  }

  if (inserted.length > 0) {
    const baseContext = queueEntries.value[0]?.context ?? status.currentPlaybackContext;
    const context: PlaybackContext = baseContext
      ? { ...baseContext, heartMode: true }
      : { provider: "netease", originType: "playlist", originId: "", heartMode: true };
    insertManyToQueue(inserted, lengthBefore, context);
    extendPlaybackOccurrenceQueue(
      queue.value.map((track) => trackIdentity(track)),
      bindings,
    );
  }

  const revision =
    typeof response.revision === "number" && Number.isFinite(response.revision)
      ? Math.trunc(response.revision)
      : 0;
  if (revision > 0 && typeof playerPlugin.ackNativeQueueDelta === "function") {
    try {
      await playerPlugin.ackNativeQueueDelta({ revision });
    } catch (error) {
      console.warn("[android:player] 确认原生追加曲目增量失败", error);
    }
  }
  return { inserted: inserted.length, bindings };
};

/**
 * 落地原生后台追加且尚未确认的曲目，合并并发触发请求
 * @returns 本次插入数量与 mediaId 绑定关系
 */
export const applyNativeAppendedTracks = (): Promise<NativeDeltaApplyResult> => {
  if (applying) return applying;
  const run = runApplyNativeAppendedTracks()
    .catch((error: unknown) => {
      console.warn("[android:player] 落地原生追加曲目失败", error);
      return { inserted: 0, bindings: [] };
    })
    .finally(() => {
      if (applying === run) applying = null;
    });
  applying = run;
  return run;
};
