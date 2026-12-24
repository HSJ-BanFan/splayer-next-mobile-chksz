/**
 * 定时关闭在冷启动恢复时保留的到期事实
 *
 * 独立于 autoClose 服务模块保存，播放器入口读取时无需依赖服务新增导出，
 * 旧测试对 autoClose 的局部 mock 也不会影响事实读取
 */
let pendingExpiredStop = false;
let pendingExpiredStopGeneration = 0;

/** 是否存在等待播放器处理的到期立即停事实 */
export const hasPendingExpiredStop = (): boolean => pendingExpiredStop;

/** 取当前到期立即停事实的代次，用于识别旧停播任务 */
export const getPendingExpiredStopGeneration = (): number => pendingExpiredStopGeneration;

/**
 * 判断停播任务开始时的事实是否仍为当前待处理操作
 * @param generation - 停播任务开始时记录的代次
 */
export const isCurrentPendingExpiredStop = (generation: number): boolean =>
  pendingExpiredStop && generation === pendingExpiredStopGeneration;

/**
 * 写入到期立即停事实
 * @param pending - 是否仍有待处理的到期立即停
 */
export const setPendingExpiredStop = (pending: boolean): void => {
  // 同一到期操作重复进入停播流程不换代次，重新标记时才视为新操作
  if (pending && !pendingExpiredStop) pendingExpiredStopGeneration++;
  pendingExpiredStop = pending;
};
