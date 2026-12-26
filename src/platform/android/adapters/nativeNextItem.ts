import type { Track } from "@shared/types/player";
import { resolveTrackCover } from "@shared/utils/track";
import { watch } from "vue";
import { getNextTrackCandidate } from "@/core/player/candidate";
import { getRemovedTrackIds } from "@/core/player/heartMode";
import { resolveTrackSource, type ResolvedTrackSource } from "@/services/audioSource";
import { queue, queueEntries } from "@/stores/queue";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import { useUserStore } from "@/stores/user";
import type { QualityLevel } from "@/utils/quality";
import { trackIdentity } from "@/utils/track/identity";
import { ANDROID_CLIENT } from "../online/netease/config";
import { getDeviceId, getNuid } from "../online/netease/session";
import {
  playerPlugin,
  type NativeNextItemOptions,
  type NativeHeartModeConfigOptions,
  type NativeQueueSnapshotOptions,
  type NativeResolveConfigOptions,
  type NativeTrackPluginInfo,
  type NativeTrackStub,
} from "../plugins/player";
import { isLocalMediaUrl, toNativeMediaUrl } from "./localMediaUri";
import { getPlaybackOccurrenceKey, syncPlaybackOccurrenceQueue } from "./playbackOccurrence";
import { resolveStreamingPlaybackSource } from "./streaming";

/**
 * 原生播放窗口预置
 *
 * 渲染层退到后台会被系统冻结，队列推进、切歌和通知栏按钮随之停摆；
 * 这里把当前播放模式算出的后续若干首一次性交给原生，曲尾由 Media3 自己连播，
 * 渲染层醒来后再按 mediaId 对齐，不重复推进也不漏播
 */

/** 本地文件窗口上限，地址不会过期，可以多预置几首 */
const LOCAL_WINDOW_SIZE = 10;

/**
 * 在线源窗口上限
 *
 * Android WebView 退到后台后可能长时间挂起 JS 回调（实测未被 OEM 冻结也会停止补窗），
 * 扩大到 6 首（约 18-24 分钟）并配合滚动补窗与原生看门狗，
 * 避免后台连播两首后因窗口耗尽直接停播
 */
const REMOTE_WINDOW_SIZE = 6;

/** 在线窗口剩余后续曲目少于该值时触发滚动补窗，防止退后台前窗口已见底 */
const REMOTE_REFILL_THRESHOLD = 3;

/** 推送到原生的元数据队列存根上限，覆盖长歌单后台连播同时控制桥接与内存体积 */
const MAX_NATIVE_QUEUE_STUBS = 200;

/** 心动续推全量队列身份上限，与原生接口的 200 首限制对齐，控制桥接与去重集合体积 */
const MAX_NATIVE_HEART_TRACK_IDS = 200;

/** 已知本机缓存/下载 URI 内存缓存上限，避免长期运行无限增长 */
const MAX_KNOWN_LOCAL_URLS = 500;

/** 单个 plugin 存根携带的轻量 musicInfo 最大 UTF-8 字节数，防止 200 条快照膨胀 */
const MAX_PLUGIN_MUSIC_INFO_BYTES = 2048;

/** 允许透传给原生后台沙箱的插件标识字段白名单 */
const PLUGIN_SCALAR_KEYS = [
  "id",
  "songmid",
  "songId",
  "hash",
  "strMediaMid",
  "mediaMid",
  "mid",
  "albumId",
  "albumMid",
  "albumName",
  "albumAudioId",
  "album_audio_id",
  "copyrightId",
  "copyright_id",
  "contentId",
  "rid",
  "musicrid",
  "interval",
  "img",
  "picUrl",
  "name",
  "singer",
  "artist",
] as const;

/** 超长时回退保留的最小核心取址标识键 */
const PLUGIN_CORE_KEYS = [
  "id",
  "songmid",
  "songId",
  "hash",
  "strMediaMid",
  "mediaMid",
  "albumAudioId",
  "copyrightId",
  "rid",
  "musicrid",
] as const;

/**
 * 仅挑选对象中白名单内的标量字段，过滤大字段与嵌套结构
 * @param raw - 待裁剪对象
 * @param keys - 允许保留的键名集合
 * @returns 紧凑标量键值表
 */
