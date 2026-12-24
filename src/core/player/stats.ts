/**
 * 播放统计采集:累计每首歌的实际收听时长,结算后写入主进程 play_history 表
 *
 * 会话由两个 watcher 驱动:
 * - media.track 身份变化 → 结算旧会话、为新曲开会话
 * - status.state 进出 playing → 累计 / 暂停墙钟计时
 *
 * 单曲循环不切歌,由 events.ts 的 ended 分支显式调 onTrackEnded(true) 把每圈断成独立会话。
 * 墙钟用 Date.now() 差值,不依赖定时器与 position 事件,窗口隐藏时也准确。
 */

import type { Track } from "@shared/types/player";
import type { PlayEventInput } from "@shared/types/stats";
import { trackIdentity } from "@/utils/track/identity";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";

/** 低于此收听时长不记录 */
const MIN_RECORD_MS = 5000;

interface Session {
  track: Track;
  /** 本次播放开始 unix ms */
  startedAt: number;
  /** 已累计的收听墙钟毫秒 */
  listenedMs: number;
  /** 进入 playing 的墙钟时刻 */
  playingSince: number | null;
}

let session: Session | null = null;
let installed = false;
let stopTrackWatch: (() => void) | null = null;
let stopStateWatch: (() => void) | null = null;

/**
 * 曲目身份标识，跨源、账号修订与 CUE 分轨不能记到同一会话
 * @param track - 当前曲目
 * @returns 可比较的稳定身份
 */
const trackKey = (track: Track): string => trackIdentity(track);

/** 把进行中的 playing 区间结清进 listenedMs */
const settle = (): void => {
  if (!session || session.playingSince === null) return;
  session.listenedMs += Date.now() - session.playingSince;
  session.playingSince = null;
};

/** 为指定曲目开新会话 */
const begin = (track: Track, playing: boolean): void => {
  const now = Date.now();
  session = { track, startedAt: now, listenedMs: 0, playingSince: playing ? now : null };
};

/** 结算当前会话并落库 */
const finalize = (): void => {
  if (!session) return;
  settle();
  const { track, startedAt, listenedMs } = session;
  session = null;
  if (listenedMs < MIN_RECORD_MS) return;
  window.api.stats.recordPlay({ track, startedAt, listenedMs });
};

/** 退出前结算最后一首，卸载时按同一引用移除监听 */
const flushOnUnload = (): void => finalize();

/**
 * 读取进行中会话的当前进度，不改变会话状态
 *
 * 会话要等切歌或退出才落库，统计页打开时靠这份快照显示正在播的这一首
 * @returns 已达记录门槛时返回会话快照，否则返回 null
 */
export const peekLivePlay = (): PlayEventInput | null => {
  if (!session) return null;
  const listenedMs =
    session.playingSince === null
      ? session.listenedMs
      : session.listenedMs + (Date.now() - session.playingSince);
  if (listenedMs < MIN_RECORD_MS) return null;
  return { track: session.track, startedAt: session.startedAt, listenedMs };
};

/**
 * 歌曲自然播完时调用
 * @param restart - 单曲循环:结算后立即为同一首开新会话,使每圈各成一行
 * @param stoppedByTimer - 定时关闭拦下本轮重播:为待恢复的同曲建立暂停会话,恢复播放后再开始计时
 */
export const onTrackEnded = (restart: boolean, stoppedByTimer = false): void => {
  finalize();
  if (stoppedByTimer) {
    const track = useMediaStore().track;
    if (track) begin(track, false);
    return;
  }
  if (!restart) return;
  const track = useMediaStore().track;
  if (track) begin(track, true);
};

/**
 * 安装播放统计累加器
 */
export const installPlayStats = (): void => {
  if (installed) return;
  installed = true;
  const media = useMediaStore();
  const status = useStatusStore();

  // 曲目身份变化:结算旧会话,为新曲开会话
  stopTrackWatch = watch(
    () => (media.track ? trackKey(media.track) : null),
    () => {
      finalize();
      if (media.track) begin(media.track, status.state === "playing");
    },
  );

  // 播放态变化:在同一会话内累计 / 暂停计时
  stopStateWatch = watch(
    () => status.state,
    (state) => {
      if (!session) return;
      if (state === "playing") {
        if (session.playingSince === null) session.playingSince = Date.now();
      } else {
        settle();
      }
    },
  );

  // 退出前刷出最后一首
  window.addEventListener("beforeunload", flushOnUnload);
};

/** 卸载播放统计累加器，移除监听并结算当前会话 */
export const disposePlayStats = (): void => {
  if (!installed) {
    finalize();
    return;
  }
  installed = false;
  stopTrackWatch?.();
  stopTrackWatch = null;
  stopStateWatch?.();
  stopStateWatch = null;
  window.removeEventListener("beforeunload", flushOnUnload);
  finalize();
};
