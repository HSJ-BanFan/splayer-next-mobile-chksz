import type { Platform } from "@shared/types/platform";
import type { PluginInfo, PluginStatus, SourceCapability } from "@shared/types/plugin";
import type { PlatformPrefs } from "@/types/settings";
import { resolvePlatformOrder } from "@/utils/platformOrder";
import { supportsSearch } from "@/utils/pluginCapability";

/** 独立插件搜索入口的 tab key，与桌面端一致 */
export const PLUGIN_TAB_KEY = "plugin";

/** 平台 tab 不可用的原因，保留可选中项时用它说明现状 */
export type PlatformTabReason = "loading" | "error" | "disabled" | "unloaded" | "unsupported";

/** 插件搜索入口下的单个音源 */
export interface PluginSourceEntry {
  /** 提供该音源的插件标识 */
  pluginId: string;
  /** 插件展示名，别名冲突时用来区分 */
  pluginName: string;
  /** 插件内注册的音源 key，保留原始大小写 */
  source: string;
  /** 音源展示名 */
  name: string;
  /** 是否实现了 musicSearch */
  searchable: boolean;
  /** 所属插件当前的运行状态 */
  state: PluginStatus["state"];
  /** 插件未就绪时该音源不可用的原因 */
  reason?: PlatformTabReason;
  /** 悬浮提示用的完整名称 */
  title: string;
}

/** 平台切换 tab：内置平台在前，独立插件搜索入口在后 */
export interface PlatformTab {
  /** 内置平台字面量或插件入口 key（plugin） */
  key: string;
  /** 显示的短标签 */
  label: string;
  /** 悬浮提示用的完整名称 */
  title: string;
  /** 内置平台标识，插件入口不设置 */
  platform?: Platform;
  /** 插件入口下的音源条目 */
  entries?: PluginSourceEntry[];
  /** 当前是否可用于搜索 */
  usable: boolean;
  /** 不可用原因 */
  reason?: PlatformTabReason;
}

/** 由页面按 i18n 组装好的内置平台 tab */
export interface BuiltinPlatformTab {
  /** 平台字面量 */
  key: string;
  /** 平台简写 */
  label: string;
  /** 平台全名 */
  title: string;
  /** 内置平台标识 */
  platform: Platform;
}

/** 组装平台 tab 的输入 */
export interface BuildPlatformTabsInput {
  /** 页面组装好的内置平台 tab */
  builtin: readonly BuiltinPlatformTab[];
  /** 已安装插件，未启用的插件也会保留以便说明原因 */
  plugins: readonly PluginInfo[];
  /** 各插件上次就绪时上报的音源，插件重载期间用它兜底 */
  knownSources?: Readonly<Record<string, Record<string, SourceCapability>>>;
  /** 插件搜索入口的显示文本，缺省时使用原始 key */
  pluginLabel?: string;
}

/** 不可用原因的展示优先级，越靠前越能解释现状 */
const REASON_PRIORITY: readonly PlatformTabReason[] = ["disabled", "error", "loading", "unloaded"];

/**
 * 读取插件当前不可用的原因
 * @param info - 插件信息
 * @returns 不可用原因，就绪时为 undefined
 */
const reasonOf = (info: PluginInfo): PlatformTabReason | undefined => {
  if (!info.enabled) return "disabled";
  switch (info.status.state) {
    case "ready":
      return undefined;
    case "loading":
      return "loading";
    case "error":
      return "error";
    case "disabled":
      return "disabled";
    default:
      return "unloaded";
  }
};

/**
 * 收集各插件声明的可搜索音源
 *
 * 插件非就绪时 `status.sources` 不可见，退回上次就绪时的快照，
 * 否则插件入口会随插件重载整块消失，用户会以为选项不见了
 * @param plugins - 已安装插件
 * @param knownSources - 各插件上次就绪时上报的音源能力
 * @returns 可搜索音源条目，顺序跟随插件安装顺序
 */
