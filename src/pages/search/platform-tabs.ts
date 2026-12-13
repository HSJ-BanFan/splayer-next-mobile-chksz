import type { Platform } from "@shared/types/platform";
import type { PluginInfo, PluginStatus, SourceCapability } from "@shared/types/plugin";
import { resolveAlias, uniquifyAliases } from "@/pages/search/aliases";
import type { PlatformPrefs } from "@/types/settings";
import { resolvePlatformOrder } from "@/utils/platformOrder";
import { supportsSearch } from "@/utils/pluginCapability";

/** 平台 tab 不可用的原因，保留可选中项时用它说明现状 */
export type PlatformTabReason = "loading" | "error" | "disabled" | "unloaded" | "unsupported";

/** 聚合在同一个平台下的单个插件音源 */
export interface PluginSourceEntry {
  /** 提供该音源的插件标识 */
  pluginId: string;
  /** 插件展示名，别名冲突时用来区分 */
  pluginName: string;
  /** 插件内注册的音源 key，保留原始大小写 */
  source: string;
  /** 音源展示名 */
  name: string;
  /** 是否实现了 musicSearch，未实现时只能退回官方同名平台 */
  searchable: boolean;
  /** 所属插件当前的运行状态 */
  state: PluginStatus["state"];
  /** 插件未就绪时该音源不可用的原因 */
  reason?: PlatformTabReason;
  /** 悬浮提示用的完整名称 */
  title: string;
}

