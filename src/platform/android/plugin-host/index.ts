/**
 * Android 插件系统入口
 *
 * 把注册表、沙箱与原生桥组装成 `window.api.plugins`，行为对齐桌面端主进程实现
 */

import type { PluginInstallResult, PluginPreviewResult, PluginsApi } from "@shared/types/plugin";
import type { AppApi } from "../types";
import { storePlugin } from "../plugins/store";
import { installFromSource, initPluginRegistry, previewPluginSource } from "./registry";
import {
  applyPluginUpdate,
  checkPluginUpdate,
  confirmPluginPreview,
  discardPluginPreview,
  installFromMarket as installPluginFromMarket,
  installFromUrl as installPluginFromUrl,
  invokePluginMenu,
  listMarketPlugins,
  listPlugins,
  matchCoverByPlugin,
  matchLyricByPlugin,
  onPluginStatus,
  previewPluginFromMarket,
  previewPluginFromUrl,
  resolvePluginUrl,
  searchByPlugin,
  setPluginEnabled,
  setPluginPermission,
  setPluginSetting,
  uninstallPlugin,
} from "./registry";

/** 插件 api 依赖 */
export interface PluginApiDeps {
  /** 曲库 api，用于 music.searchLibrary */
  library: AppApi["library"];
}

/** 等待插件进入终态的最长时间 */
const WAIT_PLUGIN_TIMEOUT = 12_000;

/** 文件选择器关闭后等待 change 事件的宽限，超时即按取消处理 */
const PICK_CANCEL_DELAY = 800;

/**
 * 提取错误信息
 * @param error - 任意错误
 * @returns 可展示的错误文本
 */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error ?? "unknown error");

/**
 * 等待指定插件完成加载
 * @param pluginId - 插件 id
 */
const waitForPlugin = async (pluginId: string): Promise<void> => {
  const deadline = Date.now() + WAIT_PLUGIN_TIMEOUT;
  while (Date.now() < deadline) {
    const info = listPlugins().find((item) => item.manifest.id === pluginId);
    if (!info) return;
    const state = info.status.state;
    if (state === "ready" || state === "error" || state === "disabled") return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
};

/**
 * 读取脚本文件文本
 *
 * 部分第三方音源脚本仍是 GBK 编码，直接 `File.text()` 会解出替换字符，
 * 让 `@name` / `@id` 等头部字段变成乱码，安装后既认不出插件也接不上音源
 * @param file - 用户选择的脚本文件
 * @returns 脚本文本
 */
const readScriptText = async (file: File): Promise<string> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const utf8 = new TextDecoder("utf-8").decode(bytes);
  if (!utf8.includes("�")) return utf8;
  try {
    return new TextDecoder("gb18030").decode(bytes);
  } catch {
    return utf8;
  }
};

/** 本地脚本选择结果 */
type PickedScript = { ok: true; text: string } | { ok: false; error?: string; cancelled?: boolean };

/**
 * 用隐藏的 file input 选择并读取脚本，Android WebView 会唤起系统文件选择器
 *
 * WebView 读不了 content:// 路径，只能借 input 自带的 File 拿文本；
 * 选择器必须在用户手势的同步调用栈里打开，注册表初始化放进 change 回调，
 * 部分 WebView 关闭选择器时不派发 cancel，用焦点回到页面的宽限兜底，避免 Promise 悬挂
 * @param beforePick - 选择后要等待的初始化任务
 * @returns 脚本文本或取消/读取错误
 */
const pickScriptFile = (beforePick: () => Promise<void>): Promise<PickedScript> =>
  new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".js,text/javascript,application/javascript";
    input.style.display = "none";
    document.body.appendChild(input);

    let settled = false;
    let cancelTimer: number | null = null;

    const finish = (result: PickedScript): void => {
      if (settled) return;
      settled = true;
      if (cancelTimer !== null) window.clearTimeout(cancelTimer);
      window.removeEventListener("focus", onWindowFocus);
      input.remove();
      resolve(result);
    };

    /** 选择器关闭后焦点回到页面，仍没等到 change 就按取消处理 */
    const onWindowFocus = (): void => {
      cancelTimer = window.setTimeout(() => {
        if (!settled && !input.files?.length) finish({ ok: false, cancelled: true });
      }, PICK_CANCEL_DELAY);
    };

    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (!file) {
        finish({ ok: false, cancelled: true });
        return;
      }
      if (file.size === 0) {
        finish({ ok: false, error: "脚本文件为空" });
        return;
      }
      // 注册表未初始化就落盘会覆盖掉已有清单，安装前先等初始化完成
      void beforePick()
        .then(() => readScriptText(file))
        .then((text) => finish({ ok: true, text }))
        .catch((error: unknown) => finish({ ok: false, error: messageOf(error) }));
    });
    input.addEventListener("cancel", () => finish({ ok: false, cancelled: true }));
    window.addEventListener("focus", onWindowFocus);

    input.click();
  });

/**
 * 选择本地脚本并直接安装
 * @param beforeInstall - 安装前要等待的初始化任务
 * @returns 安装结果
 */