export const collectPluginEntries = (
  plugins: readonly PluginInfo[],
  knownSources: Readonly<Record<string, Record<string, SourceCapability>>> = {},
): PluginSourceEntry[] => {
  const entries: PluginSourceEntry[] = [];
  for (const info of plugins) {
    const pluginId = info.manifest.id;
    const pluginName = info.manifest.name;
    const reason = reasonOf(info);
    const sources =
      info.status.state === "ready" ? info.status.sources : (knownSources[pluginId] ?? {});
    for (const [source, capability] of Object.entries(sources)) {
      // 脚本没声明搜索时，这个音源放进插件入口也搜不出结果
      if (!supportsSearch(capability)) continue;
      const title =
        capability.name === pluginName
          ? `${capability.name} (${pluginId}/${source})`
          : `${capability.name} · ${pluginName} (${pluginId}/${source})`;
      entries.push({
        pluginId,
        pluginName,
        source,
        name: capability.name,
        searchable: supportsSearch(capability),
        state: info.status.state,
        ...(reason ? { reason } : {}),
        title,
      });
    }
  }
  return entries;
};

/**
 * 推导插件入口不可用的原因
 * @param entries - 插件入口下的音源条目
 * @returns 最能解释现状的原因
 */
const pluginReason = (entries: readonly PluginSourceEntry[]): PlatformTabReason => {
  for (const reason of REASON_PRIORITY) {
    if (entries.some((entry) => entry.reason === reason)) return reason;
  }
  // 条目既不能出结果又给不出状态原因时，用 unsupported 说明现状
  return "unsupported";
};

/**
 * 组装平台 tab：内置平台全部保留，有可搜索插件音源时再追加一个独立插件入口
 *
 * 与桌面端一致，插件音源不再顶替同名内置平台；用户在插件入口里单独选择音源
 * @param input - 内置平台、插件与音源快照
 * @returns 平铺后的平台 tab，至少含内置平台或插件入口之一
 */
export const buildPlatformTabs = (input: BuildPlatformTabsInput): PlatformTab[] => {
  const builtin: PlatformTab[] = input.builtin.map((tab) => ({
    key: tab.key,
    label: tab.label,
    title: tab.title,
    platform: tab.platform,
    usable: true,
  }));
  const entries = collectPluginEntries(input.plugins, input.knownSources);
  if (entries.length === 0) return builtin;
  const usable = entries.some((entry) => entry.state === "ready" && entry.searchable);
  const pluginLabel = input.pluginLabel ?? PLUGIN_TAB_KEY;
  return [
    ...builtin,
    {
      key: PLUGIN_TAB_KEY,
      label: pluginLabel,
      title: pluginLabel,
      entries,
      usable,
      ...(usable ? {} : { reason: pluginReason(entries) }),
    },
  ];
};

/**
 * 设置页可调整的平台项
 */
export interface PlatformOption {
  /** 平台切换条 key：内置平台字面量或插件入口 key */
  key: string;
  /** 切换条上显示的标签 */
  label: string;
  /** 平台全名，插件入口为入口名 */
  title: string;
}

/**
 * 汇总设置页可调整的平台项，与切换条同源以免两处顺序理解不一致
 * @param tabs - 默认顺序的平台 tab
 * @returns 平台项，顺序为默认顺序
 */
export const collectPlatformOptions = (tabs: readonly PlatformTab[]): PlatformOption[] =>
  tabs.map((tab) => ({ key: tab.key, label: tab.label, title: tab.title }));

/**
 * 按用户偏好排列平台 tab 并剔除被移出的平台
 * @param tabs - 默认顺序的平台 tab
 * @param prefs - 排序与删除偏好
 * @returns 按用户顺序排列的平台 tab
 */
export const orderPlatformTabs = (
  tabs: readonly PlatformTab[],
  prefs: PlatformPrefs,
): PlatformTab[] => {
  const byKey = new Map(tabs.map((tab) => [tab.key, tab]));
  return resolvePlatformOrder([...byKey.keys()], prefs).flatMap((key) => {
    const tab = byKey.get(key);
    return tab ? [tab] : [];
  });
};

/**
 * 解析当前应选中的平台 tab
 * @param tabs - 全部平台 tab
 * @param selection - 路由里的插件选择与当前内置平台
 * @returns 命中的 tab key，都命中不到时退回首个 tab
 */
export const resolveSelectionKey = (
  tabs: readonly PlatformTab[],
  selection: {
    pluginId?: string;
    source?: string;
    platform: Platform;
    /** 路由显式标记选中插件入口（例如旧链接只有 platform=plugin） */
    pluginSelected?: boolean;
  },
): string => {
  const hasPluginTab = tabs.some((tab) => tab.key === PLUGIN_TAB_KEY);
  if (hasPluginTab && (selection.pluginSelected || (selection.pluginId && selection.source))) {
    return PLUGIN_TAB_KEY;
  }
  if (tabs.some((tab) => tab.key === selection.platform)) return selection.platform;
  return tabs[0]?.key ?? "";
};