const pickScalarFields = (
  raw: Record<string, unknown> | undefined,
  keys: readonly string[],
): Record<string, string | number | boolean> => {
  const out: Record<string, string | number | boolean> = {};
  if (!raw) return out;
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) out[key] = trimmed.length > 256 ? trimmed.slice(0, 256) : trimmed;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === "boolean") {
      out[key] = value;
    }
  }
  return out;
};

/**
 * 构造独立插件曲目的轻量身份与取址标识快照，单条严格限长
 * @param track - 曲目对象
 * @returns 紧凑的 pluginInfo，非插件曲目或缺少归属信息时返回 undefined
 */
const compactPluginInfoForTrack = (track: Track): NativeTrackPluginInfo | undefined => {
  if (track.source !== "plugin" || !track.plugin?.pluginId || !track.plugin?.source) {
    return undefined;
  }
  const rawMusicInfo = track.plugin.musicInfo as Record<string, unknown> | undefined;
  const rawExtra =
    rawMusicInfo?.extra && typeof rawMusicInfo.extra === "object"
      ? (rawMusicInfo.extra as Record<string, unknown>)
      : undefined;
  const rawMeta =
    rawMusicInfo?.meta && typeof rawMusicInfo.meta === "object"
      ? (rawMusicInfo.meta as Record<string, unknown>)
      : undefined;

  // 先合并 extra 再叠加顶层字段，避免把原始搜索响应里的歌词/冗余对象塞进快照
  const mergedScalars: Record<string, unknown> = {
    ...pickScalarFields(rawExtra, PLUGIN_SCALAR_KEYS),
    ...pickScalarFields(rawMusicInfo, PLUGIN_SCALAR_KEYS),
  };
  const metaScalars = pickScalarFields(rawMeta, PLUGIN_SCALAR_KEYS);
  if (Object.keys(metaScalars).length > 0) mergedScalars.meta = metaScalars;

  let musicInfo: Record<string, unknown> | undefined;
  if (Object.keys(mergedScalars).length > 0) {
    const encoder = new TextEncoder();
    if (encoder.encode(JSON.stringify(mergedScalars)).byteLength <= MAX_PLUGIN_MUSIC_INFO_BYTES) {
      musicInfo = mergedScalars;
    } else {
      const minimal = pickScalarFields(mergedScalars, PLUGIN_CORE_KEYS);
      if (
        Object.keys(minimal).length > 0 &&
        encoder.encode(JSON.stringify(minimal)).byteLength <= MAX_PLUGIN_MUSIC_INFO_BYTES
      ) {
        musicInfo = minimal;
      }
    }
  }
  return {
    pluginId: track.plugin.pluginId,
    source: track.plugin.source,
    ...(musicInfo ? { musicInfo } : {}),
  };
};

/** 项目音质档位映射到网易云 song/url v1 level 参数 */
const NETEASE_LEVEL_BY_QUALITY: Record<QualityLevel, string> = {
  lq: "standard",
  sq: "higher",
  hq: "exhigh",
  lossless: "lossless",
  "hi-res": "hires",
};

/** 运行时总开关，默认开启，供紧急降级或测试关闭原生后台 JIT 取址 */
let nativeBackgroundResolverEnabled = true;

/** 原生元数据队列快照递增代次，以时间基准起步，WebView 重建后仍可高于旧实例 */
let snapshotGeneration = Date.now() * 1_000;

/** 上一次推送给原生的快照签名，未变化时跳过重复桥接 */
let lastSnapshotSignature = "";

/** 上一次推送给原生的取址配置签名，未变化时跳过重复桥接 */
let lastResolveConfigSignature = "";

/** 上一次推送给原生的心动模式续推配置签名，未变化时跳过重复桥接 */
let lastHeartModeConfigSignature = "";

/** 已确认落盘的曲目本机 URI 缓存，键为规范曲目身份，只保存通过 isLocalMediaUrl 校验的地址 */
const knownLocalUrls = new Map<string, string>();

/** 已预置的窗口曲目标识，顺序与原生队列一致 */
let armedIds: string[] = [];

/** 已预置窗口是否覆盖完整一轮队列 */
let armedLoop = false;

/** 预置批次，异步解析返回时用于丢弃过期结果 */
let armToken = 0;

/** 当前预置窗口里已解析的曲目与歌词归属键，供通知栏预取时间轴 */
let armedLyricItems: ArmedLyricItem[] = [];

