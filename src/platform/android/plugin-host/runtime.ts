/**
 * 插件运行时模型
 *
 * 描述一个已安装插件在渲染层的全部状态，并提供动作调用、设置值规整等公共能力
 */

import { PluginErrorCodes } from "@shared/defaults/plugin-api";
import type {
  PlaybackEventKind,
  PluginAction,
  PluginManifest,
  PluginMenuItem,
  PluginPermissions,
  PluginSettingItem,
  PluginStatus,
  PluginUpdateInfo,
  SourceCapability,
} from "@shared/types/plugin";
import { pluginError } from "./errors";
import { callPluginAction, isPluginReady } from "./sandbox";

/** 已安装插件的运行时状态 */
export interface PluginRuntime {
  /** 安装清单 */
  manifest: PluginManifest;
  /** 解压后的脚本源码 */
  source: string;
  /** 是否启用 */
  enabled: boolean;
  /** 当前状态 */
  status: PluginStatus;
  /** 是否正在加载 */
  loading: boolean;
  /** 会话序号，用于丢弃过期回调 */
  sessionId: number;
  /** 权限授予表 */
  permissions: PluginPermissions;
  /** 设置值 */
  settingsValues: Record<string, unknown>;
  /** 更新信息 */
  updateInfo: PluginUpdateInfo | null;
  /** 仅宿主持有，绑定市场更新提示与确认时的内容摘要 */
  marketDigest?: string;
  /** 订阅的播放事件 */
  events: PlaybackEventKind[];
  /** 是否提供播放控制 */
  controls: boolean;
  /** 设置项声明 */
  settings: PluginSettingItem[];
  /** 菜单项声明 */
  menus: PluginMenuItem[];
  /** 已登记的音源能力 */
  sources: Record<string, SourceCapability>;
}

/** 动作请求序号 */
let requestSeq = 0;

/**
 * 规整设置项取值，与桌面端 registry 保持一致
 * @param item - 设置项声明
 * @param value - 用户传入的原始值
 * @returns 规整后的值
 */
export const sanitizeSettingValue = (
  item: PluginSettingItem,
  value: unknown,
): boolean | number | string => {
  switch (item.type) {
    case "switch":
      return Boolean(value);
    case "number": {
      const parsed = Number(value);
      const fallback = Number(item.default);
      const base = Number.isFinite(parsed) ? parsed : fallback;
      if (typeof item.min === "number") return Math.max(item.min, base);
      if (typeof item.max === "number") return Math.min(item.max, base);
      return base;
    }
    case "select": {
      const options = item.options ?? [];
      const matched = options.find((option) => option.value === value);
      return matched ? String(value) : item.default;
    }
    default:
      return String(value ?? "");
  }
};

/**
 * 读取插件的生效设置值，未持久化的项回落到声明默认值
 * @param runtime - 插件运行时
 * @returns 键值表
 */
export const settingsOf = (runtime: PluginRuntime): Record<string, unknown> => {
  const values: Record<string, unknown> = {};
  for (const item of runtime.settings) {
    const stored = runtime.settingsValues[item.key];
    values[item.key] = stored === undefined ? item.default : stored;
  }
  return values;
};

/**
 * 调用插件动作处理器
 * @param runtime - 插件运行时
 * @param action - 动作名
 * @param params - 动作参数
 * @returns 处理器返回值
 */
export const callOn = (
  runtime: PluginRuntime,
  action: PluginAction,
  params: unknown,
): Promise<unknown> => {
  const pluginId = runtime.manifest.id;
  if (!isPluginReady(pluginId)) {
    return Promise.reject(pluginError(PluginErrorCodes.NOT_READY, `plugin ${pluginId} not ready`));
  }
  requestSeq += 1;
  const requestId = `r${Date.now().toString(36)}-${requestSeq}`;
  return callPluginAction(pluginId, requestId, action, params);
};
