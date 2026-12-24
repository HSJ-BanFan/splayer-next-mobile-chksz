import type { Ref, ShallowRef } from "vue";
import type { LyricLine } from "lyric-kit";

import type {
  NowPlayingLyricOffsetSync,
  NowPlayingPositionSync,
  NowPlayingSnapshot,
} from "@shared/types/nowPlaying";
import type { Track } from "@shared/types/player";
import { clampLastLineEnd } from "lyric-kit";

/** 同步偏差阈值 */
const SYNC_DRIFT_THRESHOLD = 300;

/** 提供给逐字高亮的非响应式当前播放时间 */
let currentNowPlayingMs = 0;

export const getNowPlayingCurrentMs = (): number => currentNowPlayingMs;

export interface NowPlayingSyncOptions {
  /** 选择当前主行索引的算法 */
  pickIndex: (lyric: LyricLine[], time: number) => number;
  /** 日志 / 错误前缀 */
  logTag: string;
}

export interface NowPlayingSync {
  track: ShallowRef<Track | null>;
  lyric: ShallowRef<LyricLine[]>;
  wordTimed: Ref<boolean>;
  playing: Ref<boolean>;
  primaryIndex: Ref<number>;
}

/** 各数据域在快照请求之后收到的事件版本 */
interface SyncVersions {
  lyric: number;
  position: number;
  offset: number;
}

/**
 * 播放状态同步
 * 拉取 / 订阅快照、维护播放锚点、RAF 高频更新 currentMs 与 primaryIndex
 */