/** 等歌词时间轴的订阅方，窗口变化后通知它们重新预取 */
const lyricWindowListeners = new Set<(items: readonly ArmedLyricItem[]) => void>();

/** 预置窗口里的一个曲目：歌词归属键加曲目真值 */
export interface ArmedLyricItem {
  /** 与原生窗口项绑定的歌词归属键 */
  lyricKey: string;
  /** 原生窗口项的播放身份（occurrence mediaId） */
  trackId: string;
  /** 曲目 */
  track: Track;
}

/** 是否已安装队列联动 */
let bound = false;

/** 解析后的可播放地址 */
interface PlayableSource {
  url: string;
  headers?: Record<string, string>;
  /** 在线源地址带时效，需要限制预置深度 */
  remote: boolean;
}

/** 窗口候选：曲目与其在队列里的准确位置 */
interface NextWindowEntry {
  track: Track;
  index: number;
}

/**
 * 挑选原生可读取的封面地址，与通知栏推送保持同一规则
 * @param cover - 渲染层封面地址
 * @returns 原生可直接读取的地址，不可用时为 null
 */
const nativeCoverUrl = (cover: string | undefined): string | null => {
  if (!cover) return null;
  if (cover.startsWith("file:")) return cover;
  if (cover.startsWith("/")) return cover;
  return cover.startsWith("http") ? cover : null;
};

/**
 * 判断已解析的音源是否落在本机（本地文件、已下载或磁盘缓存）
 * @param resolved - 音源解析结果
 * @returns 命中本机文件时返回 true，不计入在线窗口上限
 */
const isLocalResolvedSource = (resolved: ResolvedTrackSource): boolean =>
  Boolean(resolved.fromCache) ||
  resolved.provider === "local" ||
  resolved.provider === "download" ||
  resolved.provider === "cache" ||
  isLocalMediaUrl(resolved.source);

/**
 * 记录已确认的本机稳定 URI（本地文件 / 已下载 / 磁盘缓存），超限时淘汰最早条目
 * @param identity - 规范曲目身份
 * @param url - 已归一化的原生本机 URI
 */
const rememberKnownLocalUrl = (identity: string, url: string): void => {
  if (!identity || !isLocalMediaUrl(url)) return;
  knownLocalUrls.delete(identity);
  knownLocalUrls.set(identity, url);
  while (knownLocalUrls.size > MAX_KNOWN_LOCAL_URLS) {
    const oldest = knownLocalUrls.keys().next().value;
    if (oldest === undefined) break;
    knownLocalUrls.delete(oldest);
  }
};

/**
 * 读取曲目已知的本机稳定 URI（零异步 I/O，绝不返回会过期的在线链接）
 * @param track - 目标曲目
 * @returns 原生可读的 `file://` 或 `content://` 地址，无本机文件时为 undefined
 */
const knownLocalUrlForTrack = (track: Track): string | undefined => {
  if (track.source === "local") {
    const raw = track.cueAudioPath ?? track.path;
    if (raw && isLocalMediaUrl(raw)) return toNativeMediaUrl(raw);
    return undefined;
  }
  const cached = knownLocalUrls.get(trackIdentity(track));
  return cached && isLocalMediaUrl(cached) ? cached : undefined;
};

/**
 * 推导当前播放模式标识，随快照同步给原生用于日志与策略识别
 * @returns 播放模式字符串
 */
const resolveNativePlayMode = (): string => {
  const status = useStatusStore();
  if (status.fmMode) return "fm";
  if (status.repeatMode === "one") return "one";
  if (status.heartMode) return "heart";
  if (status.shuffleMode) return "shuffle";
  return status.repeatMode;
};

/**
 * 判断是否禁止后续窗口越过真实队尾绕回队首
 *
 * 心动模式开启自动续推时，真实队尾要留给原生续推触发；
 * 窗口提前绕回队首会被原生计入尾部，掩盖真实剩余曲目数
 * @param status - 播放状态中的心动模式开关
 * @returns 禁止绕回时返回 true
 */
const shouldHoldHeartTail = (status: { heartMode: boolean; heartModeWantMore: boolean }): boolean =>
  status.heartMode && status.heartModeWantMore;

