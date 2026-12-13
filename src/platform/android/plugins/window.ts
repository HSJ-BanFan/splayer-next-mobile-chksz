import { registerNativePlugin } from "../native";

/** 原生窗口插件，负责系统栏可见性与启动快照遮罩 */
export interface SplayerWindowPlugin {
  /**
   * 隐藏或显示状态栏与导航栏
   * @param options - hidden 为 true 时进入沉浸式，为 false 时恢复系统栏
   * @returns 原生处理完成后返回空结果
   */
  setImmersive: (options: { hidden: boolean }) => Promise<void>;

  /**
   * 撤掉界面重建时盖在页面上的启动快照遮罩
   * @returns 原生处理完成后返回空结果
   */
  dismissStartupMask: () => Promise<void>;
}

/** 原生窗口代理 */
export const windowPlugin = registerNativePlugin<SplayerWindowPlugin>("SplayerWindow");

/**
 * 切换沉浸式：隐藏状态栏与导航栏，从屏幕边缘上滑仍可临时唤出，重复调用幂等
 * @param hidden - 是否隐藏系统栏
 */
export const setImmersive = (hidden: boolean): void => {
  void windowPlugin.setImmersive({ hidden }).catch(() => {});
};