/** 平台切换 tab，内置平台与插件聚合平台平铺在同一层 */
export interface PlatformTab {
  /** 内置平台字面量或 platform:/plugin: 前缀的聚合标识 */
  key: string;
  /** 全局唯一的 2–3 位大写别名 */
  label: string;
  /** 悬浮提示用的完整名称 */
  title: string;
  /** 内置平台标识，插件 tab 不设置 */
  platform?: Platform;
  /** 插件 tab 下的音源条目 */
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

/** 插件搜索目标 */
export interface PluginSearchTarget {
  /** 插件标识 */
  pluginId: string;
  /** 插件内音源 key */
  source: string;
}

/** 单个聚合平台的搜索规划 */
export interface PluginSearchPlan {
  /** 走官方接口时使用的平台 */
  platform?: Platform;
  /** 逐个尝试的插件音源，为空表示不走插件 */
  targets: PluginSearchTarget[];
}

/** 组装平台 tab 的输入 */
export interface BuildPlatformTabsInput {
  /** 页面组装好的内置平台 tab */
  builtin: readonly BuiltinPlatformTab[];
  /** 已安装插件，未启用的插件也会保留以便说明原因 */
  plugins: readonly PluginInfo[];
  /** 各插件上次就绪时上报的音源，插件重载期间用它兜底 */
  knownSources?: Readonly<Record<string, Record<string, SourceCapability>>>;
  /** 路由里记录的插件音源，指向已卸载音源时补一个占位 tab */
  selection?: { pluginId: string; source: string } | null;
  /** 官方接口是否可用 */
  onlineAvailable: boolean;
  /** 官方接口可用的平台 */
  usablePlatforms: readonly Platform[];
}

/** 插件音源 key 到官方平台的映射，未实现搜索的音源据此退回同名平台 */
const OFFICIAL_SOURCE_MAP: Record<string, Platform> = {
  wy: "netease",
  netease: "netease",
  tx: "qqmusic",
  qq: "qqmusic",
  qqmusic: "qqmusic",
  kg: "kugou",
  kugou: "kugou",
};

/** 不可用原因的展示优先级，越靠前越能解释现状 */
const REASON_PRIORITY: readonly PlatformTabReason[] = ["disabled", "error", "loading", "unloaded"];

/** 算不出别名时的兜底，避免出现空标签 */
const UNKNOWN_LABEL = "?";

/**
 * 把插件音源 key 归一成官方平台
 * @param source - 插件内音源 key，大小写与首尾空白不敏感
 * @returns 对应官方平台，无对应平台时为 undefined
 */
export const platformOfSource = (source: string): Platform | undefined =>
  OFFICIAL_SOURCE_MAP[source.trim().toLowerCase()];

/**
 * 生成聚合 tab key：同一平台的不同写法（wy / netease）归到同一个 key
 * @param source - 插件内音源 key
 * @returns 平台前缀或音源前缀的稳定 key
 */
export const pluginTabKey = (source: string): string => {
  const platform = platformOfSource(source);
  if (platform) return `platform:${platform}`;
  const key = source.trim().toLowerCase();
  return key ? `plugin:${key}` : "plugin:unknown";
};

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
 * 否则音源 tab 会随插件重载整块消失，用户会以为平台选项不见了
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
      // 脚本没声明搜索时，这个平台 tab 点开必然是空的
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

/** 聚合后的插件平台 */
interface PluginGroup {
  /** 聚合 tab key */
  key: string;
  /** 聚合命中的官方平台 */
  platform?: Platform;
  /** 首个条目的音源 key，用于推导别名 */
  source: string;
  /** 首个条目的展示名 */
  name: string;
  /** 首个条目所属插件名 */
  pluginName: string;
  /** 组内音源条目 */
  entries: PluginSourceEntry[];
}

/**
 * 按平台 key 聚合音源条目
 * @param entries - 全部插件音源条目
 * @returns 聚合后的插件平台，顺序跟随插件安装顺序
 */
const groupEntries = (entries: readonly PluginSourceEntry[]): PluginGroup[] => {
  const groups = new Map<string, PluginGroup>();
  for (const entry of entries) {
    const key = pluginTabKey(entry.source);
    const group = groups.get(key);
    if (group) {
      // 同一插件重复声明同名音源时只保留首个条目
      const duplicated = group.entries.some(
        (item) => item.pluginId === entry.pluginId && item.source === entry.source,
      );
      if (!duplicated) group.entries.push(entry);
      continue;
    }
    const platform = platformOfSource(entry.source);
    groups.set(key, {
      key,
      ...(platform ? { platform } : {}),
      source: entry.source,
      name: entry.name,
      pluginName: entry.pluginName,
      entries: [entry],
    });
  }
  return [...groups.values()];
};

/**
 * 判断音源能否为当前平台提供结果
 * @param entry - 音源条目
 * @param input - 组装输入
 * @returns 音源实现了搜索，或能退回官方同名平台时为 true
 */
const isEntryUsable = (entry: PluginSourceEntry, input: BuildPlatformTabsInput): boolean => {
  if (entry.state === "ready" && entry.searchable) return true;
  const platform = platformOfSource(entry.source);
  return Boolean(platform && input.onlineAvailable && input.usablePlatforms.includes(platform));
};

/**
 * 推导聚合平台不可用的原因
 * @param group - 聚合平台
 * @returns 最能解释现状的原因
 */
const groupReason = (group: PluginGroup): PlatformTabReason => {
  for (const reason of REASON_PRIORITY) {
    if (group.entries.some((entry) => entry.reason === reason)) return reason;
  }
  // 条目既不能出结果又给不出状态原因时，用 unsupported 说明现状
  return "unsupported";
};

/**
 * 为 tab 生成别名候选：音源 key 优先，冲突时改用插件名首字母
 * @param group - 聚合平台
 * @returns 按优先级排列的非空别名候选
 */
const groupLabelCandidates = (group: PluginGroup): string[] => [
  resolveAlias({ source: group.source, name: group.name }),
  resolveAlias({ name: group.pluginName }),
];

/**
 * 依次挑选互不重复的别名，全部候选都被占用时交给 uniquifyAliases 追加序号
 * @param candidates - 每个 tab 的别名候选，按优先级排列
 * @param used - 已被占用的别名，如内置平台简写
 * @returns 与输入等长的唯一别名
 */
export const assignLabels = (
  candidates: readonly (readonly string[])[],
  used: readonly string[] = [],
): string[] => {
  const taken = new Set(used);
  const picked = candidates.map((list) => {
    const options = [...new Set(list.map((item) => item.trim()).filter(Boolean))];
    const base = options.find((option) => !taken.has(option)) ?? options[0] ?? UNKNOWN_LABEL;
    taken.add(base);
    return base;
  });
  const seeded = uniquifyAliases([...used, ...picked]);
  return seeded.slice(used.length);
};

/**
 * 旧链接指向已卸载音源时补一个占位 tab，让用户仍能看到当时选的平台
 * @param input - 组装输入
 * @param tabs - 已生成的 tab
 * @returns 占位 tab，无需占位时为 null
 */
const placeholderOf = (
  input: BuildPlatformTabsInput,
  tabs: readonly { key: string }[],
): PlatformTab | null => {
  const selection = input.selection;
  if (!selection) return null;
  const key = pluginTabKey(selection.source);
  if (tabs.some((tab) => tab.key === key)) return null;
  const { pluginId, source } = selection;
  return {
    key,
    label: "",
    title: `${source} (${pluginId}/${source})`,
    entries: [
      {
        pluginId,
        pluginName: pluginId,
        source,
        name: source,
        searchable: false,
        state: "unloaded",
        reason: "unloaded",
        title: `${source} (${pluginId}/${source})`,
      },
    ],
    usable: false,
    reason: "unloaded",
  };
};

/**
 * 组装平台 tab：内置平台在前，插件聚合平台在后，别名全局唯一
 *
 * 内置平台简写作为已占用别名参与去重，插件平台与之冲突时改用插件名首字母
 * @param input - 内置平台、插件与音源快照
 * @returns 平铺后的平台 tab，至少含内置平台或插件平台之一
 */
export const buildPlatformTabs = (input: BuildPlatformTabsInput): PlatformTab[] => {
  const groups = groupEntries(collectPluginEntries(input.plugins, input.knownSources));
  const usableOf = (group: PluginGroup): boolean =>
    group.entries.some((entry) => isEntryUsable(entry, input));

  // 只有真能出结果的插件平台才顶替内置平台，否则内置平台留着仍可用
  const covered = new Set<Platform>();
  for (const group of groups) {
    if (group.platform && usableOf(group)) covered.add(group.platform);
  }

  const builtin: PlatformTab[] = input.builtin
    .filter((tab) => !covered.has(tab.platform))
    .map((tab) => ({
      key: tab.key,
      label: tab.label,
      title: tab.title,
      platform: tab.platform,
      usable: true,
    }));
  const used = builtin.map((tab) => tab.label);

  const pluginTabs: PlatformTab[] = [];
  const candidates: string[][] = [];
  for (const group of groups) {
    const usable = usableOf(group);
    pluginTabs.push({
      key: group.key,
      label: "",
      title: group.entries.map((entry) => entry.title).join(" / "),
      entries: group.entries,
      usable,
      ...(usable ? {} : { reason: groupReason(group) }),
    });
    candidates.push(groupLabelCandidates(group));
  }

  const placeholder = placeholderOf(input, [...builtin, ...pluginTabs]);
  if (placeholder) candidates.push([resolveAlias({ source: input.selection?.source ?? "" })]);

  const labels = assignLabels(candidates, used);
  const labelled = [...pluginTabs, ...(placeholder ? [placeholder] : [])].map((tab, index) => ({
    ...tab,
    label: labels[index] ?? UNKNOWN_LABEL,
  }));
  return [...builtin, ...labelled];
};

/**
 * 设置页可调整的平台项
 */
export interface PlatformOption {
  /** 平台切换条 key：内置平台字面量或插件聚合 key */
  key: string;
  /** 切换条上显示的 2–3 位别名 */
  label: string;
  /** 平台名，插件平台为音源名 */
  title: string;
  /** 插件平台所属插件名，内置平台不设置 */
  pluginName?: string;
}

/**
 * 汇总设置页可调整的平台项，与切换条同源以免两处顺序理解不一致
 * @param tabs - 默认顺序的平台 tab
 * @returns 平台项，顺序为默认顺序
 */
export const collectPlatformOptions = (tabs: readonly PlatformTab[]): PlatformOption[] =>
  tabs.map((tab) => {
    const entry = tab.entries?.[0];
    if (!entry) return { key: tab.key, label: tab.label, title: tab.title };
    return { key: tab.key, label: tab.label, title: entry.name, pluginName: entry.pluginName };
  });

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
 * @param selection - 路由里的插件音源与当前内置平台
 * @returns 命中的 tab key，都命中不到时退回首个 tab
 */
export const resolveSelectionKey = (
  tabs: readonly PlatformTab[],
  selection: { pluginId?: string; source?: string; platform: Platform },
): string => {
  if (selection.pluginId && selection.source) {
    const key = pluginTabKey(selection.source);
    if (tabs.some((tab) => tab.key === key)) return key;
  }
  if (tabs.some((tab) => tab.key === selection.platform)) return selection.platform;
  return tabs[0]?.key ?? "";
};

/**
 * 规划聚合平台的搜索请求
 *
 * 组内只要有可搜索的音源就全走插件，否则退回官方同名平台；
 * 两者都不满足时返回空目标，由调用方提示不可用原因
 * @param entries - 聚合平台内的音源条目
 * @param options - 官方接口可用性与可用平台
 * @returns 插件目标与官方兜底平台
 */
export const planPluginSearch = (
  entries: readonly PluginSourceEntry[],
  options: { onlineAvailable: boolean; usablePlatforms: readonly Platform[] },
): PluginSearchPlan => {
  const seen = new Set<string>();
  const targets: PluginSearchTarget[] = [];
  for (const entry of entries) {
    if (entry.state !== "ready" || !entry.searchable) continue;
    const id = `${entry.pluginId}:${entry.source}`;
    if (seen.has(id)) continue;
    seen.add(id);
    targets.push({ pluginId: entry.pluginId, source: entry.source });
  }
  if (targets.length > 0) return { targets };
  if (!options.onlineAvailable) return { targets };
  for (const entry of entries) {
    const platform = platformOfSource(entry.source);
    if (platform && options.usablePlatforms.includes(platform)) return { platform, targets };
  }
  return { targets };
};