/**
 * 沿当前播放模式收集最多 200 首曲目的元数据存根（从当前曲目起步）
 * @returns 存根序列与是否构成整轮循环
 */
const collectNativeQueueStubs = (): {
  stubs: NativeTrackStub[];
  currentMediaId: string;
  currentIndex: number;
  loopWindow: boolean;
  queueLength: number;
} => {
  const status = useStatusStore();
  const settings = useSettingsStore();
  const list = queue.value;
  if (
    list.length === 0 ||
    status.playIndex < 0 ||
    status.playIndex >= list.length ||
    status.fmMode ||
    status.repeatMode === "one" ||
    status.state === "stopped" ||
    status.state === "idle"
  ) {
    return { stubs: [], currentMediaId: "", currentIndex: -1, loopWindow: false, queueLength: 0 };
  }
  syncPlaybackOccurrenceQueue(
    list.map((track) => trackIdentity(track)),
    status.playIndex,
  );
  const currentMediaId = getPlaybackOccurrenceKey(status.playIndex);
  if (!currentMediaId) {
    return { stubs: [], currentMediaId: "", currentIndex: -1, loopWindow: false, queueLength: 0 };
  }

  const context = {
    queue: list,
    fmMode: status.fmMode,
    heartMode: status.heartMode,
    heartModeWantMore: status.heartModeWantMore,
    playedOnce: status.heartMode ? queueEntries.value.map((item) => Boolean(item.playedOnce)) : [],
    skipKeywordsSongs: settings.preset.skipKeywordsSongs,
    skipTrackKeywords: settings.preset.skipTrackKeywords,
    shuffleMode: status.shuffleMode,
  };
  const entries: NextWindowEntry[] = [{ track: list[status.playIndex], index: status.playIndex }];
  const visited = new Set<number>([status.playIndex]);
  const holdTail = shouldHoldHeartTail(status);
  let index = status.playIndex;
  let covered = false;
  for (let step = 1; step < MAX_NATIVE_QUEUE_STUBS; step += 1) {
    const next = getNextTrackCandidate({ ...context, playIndex: index });
    if (!next) break;
    // 心动续推模式只收集真实队尾，绕回队首会被原生计入尾部而迟迟不触发续推
    if (holdTail && next.index <= index) break;
    if (visited.has(next.index)) {
      covered = next.index === status.playIndex;
      break;
    }
    visited.add(next.index);
    entries.push({ track: next.track, index: next.index });
    index = next.index;
  }

  const stubs: NativeTrackStub[] = [];
  for (const entry of entries) {
    const mediaId = getPlaybackOccurrenceKey(entry.index);
    if (!mediaId) continue;
    const { track } = entry;
    const localUrl = knownLocalUrlForTrack(track);
    const pluginInfo = compactPluginInfoForTrack(track);
    stubs.push({
      mediaId,
      itemKey: trackIdentity(track),
      trackId: track.id,
      ...(track.mediaId ? { trackMediaId: track.mediaId } : {}),
      ...(track.extId ? { trackExtId: track.extId } : {}),
      ...(track.album?.id ? { albumId: track.album.id } : {}),
      ...(pluginInfo ? { pluginInfo } : {}),
      platform: track.source,
      title: track.title,
      artist: track.artists.map((artist) => artist.name).join(" / "),
      album: track.album?.name ?? "",
      duration: track.duration ?? 0,
      coverUrl: nativeCoverUrl(resolveTrackCover(track)),
      ...(localUrl ? { localUrl } : {}),
      queueIndex: entry.index,
      source: track.source,
    });
  }
  const loopWindow = !holdTail && covered && status.repeatMode === "list" && stubs.length > 1;
  return {
    stubs,
    currentMediaId,
    currentIndex: status.playIndex,
    loopWindow,
    queueLength: list.length,
  };
};

/**
 * 将不含在线直链的元数据队列快照推送给原生，供后台冻结后原生 JIT 按需补窗
 * @param forceEmpty - 为 true 时清空原生元数据队列（如停止、单曲循环、FM 模式）
 */
