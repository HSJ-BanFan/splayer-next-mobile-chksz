/**
 * 插件注册表（渲染层）
 *
 * 负责安装 / 卸载 / 启停 / 权限 / 设置 / 更新检查 / 市场拉取与状态广播，
 * 语义对齐 `electron/main/plugins/registry.ts`，清单与脚本落盘到应用数据目录
 */

import {
  defaultMarketSources,
  PluginErrorCodes,
  RESTART_MAX_ATTEMPTS,
} from "@shared/defaults/plugin-api";
import type {
  MarketPlugin,
  MusicUrlRes,
  PluginGrant,
  PluginInfo,
  PluginInstallPreview,
  PluginInstallResult,
  PluginInvokeMenuArgs,
  PluginInvokeMenuResult,
  PluginKind,
  PluginManifest,
  PluginMarketResult,
  PluginPermissions,
  PluginPreviewResult,
  PluginResolveUrlArgs,
  PluginSearchArgs,
  PluginSearchResult,
  PluginSettingItem,
  PluginStatus,
  PluginUpdateInfo,
  SourceCapability,
} from "@shared/types/plugin";
import { dataPath } from "../core/paths";
import { playerPlugin, type NativePluginScriptPayload } from "../plugins/player";
import { storePlugin } from "../plugins/store";
import { errorCodeOf, pluginError, toErrorPayload } from "./errors";
import { dispatchHostCall, type PluginHostDeps } from "./dispatch";
import { isNewerVersion, loadScript, type LoadedScript } from "./manifest";
import { findMarketEntry, readMarketScript } from "./market";
import { matchPluginCover, matchPluginLyric } from "./metadata";
import builtinChkszSource from "../builtin-plugins/chksz.splayer-source.js?raw";
import { fetchMarket, fetchScript } from "./net";
import { callOn, sanitizeSettingValue, settingsOf, type PluginRuntime } from "./runtime";
import {
  isPluginReady,
  loadPlugin,
  setPluginHostCallbacks,
  unloadPlugin,
  sendSettingsUpdate,
} from "./sandbox";
import { searchPluginSource } from "./search";
import { storageDrop } from "./storage";
import { registerPluginLocales, unregisterPluginLocales } from "@/i18n/plugin-locales";

/** 插件脚本读取失败时的兜底应用版本 */
const APP_VERSION = "android";

/** 随应用内置分发的插件脚本 */
interface BuiltinPluginSpec {
  /** 预期插件 id，与脚本头部 @id 一致 */
  id: string;
  /** 脚本源码 */
  source: string;
}

/** 内置插件列表，按用户安装同名插件时以用户版本为准 */
const BUILTIN_PLUGINS: readonly BuiltinPluginSpec[] = [
  {
    id: "chksz.splayer-source",
    source: builtinChkszSource,
  },
];

/** 内置插件不可卸载时的提示 */
const BUILTIN_PLUGIN_LOCKED = "内置插件不可卸载，可在插件列表中禁用它";

/** 清单文件结构 */
interface StoredRegistry {
  version: 1;
  plugins: Record<string, PluginManifest>;
}

/** 已安装插件 */
const runtimes = new Map<string, PluginRuntime>();

/** 已通过在线更新落盘覆盖的内置插件 id，卸载仍受保护，随包版本追上后自动清理 */
const persistedBuiltins = new Set<string>();

/** 偏好缓存，键形如 `plugins.<id>.enabled` */
let prefs: Record<string, string> = {};

/** 状态订阅者 */
const statusListeners = new Set<(info: PluginInfo) => void>();

/** 宿主依赖 */
let hostDeps: PluginHostDeps | null = null;

/** 是否已完成初始化 */
let initialized = false;

/** 最近一次拉取市场时使用的索引列表，供市场来源更新校验复用 */
let activeMarketSources: string[] = defaultMarketSources().map((item) => item.url);

/**
 * 解析本次市场校验使用的索引地址
 * @param sources - 调用方显式传入的索引地址
 * @returns 生效的索引地址列表
 */
const resolveMarketUrls = (sources?: string[]): string[] =>
  sources?.length ? sources : activeMarketSources;

/** 各插件独立统计的沙箱重启次数 */
const restartAttempts = new Map<string, number>();

/** 各插件独立的沙箱重启定时器 */
const restartTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * 取消插件的崩溃重启调度并清空退避计数
 * @param pluginId - 插件 id
 */
const clearRestart = (pluginId: string): void => {
  const timer = restartTimers.get(pluginId);
  if (timer) {
    clearTimeout(timer);
    restartTimers.delete(pluginId);
  }
  restartAttempts.delete(pluginId);
};

/**
 * 取插件数据根目录
 * @returns 目录路径
 */
const pluginsRoot = (): Promise<string> => dataPath("plugins");

/**
 * 取脚本目录
 * @returns 目录路径
 */
const scriptsDir = (): Promise<string> => dataPath("plugins", "scripts");

/**
 * 取清单文件路径
 * @returns 文件路径
 */
const registryPath = (): Promise<string> => dataPath("plugins", "registry.json");

/**
 * 提取错误信息
 * @param error - 任意错误
 * @returns 可展示的错误文本
 */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error ?? "unknown error");

/**
 * 读取文本文件，失败或不存在时返回 null
 * @param path - 文件路径
 * @returns 文件内容
 */
const readTextSafe = async (path: string): Promise<string | null> => {
  try {
    const { text } = await storePlugin.readText({ path });
    return text;
  } catch {
    return null;
  }
};

/**
 * 创建目录，已存在时忽略
 * @param path - 目录路径
 */
const ensureDir = async (path: string): Promise<void> => {
  try {
    await storePlugin.mkdir({ path });
  } catch {
    /* 目录已存在 */
  }
};

/**
 * 建立插件目录结构
 */
const ensureDirs = async (): Promise<void> => {
  await ensureDir(await pluginsRoot());
  await ensureDir(await scriptsDir());
  await ensureDir(await dataPath("plugins", "data"));
};

/**
 * 生成启用状态的偏好键
 * @param pluginId - 插件 id
 * @returns 偏好键
 */
const enabledKey = (pluginId: string): string => `plugins.${pluginId}.enabled`;

/**
 * 生成权限表的偏好键
 * @param pluginId - 插件 id
 * @returns 偏好键
 */
