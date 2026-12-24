import type { DesktopLyricOrientation, DesktopLyricSettings } from "@shared/types/settings";
import type { DesktopLyricApi, DesktopLyricUnlockButtonBounds } from "@shared/types/window";
import i18n from "@/i18n";
import { toast } from "@/composables/useToast";
import {
  lyricOverlayPlugin,
  onLyricOverlayEvent,
  type OverlayShowResult,
} from "../plugins/lyricOverlay";

/** 浮窗是否显示，真值以原生窗口为准 */
let overlayOpen = false;

/** 用户因缺少权限被拦下过，授权回到前台后自动重试 */
let pendingEnable = false;

/** 开关状态订阅者 */
const visibilityListeners = new Set<(open: boolean) => void>();

/** 配置变化订阅者 */
const configListeners = new Set<(config: DesktopLyricSettings) => void>();

/** 原生事件是否已绑定 */
let eventsBound = false;

/**
 * 更新开关状态并广播
 * @param next - 新的开关状态
 */
const setOverlayOpen = (next: boolean): void => {
  if (overlayOpen === next) return;
  overlayOpen = next;
  for (const listener of visibilityListeners) listener(next);
};

/**
 * 把原生锁定态同步到设置并落盘
 * @param locked - 原生浮窗当前是否锁定
 */
const applyLockedState = (locked: boolean): void => {
  void window.api.config.set("desktopLyric.locked", locked);
  const patch: Partial<DesktopLyricSettings> = { locked };
  for (const listener of configListeners) listener(patch as DesktopLyricSettings);
};

/**
 * 绑定原生浮窗事件
 *
 * 权限、锁定与关闭都由原生浮窗发起，这里统一转成渲染层状态并落盘
 */
const bindOverlayEvents = (): void => {
  if (eventsBound) return;
  eventsBound = true;
  onLyricOverlayEvent<{ granted: boolean }>("permissionChanged", ({ granted }) => {
    if (!granted || !pendingEnable) return;
    pendingEnable = false;
    void toggleDesktopLyric().catch(() => {});
  });
  onLyricOverlayEvent<{ locked: boolean }>("lockChanged", ({ locked }) => {
    applyLockedState(locked);
  });
  onLyricOverlayEvent<{ vertical: boolean }>("orientationChanged", ({ vertical }) => {
    const orientation: DesktopLyricOrientation = vertical ? "vertical" : "horizontal";
    void window.api.config.set("desktopLyric.orientation", orientation);
    const patch: Partial<DesktopLyricSettings> = { orientation };
    for (const listener of configListeners) listener(patch as DesktopLyricSettings);
  });
  onLyricOverlayEvent("closed", () => setOverlayOpen(false));
};

/**
 * 显示浮窗，缺少权限时引导到系统设置页
 *
 * 返回值保留原生的结构化失败原因，`toggleDesktopLyric` 只把它压成 boolean，
 * 需要区分失败场景的调用方可以直接用这个函数
 * @returns 原生返回的显示结果，缺权限时为 `{ ok: false, error: "overlay-permission" }`
 */
export const showDesktopLyricOverlay = async (): Promise<OverlayShowResult> => {
  bindOverlayEvents();
  const result = await lyricOverlayPlugin.show();
  if (result.ok) {
    pendingEnable = false;
    // 原生 show() 成功必然已解锁；先同步设置再启动推送，避免 lockChanged 事件晚于
    // show 返回时，同步器读到旧的 locked=true 又把浮窗锁回去
    applyLockedState(false);
    setOverlayOpen(true);
    return result;
  }
  // 失败时把开关拨回真实状态，避免开关停在「已开启」而屏幕上根本没有浮窗
  setOverlayOpen(false);
  if (result.error === "overlay-permission") {
    pendingEnable = true;
    toast.warning(i18n.global.t("settings.desktopLyricOverlay.permissionRequired"));
    await lyricOverlayPlugin.requestPermission().catch(() => {});
  } else if (result.error === "window-rejected") {
    // 权限齐全但系统仍拒绝加入窗口（厂商 ROM 常见），原生侧会打 addView 失败原因
    console.warn("[desktop-lyric] 系统拒绝显示悬浮窗", result);
    toast.warning(i18n.global.t("settings.desktopLyricOverlay.windowRejected"));
  }
  return result;
};

/**
 * 切换浮窗开关
 *
 * 以原生窗口的真实状态决定开还是关：WebView 与原生一旦脱节（重载、权限被回收），
 * 用渲染层缓存的开关状态判断会让开关点了没有反应
 * @returns 切换后的显示状态
 */
export const toggleDesktopLyric = async (): Promise<boolean> => {
  bindOverlayEvents();
  const { showing } = await lyricOverlayPlugin.isShowing();
  if (showing) {
    await lyricOverlayPlugin.hide();
    setOverlayOpen(false);
    return false;
  }
  const result = await showDesktopLyricOverlay();
  return result.ok;
};

/** 关闭浮窗，与工具栏关闭行为一致 */
export const closeDesktopLyric = async (): Promise<void> => {
  bindOverlayEvents();
  await lyricOverlayPlugin.hide();
  setOverlayOpen(false);
};

/**
 * 查询浮窗是否显示
 *
 * 直接问原生，避免 WebView 重载后与真实窗口状态脱节
 * @returns 是否显示中
 */
export const isDesktopLyricOpen = async (): Promise<boolean> => {
  bindOverlayEvents();
  const { showing } = await lyricOverlayPlugin.isShowing();
  overlayOpen = showing;
  return showing;
};

/**
 * 读取开关状态的同步快照
 * @returns 是否显示中
 */
export const getDesktopLyricOpen = (): boolean => overlayOpen;

/**
 * 订阅浮窗开关状态变化
 * @param callback - 状态回调
 * @returns 退订函数
 */
export const onDesktopLyricVisibilityChange = (callback: (open: boolean) => void): (() => void) => {
  bindOverlayEvents();
  visibilityListeners.add(callback);
  return () => {
    visibilityListeners.delete(callback);
  };
};

/**
 * 创建桌面歌词分组
 *
 * Android 侧浮窗由原生窗口持有，只有配置变化事件有意义，窗口尺寸相关接口为空实现
 * @returns 桌面歌词 API
 */
export const createDesktopLyricApi = (): DesktopLyricApi => {
  bindOverlayEvents();
  return {
    onConfigChange: (callback) => {
      configListeners.add(callback);
      return () => {
        configListeners.delete(callback);
      };
    },
    setHeight: () => Promise.resolve(),
    setLayout: (_orientation: DesktopLyricOrientation, _fixedSize: number) => Promise.resolve(),
    setUnlockButtonBounds: (_bounds: DesktopLyricUnlockButtonBounds) => undefined,
    move: () => undefined,
    saveState: () => undefined,
    onCursorInside: () => () => undefined,
  };
};
