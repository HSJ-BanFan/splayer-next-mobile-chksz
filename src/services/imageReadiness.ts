/** 图片恢复原因，前台恢复会重置单张封面的重试机会 */
export type ImageRecoveryReason = "foreground" | "retry";
/** 图片加载失败后的协调器回调 */
type ImageRecoveryHandler = (reason: ImageRecoveryReason) => void;

const handlers = new Set<ImageRecoveryHandler>();
let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
let pendingReason: ImageRecoveryReason | undefined;
let listening = false;

/**
 * 执行一轮共享图片恢复，避免每张图片各自创建定时器
 * @param reason - 本轮恢复原因
 */
const flushRecovery = (reason: ImageRecoveryReason): void => {
  recoveryTimer = undefined;
  pendingReason = undefined;
  if (document.visibilityState === "hidden") return;
  for (const handler of [...handlers]) handler(reason);
};

/**
 * 合并同一轮的图片恢复，前台事件可升级已经排队的重试
 * @param reason - 恢复原因
 * @param delay - 延迟毫秒数
 */
const scheduleRecovery = (reason: ImageRecoveryReason, delay: number): void => {
  if (typeof document === "undefined" || document.visibilityState === "hidden") return;
  if (recoveryTimer !== undefined) {
    if (reason !== "foreground" || pendingReason === "foreground") return;
    clearTimeout(recoveryTimer);
  }
  pendingReason = reason;
  recoveryTimer = setTimeout(() => flushRecovery(reason), delay);
};

/** 页面回到前台时重新尝试未完成的封面解码 */
const handleVisibilityChange = (): void => {
  if (document.visibilityState === "visible") scheduleRecovery("foreground", 0);
};

/** 从 WebView 历史缓存恢复时重新检查封面 */
const handlePageShow = (): void => {
  scheduleRecovery("foreground", 0);
};

/** 网络恢复后重试此前失败的封面请求 */
const handleOnline = (): void => {
  scheduleRecovery("foreground", 0);
};

/** 首张可见封面注册后才监听页面恢复事件 */
const attachListeners = (): void => {
  if (listening || typeof document === "undefined") return;
  listening = true;
  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener("pageshow", handlePageShow);
  window.addEventListener("online", handleOnline);
};

/** 没有活跃封面时释放页面级监听 */
const detachListeners = (): void => {
  if (!listening) return;
  listening = false;
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  window.removeEventListener("pageshow", handlePageShow);
  window.removeEventListener("online", handleOnline);
  if (recoveryTimer !== undefined) clearTimeout(recoveryTimer);
  recoveryTimer = undefined;
  pendingReason = undefined;
};

/**
 * 订阅共享图片恢复事件
 * @param handler - 收到恢复原因时执行的检查
 * @returns 取消订阅函数
 */
export const onImageRecovery = (handler: ImageRecoveryHandler): (() => void) => {
  if (handlers.size === 0) attachListeners();
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
    if (handlers.size === 0) detachListeners();
  };
};

/**
 * 请求在下一轮空闲时统一检查未完成的封面
 * @param reason - 恢复原因
 * @param delay - 延迟毫秒数
 */
export const requestImageRecovery = (reason: ImageRecoveryReason = "retry", delay = 0): void => {
  scheduleRecovery(reason, delay);
};

/**
 * 等待图片完成像素解码并确认存在有效帧
 * @param image - 已触发 load 的原生图片元素
 * @returns 图片是否已可安全显示
 */
export const decodeImageElement = async (image: HTMLImageElement): Promise<boolean> => {
  if (!image.complete || image.naturalWidth <= 0) return false;
  try {
    await image.decode();
  } catch {
    return false;
  }
  return image.complete && image.naturalWidth > 0;
};

/**
 * 重新挂载同源图片请求，不使用会破坏签名地址的查询参数
 * @param image - 加载失败的图片元素
 */
export const reloadImageElement = (image: HTMLImageElement): void => {
  const source = image.getAttribute("src");
  if (!source) return;
  image.removeAttribute("src");
  image.setAttribute("src", source);
};