const permissionsKey = (pluginId: string): string => `plugins.${pluginId}.permissions`;

/**
 * 生成设置值的偏好键
 * @param pluginId - 插件 id
 * @returns 偏好键
 */
const settingsKey = (pluginId: string): string => `plugins.${pluginId}.settings`;

/**
 * 写入一条偏好
 * @param key - 偏好键
 * @param value - 偏好值
 */
const writePref = async (key: string, value: string): Promise<void> => {
  prefs[key] = value;
  try {
    await storePlugin.setPref({ key, value });
  } catch (error) {
    console.warn("[plugins] 偏好写入失败", key, error);
  }
};

/**
 * 删除一条偏好
 * @param key - 偏好键
 */
const removePref = async (key: string): Promise<void> => {
  delete prefs[key];
  try {
    await storePlugin.removePref({ key });
  } catch (error) {
    console.warn("[plugins] 偏好删除失败", key, error);
  }
};

/**
 * 读取全部偏好
 */
const loadPrefs = async (): Promise<void> => {
  try {
    const { values } = await storePlugin.getPrefs();
    prefs = { ...values };
  } catch (error) {
    console.warn("[plugins] 偏好读取失败", error);
  }
};

/**
 * 解析权限表
 * @param manifest - 插件清单
 * @returns 权限表，未持久化的项默认允许
 */
const parsePermissions = (manifest: PluginManifest): PluginPermissions => {
  let saved: PluginPermissions = {};
  const raw = prefs[permissionsKey(manifest.id)];
  if (raw) {
    try {
      saved = JSON.parse(raw) as PluginPermissions;
    } catch {
      saved = {};
    }
  }
  const permissions: PluginPermissions = {};
  for (const grant of manifest.grant) {
    permissions[grant] = saved[grant] ?? true;
  }
  return permissions;
};

/**
 * 解析已持久化的设置值
 * @param pluginId - 插件 id
 * @returns 设置值表
 */
const parseSettings = (pluginId: string): Record<string, unknown> => {
  const raw = prefs[settingsKey(pluginId)];
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
};

/**
 * 取插件已授予的权限
 * @param pluginId - 插件 id
 * @returns 权限列表
 */
export const getGrantedPermissions = (pluginId: string): PluginGrant[] => {
  const runtime = runtimes.get(pluginId);
  if (!runtime) return [];
  return runtime.manifest.grant.filter((grant) => runtime.permissions[grant]);
};