export const syncNativeQueueSnapshot = async (forceEmpty = false): Promise<void> => {
  const playMode = resolveNativePlayMode();
  const collected = forceEmpty
    ? { stubs: [], currentMediaId: "", currentIndex: -1, loopWindow: false, queueLength: 0 }
    : collectNativeQueueStubs();
  const signature = JSON.stringify({
    currentMediaId: collected.currentMediaId,
    currentIndex: collected.currentIndex,
    playMode,
    loopWindow: collected.loopWindow,
    queueLength: collected.queueLength,
    stubs: collected.stubs,
  });
  if (signature === lastSnapshotSignature) return;
  const payload: NativeQueueSnapshotOptions = {
    stubs: collected.stubs,
    currentMediaId: collected.currentMediaId,
    currentIndex: collected.currentIndex,
    playMode,
    loopWindow: collected.loopWindow,
    generation: ++snapshotGeneration,
    queueLength: collected.queueLength,
  };
  const previousSignature = lastSnapshotSignature;
  // 先记下本次签名，避免并发同步乱序返回时用旧签名覆盖新状态
  lastSnapshotSignature = signature;
  try {
    await playerPlugin.setNativeQueueSnapshot?.(payload);
  } catch (error) {
    if (lastSnapshotSignature === signature) {
      lastSnapshotSignature = previousSignature;
    }
    console.warn("[android:player] 同步原生元数据队列快照失败", error);
  }
};

/**
 * 切换原生后台 JIT 取址运行时总开关并立即同步给原生
 * @param enabled - 是否允许原生后台 JIT 解析网易云在线地址
 */
export const setNativeBackgroundResolverEnabled = async (enabled: boolean): Promise<void> => {
  nativeBackgroundResolverEnabled = enabled;
  await syncNativeResolveConfig();
};

/**
 * 读取当前网易云设备标识与音质配置并同步给原生后台取址器
 */
export const syncNativeResolveConfig = async (): Promise<void> => {
  const settings = useSettingsStore();
  const songLevel = settings.player.songLevel;
  const level = NETEASE_LEVEL_BY_QUALITY[songLevel] ?? "exhigh";
  const encodeType = level === "vivid" ? "mp3" : "flac";
  let deviceId = "";
  let nuid = "";
  try {
    deviceId = getDeviceId();
    nuid = getNuid();
  } catch {
    // 极简测试环境缺少 localStorage 时留空，原生侧会兜底生成
  }
  const payload: NativeResolveConfigOptions = {
    enabled: nativeBackgroundResolverEnabled,
    nativeBackgroundResolverEnabled,
    deviceId,
    nuid,
    level,
    encodeType,
    osver: ANDROID_CLIENT.osver,
    appver: ANDROID_CLIENT.appver,
    channel: ANDROID_CLIENT.channel,
  };
  const signature = JSON.stringify(payload);
  if (signature === lastResolveConfigSignature) return;
  try {
    await playerPlugin.setNativeResolveConfig?.(payload);
    lastResolveConfigSignature = signature;
  } catch (error) {
    console.warn("[android:player] 同步原生后台取址配置失败", error);
  }
};

/**
 * 同步心动模式后台续推配置，完整队列身份独立于队尾播放窗口
 */
const syncNativeHeartModeConfig = async (): Promise<void> => {
  const status = useStatusStore();
  const user = useUserStore();
  const liked = user.likedPlaylistTracks ?? [];
  const firstPlayableId = liked.find((track) => track.fee !== 4)?.id;
  const queueTrackIds = new Set<string>();
  for (const track of queue.value) {
    if (track.source !== "netease") continue;
    const id = track.id.trim();
    if (!/^[0-9]+$/.test(id)) continue;
    queueTrackIds.add(id);
    if (queueTrackIds.size >= MAX_NATIVE_HEART_TRACK_IDS) break;
  }
  const payload: NativeHeartModeConfigOptions = {
    heartMode: status.heartMode,
    wantMore: status.heartModeWantMore,
    playlistId: user.likedPlaylistId ?? "",
    type: "fromPlayAll",
    count: Math.max(liked.length, user.likedSongIds?.size ?? 0, 1),
    startMusicId: firstPlayableId ?? status.currentTrack?.id ?? "",
    excludedTrackIds: getRemovedTrackIds(),
    queueTrackIds: [...queueTrackIds],
  };
  const signature = JSON.stringify(payload);
  if (signature === lastHeartModeConfigSignature) return;
  if (typeof playerPlugin.setNativeHeartModeConfig !== "function") return;
  try {
    await playerPlugin.setNativeHeartModeConfig(payload);
    lastHeartModeConfigSignature = signature;
  } catch (error) {
    console.warn("[android:player] 同步原生心动模式配置失败", error);
  }
};

