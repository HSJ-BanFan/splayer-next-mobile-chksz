/**
 * 定时关闭服务
 *
 * 用户设定 N 分钟后停止播放。两种模式：
 * - 立即停：到点直接 pause()
 * - 等本曲结束：到点把 waitSongEnd 标记置位，下次 ended 事件触发时再 pause()
 */

import { useStatusStore } from "@/stores/status";
import * as player from "@/core/player";
import { hasPendingExpiredStop, setPendingExpiredStop } from "@/core/player/autoClosePending";

export { hasPendingExpiredStop };

/** 倒计时 setInterval 句柄 */
let tickHandle: ReturnType<typeof setInterval> | null = null;
/** "等本曲结束"模式下，时间到了但还没 pause —— 等 ended 事件触发 */
let pendingPauseOnEnd = false;

/** 是否应在当前曲目结束后停止，供过渡调度跳过下一曲 */
export const shouldStopAfterCurrentTrack = (): boolean => pendingPauseOnEnd;

const stopTick = (): void => {
  if (tickHandle !== null) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
};

/**
 * 请求立即停播并等待 pause 确认结果
 *
 * 只有确认停播成功才由 stopForExpiredAutoClose 清理状态；
 * 失败时保留到期标记，下一次曲尾或播放入口再重试
 */
const requestExpiredStop = (): void => {
  setPendingExpiredStop(true);
  void player.stopForExpiredAutoClose(useStatusStore().isPlaying).catch(() => {});
};

/** 倒计时 tick：每秒刷新 remainTime；归零后按模式触发 pause */
const tick = (): void => {
  const status = useStatusStore();
  const { autoClose } = status;
  if (!autoClose.enable) {
    stopTick();
    return;
  }
  const remainMs = autoClose.endTime - Date.now();
  autoClose.remainTime = Math.max(0, Math.ceil(remainMs / 1000));
  if (remainMs <= 0) {
    stopTick();
    if (autoClose.waitSongEnd) {
      // 等本曲播完再停；先撤回在途交接，再由 onTrackEnded 钩子处理
      pendingPauseOnEnd = true;
      player.cancelPendingTransition?.();
    } else {
      requestExpiredStop();
    }
  }
};

/**
 * 启动定时关闭
 * @param durationMin 时长（分钟），>= 1
 * @param waitSongEnd true = 到点等本曲结束再停
 */
export const start = (durationMin: number, waitSongEnd: boolean): void => {
  const status = useStatusStore();
  const safe = Math.max(1, Math.round(durationMin));
  status.autoClose.enable = true;
  status.autoClose.duration = safe;
  status.autoClose.endTime = Date.now() + safe * 60 * 1000;
  status.autoClose.waitSongEnd = waitSongEnd;
  status.autoClose.remainTime = safe * 60;
  pendingPauseOnEnd = false;
  setPendingExpiredStop(false);
  stopTick();
  tickHandle = setInterval(tick, 1000);
};

/** 取消定时关闭，重置状态 */
export const cancel = (): void => {
  const status = useStatusStore();
  status.autoClose.enable = false;
  status.autoClose.endTime = 0;
  status.autoClose.remainTime = 0;
  pendingPauseOnEnd = false;
  setPendingExpiredStop(false);
  stopTick();
};

/**
 * 按持久化状态恢复定时关闭
 *
 * 页面重建后状态从持久化存储回填，这里补回倒计时轮询；
 * 页面缺席期间已到期时不在这里直接 pause（引擎可能尚未就绪，失败后不可丢失事实），
 * 立即停模式保留待处理标记，由启动恢复或首次播放入口完成停播后再清理
 */
export const restore = (): void => {
  const status = useStatusStore();
  const { autoClose } = status;
  stopTick();
  pendingPauseOnEnd = false;
  setPendingExpiredStop(false);
  if (!autoClose.enable) {
    autoClose.remainTime = 0;
    return;
  }
  const remainMs = autoClose.endTime - Date.now();
  if (remainMs > 0) {
    autoClose.remainTime = Math.ceil(remainMs / 1000);
    tickHandle = setInterval(tick, 1000);
    return;
  }
  autoClose.remainTime = 0;
  if (autoClose.waitSongEnd) {
    pendingPauseOnEnd = true;
    player.cancelPendingTransition?.();
  } else {
    setPendingExpiredStop(true);
  }
};

/** 暂停运行时计时但保留持久化状态，供页面卸载后恢复 */
export const suspend = (): void => {
  stopTick();
  pendingPauseOnEnd = false;
  setPendingExpiredStop(false);
};

/**
 * 在 ended 事件钩子里调用：如果开启了"等本曲结束"且时间到了，
 * 此刻请求停播，只有确认 pause 成功后才清状态；失败保留标记供重试。
 *
 * 返回 true 表示已处理 pause（调用方应跳过自动跳下一首）。
 */
export const onTrackEnded = (): boolean => {
  if (!pendingPauseOnEnd && !hasPendingExpiredStop()) return false;
  pendingPauseOnEnd = true;
  requestExpiredStop();
  return true;
};