/** 音源脚本的典型痕迹：LX 宿主 API 或直接注册音源动作 */
const SOURCE_SCRIPT_MARKERS = [
  /lx\s*[.[]/,
  /globalThis\s*\.\s*lx/,
  /EVENT_NAMES/,
  /musicUrl/,
  /musicSearch/,
  /musicLyric/,
  /musicPic/,
  /musicComment/,
  /sources\s*:/,
];

/** 控制类脚本的典型痕迹，用于插件尚未加载成功时兜底判定 */
const CONTROL_SCRIPT_MARKERS = [
  /\bcontrols\s*[:=]\s*true/,
  /\bmenus\s*[:=]\s*\[/,
  /\bevents\s*[:=]\s*\[/,
];

/** 名称里的音源字样，用于完全混淆、正文无任何可读特征的脚本 */
const SOURCE_NAME_MARKERS = [/音源/, /音乐源/, /乐源/, /music-?source/i, /\bsource\b/i];

/** 类别推导缓存，按注册能力签名失效，避免每次广播都重扫脚本源码 */
const kindCache = new WeakMap<PluginRuntime, { signature: string; kinds: PluginKind[] }>();

/**
 * 推导插件类别
 *
 * 音源优先：已登记音源或脚本带音源痕迹即为音源插件，同时带控制痕迹时两类标签都保留
 * @param input - 插件名、脚本源码与已注册能力
 * @returns 命中的类别标签，音源在前；都判不出时为空数组
 */
export const derivePluginKind = (input: {
  name?: string;
  source?: string;
  sources?: Record<string, unknown>;
  events?: readonly unknown[];
  controls?: boolean;
  settings?: readonly unknown[];
  menus?: readonly unknown[];
}): PluginKind[] => {
  const text = input.source ?? "";
  const controlSide =
    (input.events?.length ?? 0) > 0 ||
    input.controls === true ||
    (input.menus?.length ?? 0) > 0 ||
    CONTROL_SCRIPT_MARKERS.some((marker) => marker.test(text));
  const sourceSide =
    Object.keys(input.sources ?? {}).length > 0 ||
    SOURCE_SCRIPT_MARKERS.some((marker) => marker.test(text)) ||
    (!controlSide && SOURCE_NAME_MARKERS.some((marker) => marker.test(input.name ?? "")));

  if (sourceSide && controlSide) return ["source", "control"];
  if (sourceSide) return ["source"];
  if (controlSide) return ["control"];
  return [];
};

/**
 * 取插件类别，按运行时注册能力缓存
 * @param runtime - 插件运行时
 * @returns 命中的类别标签
 */
const kindsOf = (runtime: PluginRuntime): PluginKind[] => {
  const signature = [
    runtime.manifest.name,
    runtime.status.state,
    Object.keys(runtime.sources).join(","),
    runtime.events.join(","),
    runtime.controls ? "controls" : "",
    runtime.settings.length,
    runtime.menus.length,
  ].join("|");
  const cached = kindCache.get(runtime);
  if (cached && cached.signature === signature) return cached.kinds;

  const kinds = derivePluginKind({
    name: runtime.manifest.name,
    source: runtime.source,
    sources: runtime.sources,
    events: runtime.events,
    controls: runtime.controls,
    settings: runtime.settings,
    menus: runtime.menus,
  });
  kindCache.set(runtime, { signature, kinds });
  return kinds;
};

/**
 * 组装插件信息
 * @param runtime - 插件运行时
 * @returns 对外暴露的插件信息
 */
const infoOf = (runtime: PluginRuntime): PluginInfo => {
  const kinds = kindsOf(runtime);
  return {
    manifest: runtime.manifest,
    permissions: runtime.permissions,
    enabled: runtime.enabled,
    status: runtime.status,
    updateInfo: runtime.updateInfo,
    settingsValues: settingsOf(runtime),
    kind: kinds[0] ?? "unknown",
    kinds,
  };
};

/**
 * 为音源补上宿主侧歌词能力
 *
 * Android 端音源插件普遍只声明 `musicUrl`，歌词由宿主的在线匹配兜底，能力表需如实反映这一点
 * @param sources - 插件上报的音源能力
 * @returns 补入 `musicLyric` 后的能力表，未声明 `musicUrl` 的源原样保留
 */
const withHostLyricAction = (
  sources: Record<string, SourceCapability>,
): Record<string, SourceCapability> =>
  Object.fromEntries(
    Object.entries(sources).map(([key, capability]) => [
      key,
      capability.actions.includes("musicUrl") && !capability.actions.includes("musicLyric")
        ? { ...capability, actions: [...capability.actions, "musicLyric"] }
        : capability,
    ]),
  );

/**
 * 组装就绪状态
 * @param runtime - 插件运行时
 * @returns 就绪状态
 */
const readyStatus = (runtime: PluginRuntime): PluginStatus => ({
  state: "ready",
  sources: withHostLyricAction(runtime.sources),
  events: runtime.events,
  controls: runtime.controls,
  settings: runtime.settings,
  menus: runtime.menus,
});

/**
 * 更新状态并广播，订阅者异常不影响主流程
 * @param runtime - 插件运行时
 * @param status - 新状态
 */
const setStatus = (runtime: PluginRuntime, status: PluginStatus): void => {
  runtime.status = status;
  const info = infoOf(runtime);
  for (const listener of statusListeners) {
    try {
      listener(info);
    } catch (error) {
      console.warn("[plugins] 状态订阅者异常", error);
    }
  }
};

/**
 * 写回清单文件
 */
const writeRegistryFile = async (): Promise<void> => {
  const payload: StoredRegistry = {
    version: 1,
    plugins: Object.fromEntries(
      [...runtimes]
        .filter(
          ([id, runtime]) => runtime.manifest.origin !== "builtin" || persistedBuiltins.has(id),
        )
        .map(([id, runtime]) => [id, runtime.manifest]),
    ),
  };
  await storePlugin.writeText({
    path: await registryPath(),
    text: JSON.stringify(payload, null, 2),
  });
};

/**
 * 创建插件运行时
 * @param manifest - 插件清单
 * @param source - 脚本源码
 * @returns 运行时对象
 */
const createRuntime = (manifest: PluginManifest, source: string): PluginRuntime => ({
  manifest,
  source,
  enabled: true,
  status: { state: "unloaded" },
  loading: false,
  sessionId: 0,
  permissions: parsePermissions(manifest),
  settingsValues: parseSettings(manifest.id),
  updateInfo: null,
  events: [],
  controls: false,
  settings: [],
  menus: [],
  sources: {},
});

/**
 * 启动单个插件
 * @param runtime - 插件运行时
 */
const start = async (runtime: PluginRuntime): Promise<void> => {
  const pluginId = runtime.manifest.id;
  if (isPluginReady(pluginId) || runtime.loading) return;

  runtime.loading = true;
  runtime.sessionId += 1;
  const session = runtime.sessionId;
  setStatus(runtime, { state: "loading" });

  try {
    const sources = await loadPlugin({
      pluginId,
      apiLevel: runtime.manifest.apiLevel,
      locale: navigator.language || "zh-CN",
      appVersion: APP_VERSION,
      // 设置 schema 要等脚本注册后才知道，加载时直接下发已持久化的全部设置，
      // 未持久化的项由 worker 在注册设置项时补默认值，避免冷启动把已保存的 Key / 开关覆盖成默认值
      userSettings: { ...runtime.settingsValues },
      source: runtime.source,
      scriptInfo: {
        name: runtime.manifest.name,
        description: runtime.manifest.description ?? "",
        version: runtime.manifest.version,
        author: runtime.manifest.author ?? "",
        homepage: runtime.manifest.homepage ?? "",
      },
    });
    if (runtime.sessionId !== session) return;
    // 脚本可能在 ready 之前就上报过音源，合并而不是覆盖，避免刚注册的能力被空表清掉
    runtime.sources = { ...runtime.sources, ...sources };
    if (runtime.status.state !== "ready") setStatus(runtime, readyStatus(runtime));
  } catch (error) {
    if (runtime.sessionId !== session) return;
    // 当前插件的崩溃由 onHostLost 单独退避重试，不把加载失败误判为脚本错误
    if (errorCodeOf(error) === PluginErrorCodes.WORKER_CRASHED) return;
    if (runtime.status.state === "error") return;
    setStatus(runtime, { state: "error", error: toErrorPayload(error) });
  } finally {
    runtime.loading = false;
  }
};

/**
 * 停止单个插件
 * @param runtime - 插件运行时
 */
const stop = async (runtime: PluginRuntime): Promise<void> => {
  clearRestart(runtime.manifest.id);
  runtime.sessionId += 1;
  runtime.loading = false;
  unloadPlugin(runtime.manifest.id);
  // 插件停用后它的界面语言也要一并收回，正在使用时回落到系统语言
  unregisterPluginLocales(runtime.manifest.id);
  setStatus(runtime, { state: "unloaded" });
};

/**
 * 读取已安装插件并恢复状态
 */
const loadInstalled = async (): Promise<void> => {
  const raw = await readTextSafe(await registryPath());
  if (!raw) return;

  let stored: StoredRegistry;
  try {
    stored = JSON.parse(raw) as StoredRegistry;
  } catch (error) {
    console.warn("[plugins] 清单解析失败", error);
    return;
  }

  const scripts = await scriptsDir();
  let pruned = false;
  for (const [id, manifest] of Object.entries(stored.plugins ?? {})) {
    const fileName = manifest.fileName ?? `${id}.js`;
    const text = await readTextSafe(`${scripts}/${fileName}`);
    if (!text) {
      // 脚本缺失的条目留在清单里会变成装不出来的幽灵卡片，顺手清理
      console.warn("[plugins] 脚本缺失，已从清单移除", id, fileName);
      pruned = true;
      continue;
    }

    let script: LoadedScript;
    try {
      script = await loadScript(text, fileName);
    } catch (error) {
      console.warn("[plugins] 脚本恢复失败，已从清单移除", id, error);
      pruned = true;
      continue;
    }

    const isKnownBuiltin = BUILTIN_PLUGINS.some((spec) => spec.id === id);
    const origin = manifest.origin === "builtin" && isKnownBuiltin ? "builtin" : "user";
    const merged: PluginManifest = {
      ...script.manifest,
      id,
      origin,
      installSource: manifest.installSource,
      updateUrl: script.manifest.updateUrl ?? manifest.updateUrl,
      installedAt: manifest.installedAt ?? script.manifest.installedAt,
      updatedAt: manifest.updatedAt,
    };
    const runtime = createRuntime(merged, script.source);
    runtime.enabled = prefs[enabledKey(id)] !== "0";
    runtimes.set(id, runtime);
    if (origin === "builtin") persistedBuiltins.add(id);
  }
  if (pruned) await writeRegistryFile();
};

/**
 * 注入随应用内置分发的插件
 *
 * 已安装同 id 的用户版本时保留用户版本；在线更新过的内置副本若仍比随包版本更新则继续保留，
 * 随包版本追上或超过后自动切回随包版本并清理冗余落盘，启用状态、权限、设置与存储均保持不变
 */
const seedBuiltinPlugins = async (): Promise<void> => {
  let registryDirty = false;
  for (const spec of BUILTIN_PLUGINS) {
    let script: LoadedScript;
    try {
      script = await loadScript(spec.source, `${spec.id}.js`);
    } catch (error) {
      console.warn(`[plugins] 内置插件加载失败: ${spec.id}`, error);
      continue;
    }
    const existing = runtimes.get(script.manifest.id);
    // 用户自行安装了同 id 插件：以用户版本为准，不被内置版本覆盖
    if (existing && existing.manifest.origin !== "builtin") continue;
    const isPersistedOverride = Boolean(existing && persistedBuiltins.has(existing.manifest.id));
    if (existing && isPersistedOverride) {
      if (isNewerVersion(existing.manifest.version, script.manifest.version)) continue;
      persistedBuiltins.delete(existing.manifest.id);
      registryDirty = true;
      try {
        await storePlugin.remove({ path: `${await scriptsDir()}/${existing.manifest.fileName}` });
      } catch (error) {
        console.warn("[plugins] 旧内置更新脚本删除失败", existing.manifest.fileName, error);
      }
    } else if (existing && existing.manifest.hash === script.manifest.hash) {
      continue;
    }

    const manifest: PluginManifest = {
      ...script.manifest,
      origin: "builtin",
      installedAt: existing?.manifest.installedAt ?? Date.now(),
      updatedAt: existing?.manifest.updatedAt,
    };
    if (existing) {
      await stop(existing);
      runtimes.delete(existing.manifest.id);
    }
    const runtime = createRuntime(manifest, script.source);
    if (existing) {
      runtime.enabled = existing.enabled;
      // 新版本可能新增权限项：以新清单的默认授权为底，再叠加上一轮的运行态覆盖
      runtime.permissions = { ...runtime.permissions, ...existing.permissions };
      runtime.settingsValues = { ...existing.settingsValues };
    } else {
      runtime.enabled = prefs[enabledKey(manifest.id)] !== "0";
    }
    runtimes.set(manifest.id, runtime);
  }
  if (registryDirty) await writeRegistryFile();
};

/**
 * 将内存内置插件脚本同步给原生后台 QuickJS 沙箱，并触发原生插件缓存失效
 *
 * 用户已安装与在线更新落盘的插件由原生 `NativePluginLoader` 直接读取磁盘，
 * 此处仅下发未落盘的启用中内置插件源码，避免经桥接重复传输用户插件全文；
 * 即使列表为空也仍发起同步调用，以确保启停/安装/卸载/权限/设置变化后刷新原生缓存
 */
const syncNativePluginScripts = async (): Promise<void> => {
  const sync = playerPlugin?.setNativePluginScripts;
  if (typeof sync !== "function") return;
  const plugins: NativePluginScriptPayload[] = [];
  for (const runtime of runtimes.values()) {
    const id = runtime.manifest.id;
    if (runtime.manifest.origin !== "builtin") continue;
    if (persistedBuiltins.has(id)) continue;
    if (!runtime.enabled) continue;
    plugins.push({
      pluginId: id,
      source: runtime.source,
      fileName: runtime.manifest.fileName,
      apiLevel: runtime.manifest.apiLevel,
      locale: navigator.language || "zh-CN",
      appVersion: APP_VERSION,
      userSettings: { ...settingsOf(runtime), ...runtime.settingsValues },
      scriptInfo: {
        name: runtime.manifest.name,
        description: runtime.manifest.description ?? "",
        version: runtime.manifest.version,
        author: runtime.manifest.author ?? "",
        homepage: runtime.manifest.homepage ?? "",
      },
      networkAllowed: runtime.permissions.network !== false,
    });
  }
  try {
    await sync({ plugins });
  } catch (error) {
    console.warn("[plugins] 同步原生后台插件脚本失败", error);
  }
};

/**
 * 单个插件沙箱失联后的独立重启调度
 * @param pluginId - 失联的插件 id
 */
const handleHostLost = (pluginId: string): void => {
  const runtime = runtimes.get(pluginId);
  if (!runtime?.enabled || restartTimers.has(pluginId)) return;
  const attempts = (restartAttempts.get(pluginId) ?? 0) + 1;
  restartAttempts.set(pluginId, attempts);
  runtime.loading = false;

  if (attempts > RESTART_MAX_ATTEMPTS) {
    setStatus(runtime, {
      state: "error",
      error: {
        code: PluginErrorCodes.WORKER_CRASHED,
        message: `plugin "${pluginId}" worker crashed too many times`,
      },
    });
    return;
  }

  setStatus(runtime, { state: "loading" });

  const delay = [2_000, 8_000, 30_000][attempts - 1] ?? 30_000;
  const timer = setTimeout(() => {
    restartTimers.delete(pluginId);
    const current = runtimes.get(pluginId);
    if (current?.enabled) void start(current);
  }, delay);
  restartTimers.set(pluginId, timer);
};

/**
 * 绑定沙箱回调
 */
const registerCallbacks = (): void => {
  setPluginHostCallbacks({
    onReady: (pluginId, sources) => {
      clearRestart(pluginId);
      const runtime = runtimes.get(pluginId);
      if (!runtime) return;
      // 同 start()：ready 可能晚于脚本自己上报的音源
      runtime.sources = { ...runtime.sources, ...sources };
      if (runtime.status.state !== "ready") setStatus(runtime, readyStatus(runtime));
    },
    onSourcesUpdate: (pluginId, sources) => {
      const runtime = runtimes.get(pluginId);
      if (!runtime) return;
      runtime.sources = { ...runtime.sources, ...sources };
      setStatus(runtime, readyStatus(runtime));
    },
    onRegistered: (pluginId, registration) => {
      const runtime = runtimes.get(pluginId);
      if (!runtime) return;
      runtime.events = registration.events;
      runtime.controls = registration.controls;
      runtime.settings = registration.settings;
      runtime.menus = registration.menus;
      registerPluginLocales(pluginId, registration.locales);
      setStatus(runtime, readyStatus(runtime));
    },
    onHostCall: (pluginId, callId, method, args, sessionId) => {
      if (!hostDeps) return;
      void dispatchHostCall(
        hostDeps,
        pluginId,
        () => getGrantedPermissions(pluginId),
        callId,
        method,
        args,
        () => {
          const runtime = runtimes.get(pluginId);
          // 脚本顶层执行期间还没 ready，此时发起的宿主调用必须照常受理，
          // 否则 worker 内等待回包的 Promise 会永久挂起（例如加载期先请求版本接口的音源）
          return Boolean(runtime && runtime.enabled);
        },
        sessionId,
      );
    },
    onLog: (pluginId, level, args) => {
      const prefix = pluginId ? `[plugin:${pluginId}]` : "[plugin-host]";
      console[level](prefix, ...args);
    },
    onUpdateAvailable: (pluginId, info) => {
      const runtime = runtimes.get(pluginId);
      if (!runtime) return;
      // 脚本自行上报的更新仅适用于内置插件或明确手动导入的插件，市场渠道不能被脚本劫持
      if (runtime.manifest.origin !== "builtin" && runtime.manifest.installSource !== "manual") {
        return;
      }
      runtime.updateInfo = info;
      setStatus(runtime, runtime.status);
    },
    onFatal: (pluginId, error) => {
      const runtime = runtimes.get(pluginId);
      if (!runtime) return;
      setStatus(runtime, { state: "error", error });
    },
    onHostLost: (pluginId) => handleHostLost(pluginId),
  });
};

/**
 * 初始化插件注册表
 * @param deps - 宿主依赖
 */
export const initPluginRegistry = async (deps: PluginHostDeps): Promise<void> => {
  if (initialized) return;
  initialized = true;
  hostDeps = deps;
  registerCallbacks();

  try {
    await ensureDirs();
    await loadPrefs();
    await loadInstalled();
    await seedBuiltinPlugins();
    await syncNativePluginScripts();
    for (const runtime of runtimes.values()) {
      if (runtime.enabled) void start(runtime);
    }
  } catch (error) {
    console.warn("[plugins] 初始化失败", error);
  }
};

/**
 * 列出全部插件，异常时返回空数组
 * @returns 插件信息列表
 */
export const listPlugins = (): PluginInfo[] => {
  try {
    return [...runtimes.values()].map(infoOf);
  } catch (error) {
    console.warn("[plugins] 列表组装失败", error);
    return [];
  }
};

/**
 * 从脚本源码安装插件
 *
 * 与桌面端一致：落盘解压后的明文源码，同 id 覆盖安装会先停掉旧实例再重新启用
 * @param raw - 脚本文本，可能带 `gz_` 前缀
 * @param originUrl - 脚本下载地址，脚本未声明 `@updateUrl` 时用它作为更新来源
 * @param installSource - 宿主记录的实际安装渠道
 * @returns 安装结果，脚本首次加载失败时带 warning
 */
export const installFromSource = async (
  raw: string,
  originUrl?: string,
  installSource: "market" | "manual" = "manual",
): Promise<PluginInstallResult> => {
  try {
    const script = await loadScript(raw);
    const manifest = script.manifest;
    // 用户手动安装的插件标记为用户来源，同 id 时可覆盖内置版本并允许卸载 / 更新
    manifest.origin = "user";
    manifest.installSource = installSource;
    // 音源脚本大多没写 @updateUrl，从链接安装时记住来源，后续才能检查更新
    if (originUrl && !manifest.updateUrl) manifest.updateUrl = originUrl;
    await ensureDirs();
    const scripts = await scriptsDir();
    await storePlugin.writeText({ path: `${scripts}/${manifest.fileName}`, text: script.source });

    const existing = runtimes.get(manifest.id);
    if (existing) {
      await stop(existing);
      // 同 id 覆盖安装可能换了文件名，旧脚本留着会在 scripts 下堆积
      if (existing.manifest.fileName !== manifest.fileName) {
        try {
          await storePlugin.remove({ path: `${scripts}/${existing.manifest.fileName}` });
        } catch (error) {
          console.warn("[plugins] 旧脚本删除失败", existing.manifest.fileName, error);
        }
      }
    }

    const runtime = createRuntime(manifest, script.source);
    runtime.enabled = true;
    persistedBuiltins.delete(manifest.id);
    runtimes.set(manifest.id, runtime);
    await writeRegistryFile();
    await writePref(enabledKey(manifest.id), "1");
    await syncNativePluginScripts();

    // 安装成功与否只看落盘与启用，脚本跑不起来的原因由状态广播回到卡片
    await start(runtime);
    const warning = runtime.status.state === "error" ? runtime.status.error.message : undefined;
    return { ok: true, id: manifest.id, warning };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 从网络地址安装插件
 * @param url - 脚本地址
 * @returns 安装结果
 */
export const installFromUrl = async (url: string): Promise<PluginInstallResult> => {
  try {
    const raw = await fetchScript(url);
    return await installFromSource(raw, url, "manual");
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 按市场索引核对标识与版本后直接安装，不信任渲染端传入的脚本地址
 * @param id - 市场插件标识
 * @param version - 用户选定的版本
 * @param sources - 可选的活跃市场索引地址列表
 * @returns 安装结果
 */
export const installFromMarket = async (
  id: string,
  version: string,
  sources?: string[],
): Promise<PluginInstallResult> => {
  try {
    const entry = await findMarketEntry(id, resolveMarketUrls(sources));
    if (!entry || entry.version !== version) {
      return { ok: false, error: "Marketplace selection changed" };
    }
    const { raw, loaded } = await readMarketScript(entry);
    const existing = runtimes.get(loaded.manifest.id);
    if (existing && !isNewerVersion(version, existing.manifest.version)) {
      return { ok: false, error: "Plugin is already up to date" };
    }
    return await installFromSource(raw, entry.updateUrl, "market");
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/** 等待用户确认的安装脚本有效期 */
const PREVIEW_TTL = 5 * 60_000;

/** 同时暂存的待确认安装数量上限 */
const MAX_STAGED_PREVIEWS = 8;

/** 待确认安装的暂存脚本 */
interface StagedInstall {
  raw: string;
  originUrl?: string;
  installSource: "market" | "manual";
  expiresAt: number;
}

const stagedInstalls = new Map<string, StagedInstall>();
let previewSequence = 0;

/** 清理过期和超出数量上限的暂存脚本 */
const pruneStaged = (): void => {
  const now = Date.now();
  for (const [token, staged] of stagedInstalls) {
    if (staged.expiresAt <= now) stagedInstalls.delete(token);
  }
  while (stagedInstalls.size >= MAX_STAGED_PREVIEWS) {
    const oldest = stagedInstalls.keys().next().value;
    if (oldest === undefined) break;
    stagedInstalls.delete(oldest);
  }
};

/**
 * 暂存脚本并生成安装确认摘要，不写入插件目录
 * @param raw - 脚本文本或带 gz_ 前缀的压缩脚本
 * @param originUrl - 脚本下载地址，用于继承更新来源
 * @param installSource - 宿主记录的安装渠道
 * @returns 清单摘要或解析错误
 */
export const previewPluginSource = async (
  raw: string,
  originUrl?: string,
  installSource: "market" | "manual" = "manual",
): Promise<PluginPreviewResult> => {
  try {
    const script = await loadScript(raw);
    const manifest = script.manifest;
    pruneStaged();
    previewSequence += 1;
    const token = `${Date.now().toString(36)}-${previewSequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    stagedInstalls.set(token, {
      raw,
      originUrl,
      installSource,
      expiresAt: Date.now() + PREVIEW_TTL,
    });
    const preview: PluginInstallPreview = {
      token,
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      author: manifest.author,
      homepage: manifest.homepage,
      grant: [...manifest.grant],
      installedVersion: runtimes.get(manifest.id)?.manifest.version,
    };
    return { ok: true, preview };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 下载脚本并生成安装确认摘要，不安装
 * @param url - 脚本地址
 * @returns 清单摘要或下载解析错误
 */
export const previewPluginFromUrl = async (url: string): Promise<PluginPreviewResult> => {
  try {
    const raw = await fetchScript(url);
    return await previewPluginSource(raw, url, "manual");
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 按市场索引核对标识与版本后暂存脚本并生成安装确认摘要
 * @param id - 市场插件标识
 * @param version - 用户选定的版本
 * @param sources - 可选的活跃市场索引地址列表
 * @returns 清单摘要或校验错误
 */
export const previewPluginFromMarket = async (
  id: string,
  version: string,
  sources?: string[],
): Promise<PluginPreviewResult> => {
  try {
    const entry = await findMarketEntry(id, resolveMarketUrls(sources));
    if (!entry || entry.version !== version) {
      return { ok: false, error: "Marketplace selection changed" };
    }
    const { raw, loaded } = await readMarketScript(entry);
    const existing = runtimes.get(loaded.manifest.id);
    if (existing && !isNewerVersion(version, existing.manifest.version)) {
      return { ok: false, error: "Plugin is already up to date" };
    }
    return await previewPluginSource(raw, entry.updateUrl, "market");
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 使用用户确认过的令牌安装暂存脚本
 * @param token - 预览令牌
 * @returns 安装结果
 */
export const confirmPluginPreview = async (token: string): Promise<PluginInstallResult> => {
  pruneStaged();
  const staged = stagedInstalls.get(token);
  stagedInstalls.delete(token);
  if (!staged) return { ok: false, error: "plugin install confirmation expired" };
  return installFromSource(staged.raw, staged.originUrl, staged.installSource);
};

/**
 * 丢弃待确认的暂存脚本
 * @param token - 预览令牌
 */
export const discardPluginPreview = (token: string): void => {
  stagedInstalls.delete(token);
};

/**
 * 卸载插件
 * @param pluginId - 插件 id
 * @returns 卸载结果
 */
export const uninstallPlugin = async (
  pluginId: string,
): Promise<{ ok: boolean; error?: string }> => {
  const runtime = runtimes.get(pluginId);
  if (!runtime) return { ok: false, error: "plugin not found" };
  if (runtime.manifest.origin === "builtin") {
    return { ok: false, error: BUILTIN_PLUGIN_LOCKED };
  }

  try {
    await stop(runtime);
    await storageDrop(pluginId);
    runtimes.delete(pluginId);
    await writeRegistryFile();
    try {
      await storePlugin.remove({ path: `${await scriptsDir()}/${runtime.manifest.fileName}` });
    } catch (error) {
      console.warn("[plugins] 脚本删除失败", pluginId, error);
    }
    await removePref(enabledKey(pluginId));
    await removePref(permissionsKey(pluginId));
    await removePref(settingsKey(pluginId));
    await syncNativePluginScripts();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 启用或禁用插件
 * @param pluginId - 插件 id
 * @param enabled - 是否启用
 */
export const setPluginEnabled = async (pluginId: string, enabled: boolean): Promise<void> => {
  const runtime = runtimes.get(pluginId);
  if (!runtime) throw pluginError(PluginErrorCodes.NOT_FOUND, `plugin ${pluginId} not found`);

  runtime.enabled = enabled;
  await writePref(enabledKey(pluginId), enabled ? "1" : "0");
  await syncNativePluginScripts();

  if (enabled) {
    clearRestart(pluginId);
    if (runtime.status.state !== "ready") await start(runtime);
  } else {
    await stop(runtime);
    setStatus(runtime, { state: "disabled" });
  }
};

/**
 * 修改插件权限
 * @param pluginId - 插件 id
 * @param grant - 权限项
 * @param enabled - 是否授予
 */
export const setPluginPermission = async (
  pluginId: string,
  grant: PluginGrant,
  enabled: boolean,
): Promise<void> => {
  const runtime = runtimes.get(pluginId);
  if (!runtime || !runtime.manifest.grant.includes(grant) || typeof enabled !== "boolean") {
    throw pluginError(PluginErrorCodes.UNKNOWN, "Invalid plugin permission");
  }
  if (runtime.permissions[grant] === enabled) return;

  runtime.permissions = { ...runtime.permissions, [grant]: enabled };
  await writePref(permissionsKey(pluginId), JSON.stringify(runtime.permissions));
  await syncNativePluginScripts();
  setStatus(runtime, runtime.status);
};

/**
 * 修改插件设置项
 * @param pluginId - 插件 id
 * @param key - 设置键
 * @param value - 设置值
 */
export const setPluginSetting = async (
  pluginId: string,
  key: string,
  value: unknown,
): Promise<void> => {
  const runtime = runtimes.get(pluginId);
  if (!runtime) return;

  const item: PluginSettingItem | undefined = runtime.settings.find((entry) => entry.key === key);
  if (!item) return;

  const sanitized = sanitizeSettingValue(item, value);
  runtime.settingsValues = { ...runtime.settingsValues, [key]: sanitized };
  await writePref(settingsKey(pluginId), JSON.stringify(runtime.settingsValues));
  await syncNativePluginScripts();

  if (isPluginReady(pluginId)) sendSettingsUpdate(pluginId, { [key]: sanitized });
  setStatus(runtime, runtime.status);
};

/**
 * 检查插件更新
 *
 * 内置插件与手动导入插件沿用其声明的 `@updateUrl`，市场安装及未记录来源的旧安装仅从活跃市场索引核对
 * @param pluginId - 插件 id
 * @returns 更新检查结果
 */
export const checkPluginUpdate = async (
  pluginId: string,
): Promise<{ ok: boolean; hasUpdate: boolean; plugin?: PluginInfo; error?: string }> => {
  const runtime = runtimes.get(pluginId);
  if (!runtime) return { ok: false, hasUpdate: false };

  const installed = runtime.manifest;
  const usesDirectUpdateUrl =
    installed.origin === "builtin" || installed.installSource === "manual";

  try {
    let remote: PluginManifest | undefined;
    let url: string | undefined;
    let digest: string | undefined;

    if (usesDirectUpdateUrl) {
      url = installed.updateUrl;
      if (!url) return { ok: false, hasUpdate: false, plugin: infoOf(runtime) };
      remote = (await loadScript(await fetchScript(url))).manifest;
    } else {
      const entry = await findMarketEntry(pluginId, resolveMarketUrls());
      if (entry && isNewerVersion(entry.version, installed.version)) {
        const candidate = await readMarketScript(entry);
        remote = candidate.loaded.manifest;
        url = entry.updateUrl;
        digest = candidate.digest;
      }
    }

    if (runtimes.get(pluginId) !== runtime || runtime.manifest !== installed) {
      return { ok: false, hasUpdate: false };
    }

    runtime.marketDigest = digest;
    const hasUpdate = Boolean(
      remote && remote.id === pluginId && isNewerVersion(remote.version, installed.version),
    );

    if (!hasUpdate || !remote || !url) {
      if (runtime.updateInfo) {
        runtime.updateInfo = null;
        setStatus(runtime, runtime.status);
      }
      return { ok: true, hasUpdate: false, plugin: infoOf(runtime) };
    }

    const info: PluginUpdateInfo = {
      version: remote.version,
      log: remote.changelog,
      updateUrl: url,
      updatedAt: Date.now(),
      name: remote.name,
      author: remote.author,
      homepage: remote.homepage,
      grant: [...remote.grant],
      hash: remote.hash,
    };
    runtime.updateInfo = info;
    setStatus(runtime, runtime.status);
    return { ok: true, hasUpdate: true, plugin: infoOf(runtime) };
  } catch (error) {
    return { ok: false, hasUpdate: false, plugin: infoOf(runtime), error: messageOf(error) };
  }
};

/**
 * 应用插件更新
 *
 * 内置插件与手动插件按预览哈希复核直链脚本；市场插件额外复核市场条目仍存在且内容 SHA-256 摘要未变
 * @param pluginId - 插件 id
 * @returns 更新结果
 */
export const applyPluginUpdate = async (
  pluginId: string,
): Promise<{ ok: boolean; plugin?: PluginInfo; error?: string; fallbackUrl?: string }> => {
  const runtime = runtimes.get(pluginId);
  if (!runtime) return { ok: false, error: "plugin not found" };

  const installed = runtime.manifest;
  const offer = runtime.updateInfo;
  const usesDirectUpdateUrl =
    installed.origin === "builtin" || installed.installSource === "manual";
  const url = usesDirectUpdateUrl ? (offer?.updateUrl ?? installed.updateUrl) : offer?.updateUrl;
  if (!url) return { ok: false, error: "plugin has no update url" };

  try {
    let script: LoadedScript;
    if (usesDirectUpdateUrl) {
      const raw = await fetchScript(url);
      script = await loadScript(raw, installed.fileName);
    } else {
      const digest = runtime.marketDigest;
      const entry = await findMarketEntry(pluginId, resolveMarketUrls());
      if (
        !digest ||
        !offer ||
        !entry ||
        entry.version !== offer.version ||
        entry.updateUrl !== offer.updateUrl
      ) {
        return {
          ok: false,
          error: "Marketplace update changed; check again",
          fallbackUrl: url,
        };
      }
      const candidate = await readMarketScript(entry);
      if (candidate.digest !== digest) {
        return {
          ok: false,
          error: "Marketplace content changed; check again",
          fallbackUrl: url,
        };
      }
      script = {
        ...candidate.loaded,
        manifest: {
          ...candidate.loaded.manifest,
          fileName: installed.fileName,
        },
      };
    }

    if (
      runtimes.get(pluginId) !== runtime ||
      runtime.updateInfo !== offer ||
      runtime.manifest !== installed
    ) {
      return { ok: false, error: "Plugin selection changed; check again", fallbackUrl: url };
    }
    if (script.manifest.id !== pluginId) {
      return { ok: false, error: "plugin name changed, please reinstall manually" };
    }
    if (offer?.hash && offer.hash !== script.manifest.hash) {
      return { ok: false, error: "plugin update changed, please check again", fallbackUrl: url };
    }

    await ensureDirs();
    const manifest: PluginManifest = {
      ...script.manifest,
      origin: installed.origin ?? "user",
      installSource:
        installed.origin === "builtin"
          ? installed.installSource
          : usesDirectUpdateUrl
            ? "manual"
            : "market",
      // 新脚本可能没写 @updateUrl，沿用旧值以便下次还能检查更新
      updateUrl: script.manifest.updateUrl ?? installed.updateUrl,
      fileName: installed.fileName,
      installedAt: installed.installedAt,
      updatedAt: Date.now(),
    };
    const scripts = await scriptsDir();
    await storePlugin.writeText({ path: `${scripts}/${manifest.fileName}`, text: script.source });
    if (manifest.origin === "builtin") persistedBuiltins.add(pluginId);

    await stop(runtime);
    runtime.manifest = manifest;
    runtime.source = script.source;
    runtime.updateInfo = null;
    runtime.marketDigest = undefined;
    runtime.events = [];
    runtime.controls = false;
    runtime.settings = [];
    runtime.menus = [];
    runtime.sources = {};
    runtime.permissions = parsePermissions(manifest);
    runtime.settingsValues = parseSettings(pluginId);
    await writeRegistryFile();
    await syncNativePluginScripts();

    if (runtime.enabled) {
      await start(runtime);
    } else {
      setStatus(runtime, { state: "disabled" });
    }
    return { ok: true, plugin: infoOf(runtime) };
  } catch (error) {
    return { ok: false, error: messageOf(error), fallbackUrl: url };
  }
};

/**
 * 解析插件音源直链
 * @param args - 解析参数
 * @returns 直链结果
 */
export const resolvePluginUrl = async (args: PluginResolveUrlArgs): Promise<MusicUrlRes> => {
  const runtime = runtimes.get(args.pluginId);
  if (!runtime) {
    throw pluginError(PluginErrorCodes.NOT_FOUND, `plugin ${args.pluginId} not found`);
  }
  if (runtime.status.state !== "ready") {
    throw pluginError(PluginErrorCodes.NOT_READY, `plugin ${args.pluginId} not ready`);
  }

  const result = (await callOn(runtime, "musicUrl", {
    source: args.source ?? "",
    quality: args.quality ?? "hq",
    musicInfo: args.musicInfo,
  })) as MusicUrlRes | undefined;

  if (!result || typeof result.url !== "string" || !result.url) {
    throw pluginError(PluginErrorCodes.UNKNOWN, "invalid plugin url result");
  }
  return result;
};

/**
 * 调用插件音源搜索
 * @param args - 搜索参数
 * @returns 搜索结果
 */
export const searchByPlugin = async (args: PluginSearchArgs): Promise<PluginSearchResult> => {
  const runtime = runtimes.get(args.pluginId);
  if (!runtime) {
    throw pluginError(PluginErrorCodes.NOT_FOUND, `plugin ${args.pluginId} not found`);
  }
  return searchPluginSource(runtime, args);
};

/**
 * 调用插件菜单点击
 * @param args - 菜单参数
 * @returns 菜单点击结果
 */
export const invokePluginMenu = async (
  args: PluginInvokeMenuArgs,
): Promise<PluginInvokeMenuResult> => {
  const runtime = runtimes.get(args.pluginId);
  if (!runtime) return { ok: false, error: "plugin not found" };

  const granted = (): boolean => getGrantedPermissions(args.pluginId).includes("ui");
  if (!granted()) return { ok: false, error: "Plugin UI permission denied" };

  try {
    const result = (await callOn(runtime, "menuClick", {
      menuId: args.menuId,
      track: args.track,
    })) as { toast?: string; openUrl?: string; copyText?: string } | undefined;

    if (!granted()) return { ok: false, error: "Plugin UI permission denied" };
    return { ok: true, toast: result?.toast, openUrl: result?.openUrl, copyText: result?.copyText };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 匹配插件歌词
 * @param args - 匹配参数
 * @returns 匹配结果
 */
export const matchLyricByPlugin = async (
  args: Parameters<typeof matchPluginLyric>[0],
): Promise<Awaited<ReturnType<typeof matchPluginLyric>>> => {
  const runtime = runtimes.get(args.pluginId);
  if (!runtime) return { ok: false, error: "plugin not found" };
  try {
    return await matchPluginLyric(args, runtime);
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 匹配插件封面
 * @param args - 匹配参数
 * @returns 匹配结果
 */
export const matchCoverByPlugin = async (
  args: Parameters<typeof matchPluginCover>[0],
): Promise<Awaited<ReturnType<typeof matchPluginCover>>> => {
  const runtime = runtimes.get(args.pluginId);
  if (!runtime) return { ok: false, error: "plugin not found" };
  try {
    return await matchPluginCover(args, runtime);
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 拉取插件市场索引
 *
 * 多个索引并发拉取后按 id 去重；部分索引失败时照常返回可用条目，并把失败信息带回界面
 * @param sources - 参与合并的索引地址，缺省只用内置索引
 * @returns 市场插件列表与逐索引失败信息
 */
export const listMarketPlugins = async (sources?: string[]): Promise<PluginMarketResult> => {
  const urls = sources?.length ? sources : defaultMarketSources().map((item) => item.url);
  if (sources?.length) activeMarketSources = [...sources];
  const result = await fetchMarket(urls).catch((error: unknown) => ({
    plugins: [] as MarketPlugin[],
    errors: urls.map((url) => ({ url, message: messageOf(error) })),
  }));
  if (result.errors.length === urls.length) {
    return { ok: false, plugins: [], error: result.errors[0]?.message, errors: result.errors };
  }
  return { ok: true, plugins: result.plugins, errors: result.errors };
};

/**
 * 订阅插件状态变化
 * @param listener - 状态回调
 * @returns 取消订阅函数
 */
export const onPluginStatus = (listener: (info: PluginInfo) => void): (() => void) => {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
};

/**
 * 读取插件运行时
 * @param pluginId - 插件 id
 * @returns 运行时，未安装时为 undefined
 */
export const getPluginRuntime = (pluginId: string): PluginRuntime | undefined =>
  runtimes.get(pluginId);