/**
 * 解析曲目的原生可装载地址与鉴权头
 * @param track - 待解析曲目
 * @returns 地址、请求头与是否为在线源，无法解析时为 null
 */
const resolvePlayable = async (track: Track): Promise<PlayableSource | null> => {
  const resolved = await resolveTrackSource(track, { silent: true });
  if (!resolved?.source) return null;
  if (!resolved.source.startsWith("streaming://")) {
    const local = isLocalResolvedSource(resolved);
    const url = local ? toNativeMediaUrl(resolved.source) : resolved.source;
    if (local) rememberKnownLocalUrl(trackIdentity(track), url);
    return {
      url,
      remote: !local && /^https?:/i.test(resolved.source),
    };
  }
  const playable = await resolveStreamingPlaybackSource(resolved.source);
  const headers = Object.keys(playable.headers).length > 0 ? playable.headers : undefined;
  return { url: playable.url, headers, remote: true };
};

/**
 * 把曲目转成原生窗口项
 * @param track - 曲目
 * @param source - 已解析的可播放地址
 * @param lyricKey - 歌词归属键
 * @param mediaId - 队列位置的唯一播放身份
 * @param queueIndex - 曲目在队列里的下标
 * @returns 原生窗口项
 */
const toNextItem = (
  track: Track,
  source: PlayableSource,
  lyricKey: string,
  mediaId: string,
  queueIndex: number,
): NativeNextItemOptions => ({
  url: source.url,
  headers: source.headers,
  mediaId,
  title: track.title,
  artist: track.artists.map((artist) => artist.name).join(" / "),
  album: track.album?.name ?? "",
  duration: track.duration ?? 0,
  coverUrl: nativeCoverUrl(resolveTrackCover(track)),
  trackId: track.id,
  source: track.source,
  lyricKey,
  queueIndex,
});

/** 把当前窗口快照通知给歌词时间轴订阅方 */
const notifyLyricWindow = (): void => {
  const snapshot = armedLyricItems.slice();
  for (const listener of lyricWindowListeners) listener(snapshot);
};

/**
 * 读取最近一次预置成功的歌词窗口快照
 * @returns 窗口内曲目、歌词归属键与播放身份的副本
 */
export const getArmedLyricWindow = (): ArmedLyricItem[] => armedLyricItems.slice();

/**
 * 订阅原生预置窗口变化
 * @param listener - 收到窗口内曲目与歌词归属键快照的回调
 * @returns 取消订阅函数
 */
export const subscribeArmedLyricWindow = (
  listener: (items: readonly ArmedLyricItem[]) => void,
): (() => void) => {
  lyricWindowListeners.add(listener);
  return () => {
    lyricWindowListeners.delete(listener);
  };
};

/**
 * 按当前播放模式走出后续曲目序列
 *
 * 复用 core 的候选语义处理跳过关键词、心动模式、顺序与随机；走出队首说明绕回了一圈，
 * 此时窗口覆盖完整队列，原生可以按整表循环
 * @returns 后续曲目及其队列下标、窗口是否覆盖完整一轮队列
 */
const collectWindow = (): { items: NextWindowEntry[]; loop: boolean } => {
  const status = useStatusStore();
  const settings = useSettingsStore();
  const list = queue.value;
  const context = {
    queue: list,
    fmMode: status.fmMode,
    heartMode: status.heartMode,
    heartModeWantMore: status.heartModeWantMore,
    playedOnce: status.heartMode ? queueEntries.value.map((item) => Boolean(item.playedOnce)) : [],
    skipKeywordsSongs: settings.preset.skipKeywordsSongs,
    skipTrackKeywords: settings.preset.skipTrackKeywords,
    shuffleMode: status.shuffleMode,
  };
  const items: NextWindowEntry[] = [];
  const visited = new Set<number>([status.playIndex]);
  const holdTail = shouldHoldHeartTail(status);
  let index = status.playIndex;
  let covered = false;
  for (let step = 0; step < LOCAL_WINDOW_SIZE; step += 1) {
    const next = getNextTrackCandidate({ ...context, playIndex: index });
    if (!next) break;
    // 心动续推模式只预置真实队尾，绕回队首会阻断原生续推并挤到新推荐之前
    if (holdTail && next.index <= index) break;
    if (visited.has(next.index)) {
      covered = next.index === status.playIndex;
      break;
    }
    visited.add(next.index);
    items.push({ track: next.track, index: next.index });
    index = next.index;
  }
  const loop = !holdTail && covered && status.repeatMode === "list";
  // 绕回起点时整轮循环已经成立，把当前这首补在窗口末尾，循环才不会跳过它
  if (loop && list[status.playIndex]) {
    items.push({ track: list[status.playIndex], index: status.playIndex });
  }
  return { items, loop };
};

