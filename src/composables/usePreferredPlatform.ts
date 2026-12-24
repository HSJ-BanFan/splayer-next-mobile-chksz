import { getCurrentScope, onScopeDispose, readonly, shallowRef, type Ref } from "vue";
import { ALL_PLATFORMS, type Platform } from "@shared/types/platform";

/** 在线路由偏好：首选平台与是否允许网易云兜底 */
export interface OnlineRoutingPreferences {
  /** 搜索、播放地址等在线功能优先使用的平台 */
  preferredPlatform: Platform;
  /** 当前平台不能完成某项功能时是否自动使用网易云同功能 */
  fallbackToNetease: boolean;
}

const STORAGE_KEY = "splayer.online-routing.v1";

const DEFAULTS: Readonly<OnlineRoutingPreferences> = {
  preferredPlatform: "netease",
  fallbackToNetease: true,
};

const PLATFORM_VALUES = new Set<Platform>(ALL_PLATFORMS);
const listeners = new Set<(next: Readonly<OnlineRoutingPreferences>) => void>();

/**
 * 读取持久化的在线路由偏好
 * @returns 缺省或损坏时回退到网易云官方并开启兜底
 */
const readStored = (): OnlineRoutingPreferences => {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const value = JSON.parse(raw) as Partial<OnlineRoutingPreferences> | null;
    return {
      preferredPlatform:
        value?.preferredPlatform && PLATFORM_VALUES.has(value.preferredPlatform)
          ? value.preferredPlatform
          : DEFAULTS.preferredPlatform,
      fallbackToNetease:
        typeof value?.fallbackToNetease === "boolean"
          ? value.fallbackToNetease
          : DEFAULTS.fallbackToNetease,
    };
  } catch {
    return { ...DEFAULTS };
  }
};

let current: OnlineRoutingPreferences = readStored();

/**
 * 读取当前在线路由偏好
 * @returns 当前偏好快照
 */
export const getOnlineRoutingPreferences = (): Readonly<OnlineRoutingPreferences> => current;

/**
 * 更新并持久化在线路由偏好
 * @param patch - 需要修改的字段
 * @returns 更新后的偏好快照
 */
export const setOnlineRoutingPreferences = (
  patch: Partial<OnlineRoutingPreferences>,
): Readonly<OnlineRoutingPreferences> => {
  const next: OnlineRoutingPreferences = {
    preferredPlatform:
      patch.preferredPlatform && PLATFORM_VALUES.has(patch.preferredPlatform)
        ? patch.preferredPlatform
        : current.preferredPlatform,
    fallbackToNetease:
      typeof patch.fallbackToNetease === "boolean"
        ? patch.fallbackToNetease
        : current.fallbackToNetease,
  };
  if (
    next.preferredPlatform === current.preferredPlatform &&
    next.fallbackToNetease === current.fallbackToNetease
  ) {
    return current;
  }
  current = next;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* WebView 存储不可用时仍保留本次会话的选择 */
  }
  for (const listener of listeners) {
    try {
      listener(current);
    } catch (error) {
      console.warn("[online] 平台偏好订阅回调失败", error);
    }
  }
  return current;
};

/**
 * 订阅在线路由偏好变化
 * @param listener - 变化回调
 * @returns 退订函数
 */
export const onOnlineRoutingPreferencesChange = (
  listener: (next: Readonly<OnlineRoutingPreferences>) => void,
): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** 仅测试使用：清除订阅并按持久化内容重新载入偏好 */
export const resetOnlineRoutingPreferencesForTest = (): void => {
  listeners.clear();
  current = readStored();
};

/**
 * 响应式读取当前偏好的在线平台
 *
 * 每次调用独立订阅偏好变更，组件或作用域销毁时自动退订，不修改用户选择
 * @returns 当前偏好的在线平台只读引用
 */
export const usePreferredPlatform = (): Readonly<Ref<Platform>> => {
  const preferredPlatform = shallowRef<Platform>(getOnlineRoutingPreferences().preferredPlatform);
  const stop = onOnlineRoutingPreferencesChange((next) => {
    preferredPlatform.value = next.preferredPlatform;
  });
  if (getCurrentScope()) onScopeDispose(stop);
  return readonly(preferredPlatform);
};
