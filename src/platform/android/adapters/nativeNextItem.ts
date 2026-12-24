import type { Track } from "@shared/types/player";
import { watch } from "vue";
import { getNextTrackCandidate } from "@/core/player/candidate";
import { resolveTrackSource } from "@/services/audioSource";
import { queue, queueEntries } from "@/stores/queue";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import { playerPlugin, type NativeNextItemOptions } from "../plugins/player";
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
 * 原先 2 首仅够约 6-7 分钟；扩大到 6 首（约 18-24 分钟）并配合滚动补窗与原生看门狗，
 * 避免后台连播两首后因窗口耗尽直接停播
 */
const REMOTE_WINDOW_SIZE = 6;

/** 在线窗口剩余后续曲目少于该值时触发滚动补窗，防止退后台前窗口已见底 */
const REMOTE_REFILL_THRESHOLD = 3;

/** 已预置的窗口曲目标识，顺序与原生队列一致 */
let armedIds: string[] = [];

/** 已预置窗口的曲目 id 顺序，用于判断剩余窗口是否还够播 */
let armedTrackIds: string[] = [];

/** 已预置窗口是否覆盖完整一轮队列 */
let armedLoop = false;

/** 预置批次，异步解析返回时用于丢弃过期结果 */
let armToken = 0;

/** 是否已安装队列联动 */
let bound = false;

/** 解析后的可播放地址 */
interface PlayableSource {
  url: string;
  headers?: Record<string, string>;
  /** 在线源地址带时效，需要限制预置深度 */
  remote: boolean;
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
 * 解析曲目的原生可装载地址与鉴权头
 * @param track - 待解析曲目
 * @returns 地址、请求头与是否为在线源，无法解析时为 null
 */
const resolvePlayable = async (track: Track): Promise<PlayableSource | null> => {
  const resolved = await resolveTrackSource(track, { silent: true });
  if (!resolved?.source) return null;
  if (!resolved.source.startsWith("streaming://")) {
    return { url: resolved.source, remote: /^https?:/i.test(resolved.source) };
  }
  const playable = await resolveStreamingPlaybackSource(resolved.source);
  const headers = Object.keys(playable.headers).length > 0 ? playable.headers : undefined;
  return { url: playable.url, headers, remote: true };
};

/**
 * 把曲目转成原生窗口项
 * @param track - 曲目
 * @param source - 已解析的可播放地址
 * @returns 原生窗口项
 */
const toNextItem = (track: Track, source: PlayableSource): NativeNextItemOptions => ({
  url: source.url,
  headers: source.headers,
  mediaId: track.id,
  title: track.title,
  artist: track.artists.map((artist) => artist.name).join(" / "),
  album: track.album?.name ?? "",
  duration: track.duration ?? 0,
  coverUrl: nativeCoverUrl(track.cover),
  trackId: track.id,
  source: track.source,
});

/**
 * 按当前播放模式走出后续曲目序列
 *
 * 复用 core 的候选语义处理跳过关键词、顺序与随机；走出队首说明绕回了一圈，
 * 此时窗口覆盖完整队列，原生可以按整表循环
 * @returns 后续曲目、窗口是否覆盖完整一轮队列
 */
const collectWindow = (): { items: Track[]; loop: boolean } => {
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
  const items: Track[] = [];
  const visited = new Set<number>([status.playIndex]);
  let index = status.playIndex;
  let covered = false;
  for (let step = 0; step < LOCAL_WINDOW_SIZE; step += 1) {
    const next = getNextTrackCandidate({ ...context, playIndex: index });
    if (!next) break;
    if (visited.has(next.index)) {
      covered = next.index === status.playIndex;
      break;
    }
    visited.add(next.index);
    items.push(next.track);
    index = next.index;
  }
  const loop = covered && status.repeatMode === "list";
  // 绕回起点时整轮循环已经成立，把当前这首补在窗口末尾，循环才不会跳过它
  if (loop && list[status.playIndex]) items.push(list[status.playIndex]);
  return { items, loop };
};

/**
 * 撤掉原生预置的窗口
 */
export const clearNativeNextItem = async (): Promise<void> => {
  armToken += 1;
  armedIds = [];
  armedTrackIds = [];
  armedLoop = false;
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
  const { items, loop } = collectWindow();
  // 队列只剩一首时窗口为空，只要整轮循环成立就仍要让播放器自己循环
  if (items.length === 0 && !loop) {
    await clearNativeNextItem();
    return;
  }
  const signature = items.map((track) => track.id).join("|");
  if (signature === armedIds.join("|") && loop === armedLoop) return;
  // 已预置窗口仍足够覆盖后台连播且队列尾未变化时不重复解析，避免切歌时频繁请求直链
  const upcomingId = items[0]?.id;
  const tailIndex = upcomingId ? armedTrackIds.indexOf(upcomingId) : -1;
  const remaining = tailIndex >= 0 ? armedTrackIds.length - tailIndex - 1 : -1;
  const ringAlreadyArmed =
    loop && armedLoop && tailIndex >= 0 && armedTrackIds.length === items.length;
  const canSkipRefill =
    ringAlreadyArmed ||
    (loop === armedLoop &&
      tailIndex >= 0 &&
      (remaining >= REMOTE_REFILL_THRESHOLD || armedTrackIds.length - tailIndex >= items.length));
  if (canSkipRefill) return;

  const token = ++armToken;
  const window: NativeNextItemOptions[] = [];
  let remoteCount = 0;
  for (const track of items) {
    let source: PlayableSource | null = null;
    try {
      source = await resolvePlayable(track);
    } catch (error) {
      console.warn("[android:player] 解析原生下一首失败", error);
    }
    if (token !== armToken) return;
    if (!source) break;
    if (source.remote) {
      // 在线源地址会过期，预置过深会在夜里失效，剩余曲目留给渲染层醒来后重解析
      if (remoteCount >= REMOTE_WINDOW_SIZE) break;
      remoteCount += 1;
    }
    window.push(toNextItem(track, source));
  }
  if (window.length === 0 && !loop) {
    await clearNativeNextItem();
    return;
  }
  // 有曲目解析失败时窗口不完整，整表循环会跳过没预置的曲目，此时退回不循环
  const canLoop = loop && window.length === items.length;
  armedIds = window.map((item) => item.mediaId);
  armedTrackIds = window.map((_, index) => items[index].id);
  armedLoop = canLoop;
  try {
    await playerPlugin.setNextItems({ items: window, loop: canLoop });
  } catch (error) {
    armedIds = [];
    armedLoop = false;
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