/**
 * 撤掉原生预置的窗口
 * @param options - 撤销选项；`clearQueueSnapshot` 为 false 时仅撤窗并保留原生队列快照
 */
export const clearNativeNextItem = async (options?: {
  clearQueueSnapshot?: boolean;
}): Promise<void> => {
  armToken += 1;
  armedIds = [];
  armedLoop = false;
  if (armedLyricItems.length > 0) {
    armedLyricItems = [];
    notifyLyricWindow();
  }
  if (options?.clearQueueSnapshot !== false) {
    await syncNativeQueueSnapshot(true);
  }
  try {
    await playerPlugin.clearNextItem();
  } catch (error) {
    console.warn("[android:player] 撤销原生播放窗口失败", error);
  }
};

/**
 * 按当前播放模式预置后续若干首到原生队列
 *
 * 单曲循环交给播放器自己循环；私人 FM 需要按当前歌曲续取新歌，原生不能替它决定；
 * 队列只剩一项时同样没有可预置的后续曲目
 */
export const armNativeNextItem = async (): Promise<void> => {
  const status = useStatusStore();
  void syncNativeHeartModeConfig();
  // 循环模式始终同步给播放器，单曲循环只有这一侧能表达
  try {
    await playerPlugin.setRepeatMode({ mode: status.repeatMode });
  } catch (error) {
    console.warn("[android:player] 同步循环模式失败", error);
  }
  if (status.fmMode || status.repeatMode === "one" || status.trackLoading) {
    await clearNativeNextItem();
    return;
  }
  if (status.state === "stopped" || status.state === "idle") {
    await clearNativeNextItem();
    return;
  }
  const holdTail = shouldHoldHeartTail(status);
  const { items, loop } = collectWindow();
  // 队列只剩一首时窗口为空，只要整轮循环成立就仍要让播放器自己循环
  if (items.length === 0 && !loop) {
    if (holdTail) {
      // 心动续推模式位于真实队尾时没有后续窗口，但必须保留当前曲快照供原生后台续推
      await clearNativeNextItem({ clearQueueSnapshot: false });
      await syncNativeQueueSnapshot();
      return;
    }
    await clearNativeNextItem();
    return;
  }
  // 队列结构变化时刷新位置身份；元数据变化不改身份，原生窗口也不需要重建
  syncPlaybackOccurrenceQueue(
    queue.value.map((track) => trackIdentity(track)),
    status.playIndex,
  );
  const itemKeys = items.map((entry) => getPlaybackOccurrenceKey(entry.index));
  if (itemKeys.some((key) => !key)) {
    await clearNativeNextItem();
    return;
  }
  void syncNativeQueueSnapshot();
  const signature = itemKeys.join("|");
  if (signature === armedIds.join("|") && loop === armedLoop) return;
  // 已预置窗口仍足够覆盖后台连播且队列尾未变化时不重复解析，避免切歌时频繁请求直链
  const upcomingKey = itemKeys[0];
  const tailIndex = upcomingKey ? armedIds.indexOf(upcomingKey) : -1;
  const remaining = tailIndex >= 0 ? armedIds.length - tailIndex - 1 : -1;
  const ringAlreadyArmed =
    loop && armedLoop && tailIndex >= 0 && armedIds.length === itemKeys.length;
  // 心动续推模式的目标窗口触及真实队尾时必须严格对齐，不能沿用旧窗口里多出的绕回曲目
  const touchesTail = items[items.length - 1]?.index === queue.value.length - 1;
  const tailExact =
    tailIndex >= 0 &&
    armedIds.length - tailIndex === itemKeys.length &&
    itemKeys.every((key, offset) => armedIds[tailIndex + offset] === key);
  const canSkipRefill =
    holdTail && touchesTail
      ? tailExact
      : ringAlreadyArmed ||
        (!armedLoop &&
          tailIndex >= 0 &&
          (remaining >= REMOTE_REFILL_THRESHOLD ||
            (!loop && armedIds.length - tailIndex >= itemKeys.length)));
  if (canSkipRefill) return;

  const token = ++armToken;
  const window: NativeNextItemOptions[] = [];
  let remoteCount = 0;
  for (let index = 0; index < items.length; index += 1) {
    const { track, index: queueIndex } = items[index];
    const mediaId = itemKeys[index];
    let source: PlayableSource | null = null;
    try {
      source = await resolvePlayable(track);
    } catch (error) {
      console.warn("[android:player] 解析原生下一首失败", error);
    }
    if (token !== armToken) return;
    if (!source) break;
    if (source.remote) {
      // 在线源地址会过期，限制窗口深度并配合滚动补窗避免耗尽
      if (remoteCount >= REMOTE_WINDOW_SIZE) break;
      remoteCount += 1;
    }
    // 静态歌词属于同一首曲，规范曲目身份在多次预置间保持不变，沿用的旧媒体项也仍然对得上
    window.push(toNextItem(track, source, trackIdentity(track), mediaId, queueIndex));
  }
  if (window.length === 0 && !loop) {
    // 解析全部失败时只撤预置窗口，保留已同步的队列快照供原生后台 JIT 补窗
    await clearNativeNextItem({ clearQueueSnapshot: false });
    return;
  }
  // 有曲目解析失败时窗口不完整，整表循环会跳过没预置的曲目，此时退回不循环
  const canLoop = loop && window.length === items.length;
  try {
    const result = await playerPlugin.setNextItems({ items: window, loop: canLoop });
    if (token === armToken) {
      armedIds = window.map((item) => item.mediaId);
      armedLoop = canLoop;
      // 沿用的旧媒体项仍带上一次的归属键，必须用原生返回的实际键与曲目配对
      const armed: ArmedLyricItem[] = [];
      let cursor = 0;
      for (const entry of result?.entries ?? []) {
        while (cursor < window.length && window[cursor].mediaId !== entry.mediaId) cursor += 1;
        if (cursor >= window.length) break;
        const track = items[cursor]?.track;
        if (entry.lyricKey && track) {
          armed.push({ lyricKey: entry.lyricKey, trackId: entry.mediaId, track });
        }
        cursor += 1;
      }
      armedLyricItems = armed;
      notifyLyricWindow();
      void syncNativeQueueSnapshot();
    }
  } catch (error) {
    if (token !== armToken) return;
    armedIds = [];
    armedLoop = false;
    armedLyricItems = [];
    notifyLyricWindow();
    console.warn("[android:player] 预置原生播放窗口失败", error);
  }
};