export const useNowPlayingSync = (options: NowPlayingSyncOptions): NowPlayingSync => {
  const { pickIndex, logTag } = options;

  const track = shallowRef<Track | null>(null);
  const lyric = shallowRef<LyricLine[]>([]);
  const wordTimed = ref(false);
  const playing = ref(false);
  const primaryIndex = ref(-1);

  let anchorPos = 0;
  let anchorPerf = 0;
  let anchorInitialized = false;
  let rafId: number | null = null;
  /** 当前曲目歌词偏移（ms，正值为歌词提前） */
  let lyricOffsetMs = 0;
  /** 当前播放速度倍率，插值时把墙钟时长换算到源时间 */
  let speed = 1.0;
  /** 组件已卸载，阻止挂起的快照回调和 RAF 继续生效 */
  let disposed = false;
  /** 各数据域最新事件版本，首次快照返回时据此跳过已被实时事件覆盖的字段 */
  const versions: SyncVersions = { lyric: 0, position: 0, offset: 0 };

  /**
   * 页面当前是否不可见
   * @returns 页面隐藏时为 true
   */
  const isPageHidden = (): boolean => document.visibilityState === "hidden" || document.hidden;

  const resetAnchor = (positionMs: number, sendTimestamp: number): void => {
    const ipcDelay = Math.max(0, Date.now() - sendTimestamp);
    anchorPos = positionMs + (playing.value ? ipcDelay * speed : 0);
    anchorPerf = performance.now();
    // currentNowPlayingMs 始终是「叠加 offset 后的歌词时间」，与 syncOnce 保持一致
    currentNowPlayingMs = anchorPos + lyricOffsetMs;
    anchorInitialized = true;
  };

  // 倍速变化：先按旧 speed 把锚点推到当前再换挡，避免视觉跳变
  const applySpeed = (nextSpeed: number): void => {
    if (nextSpeed === speed) return;
    if (anchorInitialized && playing.value) {
      anchorPos += (performance.now() - anchorPerf) * speed;
      anchorPerf = performance.now();
    }
    speed = nextSpeed;
  };

  // 仅当与 RAF 插值的偏差超过阈值时才重置锚点，避免每次 5Hz 同步都打断动画
  const applyAnchor = (positionMs: number, sendTimestamp: number, nextSpeed: number): void => {
    applySpeed(nextSpeed);
    if (!anchorInitialized || !playing.value) {
      resetAnchor(positionMs, sendTimestamp);
      return;
    }
    const ipcDelay = Math.max(0, Date.now() - sendTimestamp);
    const candidate = positionMs + ipcDelay * speed;
    const projected = anchorPos + (performance.now() - anchorPerf) * speed;
    if (Math.abs(candidate - projected) > SYNC_DRIFT_THRESHOLD) {
      resetAnchor(positionMs, sendTimestamp);
    }
  };

  /**
   * 应用歌词与逐字标记字段
   * @param snap - 主进程同步的当前播放快照
   */
  const applyLyricState = (snap: NowPlayingSnapshot): void => {
    track.value = snap.track;
    wordTimed.value = snap.source?.wordTimed ?? false;
    const mainLines = snap.lyric.filter((line) => !line.isBG);
    lyric.value = clampLastLineEnd(mainLines, snap.track?.duration);
    primaryIndex.value = -1;
  };

  /**
   * 应用播放态并重置位置锚点
   * @param playback - 包含播放态与位置锚点的数据
   */
  const applyPlaybackState = (
    playback: Pick<NowPlayingSnapshot, "playing" | "speed" | "position" | "sendTimestamp">,
  ): void => {
    playing.value = playback.playing;
    speed = playback.speed;
    resetAnchor(playback.position, playback.sendTimestamp);
  };

  /**
   * 应用歌词和播放快照，保留统一解析得到的逐字标记
   * @param snap - 主进程同步的当前播放快照
   */
  const applySnapshot = (snap: NowPlayingSnapshot): void => {
    applyLyricState(snap);
    lyricOffsetMs = snap.lyricOffsetMs;
    applyPlaybackState(snap);
  };

  /**
   * 应用首次快照，跳过等待期间已被实时事件覆盖的字段
   * @param snap - 主进程返回的当前播放快照
   * @param requestedAt - 发起快照请求时各数据域的事件版本
   */
  const applyInitialSnapshot = (snap: NowPlayingSnapshot, requestedAt: SyncVersions): void => {
    if (requestedAt.lyric === versions.lyric) applyLyricState(snap);
    if (requestedAt.offset === versions.offset) lyricOffsetMs = snap.lyricOffsetMs;
    if (requestedAt.position === versions.position) applyPlaybackState(snap);
  };

  const syncOnce = (): void => {
    const next = playing.value ? anchorPos + (performance.now() - anchorPerf) * speed : anchorPos;
    currentNowPlayingMs = next + lyricOffsetMs;
    const idx = pickIndex(lyric.value, currentNowPlayingMs);
    if (idx !== primaryIndex.value) primaryIndex.value = idx;
  };

  /** 取消待执行的 RAF，停止自续循环 */
  const stopTick = (): void => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  /** 执行一帧同步，仅在可见且仍播放时续帧 */
  const tick = (): void => {
    rafId = null;
    if (disposed) return;
    syncOnce();
    if (playing.value && !isPageHidden()) rafId = requestAnimationFrame(tick);
  };

  /** 在页面可见时调度下一帧，已有帧或无可见页面时忽略 */
  const kickTick = (): void => {
    if (rafId !== null || disposed || isPageHidden()) return;
    rafId = requestAnimationFrame(tick);
  };

  /**
   * 应用实时歌词快照并推进事件版本
   * @param snap - 主进程推送的完整播放快照
   */
  const handleLyricChange = (snap: NowPlayingSnapshot): void => {
    if (disposed) return;
    versions.lyric++;
    versions.position++;
    versions.offset++;
    applySnapshot(snap);
    kickTick();
  };

  /**
   * 应用播放位置锚点并推进事件版本
   * @param data - 主进程推送的位置同步数据
   */
  const handlePositionSync = (data: NowPlayingPositionSync): void => {
    if (disposed) return;
    versions.position++;
    playing.value = data.playing;
    applyAnchor(data.position, data.sendTimestamp, data.speed);
    kickTick();
  };

  /**
   * 应用歌词偏移变化并推进事件版本
   * @param data - 主进程推送的歌词偏移
   */
  const handleLyricOffsetChange = ({ offsetMs }: NowPlayingLyricOffsetSync): void => {
    if (disposed) return;
    versions.offset++;
    lyricOffsetMs = offsetMs;
    // 暂停时主动重算一次
    syncOnce();
  };

  /** 页面隐藏时停止 RAF，恢复可见后立即对账并续帧 */
  const handleVisibilityChange = (): void => {
    if (disposed) return;
    if (isPageHidden()) {
      stopTick();
      return;
    }
    syncOnce();
    kickTick();
  };

  const unsubscribers: Array<() => void> = [];

  /** 拉取首次快照并与等待期间到达的实时事件对账 */
  const loadSnapshot = async (): Promise<void> => {
    const requestedAt: SyncVersions = { ...versions };
    try {
      const snap = await window.api.nowPlaying.requestSnapshot();
      if (disposed) return;
      applyInitialSnapshot(snap, requestedAt);
    } catch (error) {
      console.error(`[${logTag}] requestSnapshot failed`, error);
      if (disposed) return;
    }
    kickTick();
  };

  onMounted(() => {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    unsubscribers.push(
      window.api.nowPlaying.onLyricChange(handleLyricChange),
      window.api.nowPlaying.onPositionSync(handlePositionSync),
      window.api.nowPlaying.onLyricOffsetChange(handleLyricOffsetChange),
    );
    void loadSnapshot();
  });

  onBeforeUnmount(() => {
    disposed = true;
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    stopTick();
    for (const off of unsubscribers) off();
    unsubscribers.length = 0;
  });

  return { track, lyric, wordTimed, playing, primaryIndex };
};
