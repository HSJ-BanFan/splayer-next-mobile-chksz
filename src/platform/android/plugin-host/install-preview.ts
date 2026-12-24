/**
 * 安装确认队列
 *
 * 导入入口和确认弹窗分属不同组件，用独立的确认桥保存待确认清单，避免把模态流程耦合到 Pinia
 */

import type { PluginInstallPreview, PluginInstallResult } from "@shared/types/plugin";

/** 当前待确认项 */
interface PendingConfirmation {
  preview: PluginInstallPreview;
  resolve: (result: PluginInstallResult & { cancelled?: boolean }) => void;
}

const queue: PendingConfirmation[] = [];
let listener: ((preview: PluginInstallPreview | null) => void) | null = null;

/**
 * 请求用户确认一份安装清单，按导入顺序逐项展示
 * @param preview - 宿主解析的清单摘要
 * @returns 用户确认后的安装结果，取消时带 cancelled
 */
export const requestInstallConfirmation = (
  preview: PluginInstallPreview,
): Promise<PluginInstallResult & { cancelled?: boolean }> =>
  new Promise((resolve) => {
    queue.push({ preview, resolve });
    if (queue.length === 1) listener?.(preview);
  });

/**
 * 订阅当前待确认清单，弹窗挂载后接收排队中的第一项
 * @param next - 清单变化回调，无待确认项时收到 null
 * @returns 取消订阅函数
 */
export const subscribeInstallPreview = (
  next: (preview: PluginInstallPreview | null) => void,
): (() => void) => {
  listener = next;
  next(queue[0]?.preview ?? null);
  return () => {
    if (listener === next) listener = null;
  };
};

/**
 * 结束当前确认并展示下一项
 * @param result - 当前项的安装结果或取消标记
 */
export const settleInstallConfirmation = (
  result: PluginInstallResult & { cancelled?: boolean },
): void => {
  const current = queue.shift();
  current?.resolve(result);
  listener?.(queue[0]?.preview ?? null);
};