/**
 * 监听队列与播放模式变化，重新预置播放窗口
 */
export const installNativeNextItemWatchers = (): void => {
  if (bound) return;
  bound = true;
  const status = useStatusStore();
  const settings = useSettingsStore();
  const user = useUserStore();
  void syncNativeResolveConfig();
  void syncNativeHeartModeConfig();
  watch(
    () => [settings.player.songLevel, user.isLoggedIn, user.profile?.userId] as const,
    () => {
      void syncNativeResolveConfig();
    },
    { flush: "post" },
  );
  watch(
    () =>
      [
        status.heartMode,
        status.heartModeWantMore,
        status.currentTrack?.id,
        user.likedPlaylistId,
        user.likedPlaylistTracks,
        user.likedSongIds,
        queue.value,
      ] as const,
    () => {
      void syncNativeHeartModeConfig();
    },
    { flush: "post" },
  );
  watch(
    () =>
      [
        status.playIndex,
        status.repeatMode,
        status.shuffleMode,
        status.fmMode,
        status.heartMode,
        status.heartModeWantMore,
        status.state,
        status.trackLoading,
        status.currentTrack?.id,
        queue.value,
        queueEntries.value,
        settings.preset.skipKeywordsSongs,
        settings.preset.skipTrackKeywords.join(","),
      ] as const,
    () => {
      void armNativeNextItem();
    },
    { flush: "post" },
  );
};
