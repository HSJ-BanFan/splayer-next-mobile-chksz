import * as autoClose from "@/services/autoClose";
import { useStatusStore } from "@/stores/status";
import * as playStats from "./stats";

/**
 * 统一结算曲尾的定时关闭与播放统计
 *
 * 原生自动前进、单曲循环与渲染层 ended 都必须走同一套结算，
 * 否则后台推进绕过定时关闭，循环重播也会漏记独立会话
 * @param repeat - 显式指定本轮是否为单曲循环，省略时按当前播放模式判断
 * @returns 定时关闭是否已触发，以及本轮是否为单曲循环
 */
export const settleTrackEnd = (repeat?: boolean): { stopByTimer: boolean; repeatOne: boolean } => {
  const status = useStatusStore();
  const stopByTimer = autoClose.onTrackEnded();
  const repeatOne =
    repeat ?? (status.fmMode || status.heartMode ? false : status.repeatMode === "one");
  if (stopByTimer) {
    // 定时关闭停在曲尾：旧轮已结算，为待恢复的同曲新轮占位但不开始计时
    playStats.onTrackEnded(false, true);
  } else {
    playStats.onTrackEnded(repeatOne);
  }
  return { stopByTimer, repeatOne };
};