const pickAndInstall = async (
  beforeInstall: () => Promise<void>,
): Promise<PluginInstallResult & { cancelled?: boolean }> => {
  const picked = await pickScriptFile(beforeInstall);
  if (!picked.ok) return picked;
  return installFromSource(picked.text);
};

/**
 * 选择本地脚本并只解析清单，等待界面确认
 * @param beforePick - 解析前要等待的初始化任务
 * @returns 清单摘要
 */
const pickForPreview = async (beforePick: () => Promise<void>): Promise<PluginPreviewResult> => {
  const picked = await pickScriptFile(beforePick);
  if (!picked.ok) return picked;
  return previewPluginSource(picked.text);
};

/**
 * 按路径安装脚本
 *
 * WebView 打不开 content:// 与 SAF 文档地址，这类路径只能由 pickAndInstall 拿到文本
 * @param filePath - 原生侧可读的文件路径
 * @returns 安装结果
 */
const installByPath = async (filePath: string): Promise<PluginInstallResult> => {
  if (filePath.startsWith("content://")) {
    return { ok: false, error: "WebView 无法读取 content:// 路径，请使用本地导入选择脚本" };
  }
  try {
    const { text } = await storePlugin.readText({ path: filePath });
    if (!text.trim()) return { ok: false, error: "脚本文件为空" };
    return await installFromSource(text);
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 按路径读取脚本并解析安装预览
 * @param filePath - 原生侧可读的文件路径
 * @returns 清单摘要
 */
const previewByPath = async (filePath: string): Promise<PluginPreviewResult> => {
  if (filePath.startsWith("content://")) {
    return { ok: false, error: "WebView 无法读取 content:// 路径，请使用本地导入选择脚本" };
  }
  try {
    const { text } = await storePlugin.readText({ path: filePath });
    if (!text.trim()) return { ok: false, error: "脚本文件为空" };
    return await previewPluginSource(text);
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
};

/**
 * 创建 Android 插件 api
 * @param deps - 依赖
 * @returns PluginsApi 实现
 */
export const createPluginsApi = (deps: PluginApiDeps): PluginsApi => {
  let ready: Promise<void> | null = null;

  /**
   * 确保注册表已初始化，重复调用共享同一个初始化任务
   * @returns 初始化完成
   */
  const ensureReady = (): Promise<void> => {
    if (!ready) ready = initPluginRegistry({ library: deps.library });
    return ready;
  };

  return {
    setPermission: async (pluginId, grant, enabled) => {
      await ensureReady();
      await setPluginPermission(pluginId, grant, enabled);
    },

    list: async (waitForPluginId) => {
      try {
        await ensureReady();
        if (waitForPluginId) await waitForPlugin(waitForPluginId);
        return listPlugins();
      } catch (error) {
        console.warn("[plugins] 列表读取失败", error);
        return [];
      }
    },

    install: async (filePath) => {
      await ensureReady();
      return installByPath(filePath);
    },

    // 不放 await 在前面：文件选择器需要仍在用户点击的手势栈上打开
    pickAndInstall: () => pickAndInstall(ensureReady),

    installFromUrl: async (url) => {
      await ensureReady();
      return installPluginFromUrl(url);
    },

    installFromMarket: async (id, version, sources) => {
      await ensureReady();
      return installPluginFromMarket(id, version, sources);
    },

    previewFromUrl: async (url) => {
      await ensureReady();
      return previewPluginFromUrl(url);
    },

    // 同 pickAndInstall：文件选择器必须在用户手势栈上同步打开
    previewFromFile: () => pickForPreview(ensureReady),

    previewFromPath: async (filePath) => {
      await ensureReady();
      return previewByPath(filePath);
    },

    previewFromMarket: async (id, version, sources) => {
      await ensureReady();
      return previewPluginFromMarket(id, version, sources);
    },

    confirmPreview: async (token) => {
      await ensureReady();
      return confirmPluginPreview(token);
    },

    discardPreview: (token) => {
      discardPluginPreview(token);
      return Promise.resolve();
    },

    uninstall: async (pluginId) => {
      await ensureReady();
      return uninstallPlugin(pluginId);
    },

    setEnabled: async (pluginId, enabled) => {
      await ensureReady();
      await setPluginEnabled(pluginId, enabled);
    },

    setSetting: async (pluginId, key, value) => {
      await ensureReady();
      await setPluginSetting(pluginId, key, value);
    },

    checkUpdate: async (pluginId) => {
      await ensureReady();
      return checkPluginUpdate(pluginId);
    },

    applyUpdate: async (pluginId) => {
      await ensureReady();
      return applyPluginUpdate(pluginId);
    },

    search: async (args) => {
      await ensureReady();
      return searchByPlugin(args);
    },

    resolveUrl: async (args) => {
      await ensureReady();
      return resolvePluginUrl(args);
    },

    invokeMenu: async (args) => {
      await ensureReady();
      return invokePluginMenu(args);
    },

    matchLyric: async (args) => {
      await ensureReady();
      return matchLyricByPlugin(args);
    },

    matchCover: async (args) => {
      await ensureReady();
      return matchCoverByPlugin(args);
    },

    market: async (sources) => {
      await ensureReady();
      return listMarketPlugins(sources);
    },

    onStatus: (listener) => onPluginStatus(listener),
  };
};
