import { Capacitor } from "@capacitor/core";
import type { PluginListenerHandle } from "@capacitor/core";
import type { LocaleId } from "@shared/types/settings";
import type { IpcResponse, Track } from "@shared/types/player";
import { subscribeNativeEvent } from "../native";
import { httpPlugin } from "../plugins/http";
import { storePlugin } from "../plugins/store";
import { openExternalNative, pickImageNative, type PickedImage } from "../plugins/system";
import type { SystemApi } from "../types";
import { saveBlob } from "./file-transfer";
import { removePath } from "./json-file";
import { callStoreExtension } from "./native-extensions";
import { getAppPaths, joinUnder } from "./paths";

/** 空操作，用于需要保持 Promise 形状的桌面专属方法 */
const noop = (): void => {};

/** 无法读取系统字体时的回退集合，保证设置页字体下拉可用 */
const FALLBACK_FONTS = [
  "sans-serif",
  "serif",
  "monospace",
  "Noto Sans CJK SC",
  "Source Han Sans SC",
  "Roboto",
];

/**
 * 由 UA 推断进程架构
 * @returns 架构标识，与桌面 `osInfo.arch` 取值风格一致
 */
const detectArch = (): string => {
  const ua = navigator.userAgent;
  if (/aarch64|arm64/i.test(ua)) return "arm64";
  if (/x86_64|win64|x64|wow64/i.test(ua)) return "x64";
  if (/\barm\b/i.test(ua)) return "arm";
  return "arm64";
};

/**
 * 由 UA 推断 Android 版本号
 * @returns 版本字符串，无法识别时为空串
 */
const detectRelease = (): string => /Android\s+([\d.]+)/i.exec(navigator.userAgent)?.[1] ?? "";

/**
 * 同步语言到 WebView 文档与 vue-i18n
 *
 * 渲染层已由 `src/main.ts` 监听设置变化，这里只补齐文档语言与运行时实例
 * @param locale - 目标语言，内置语言或插件注册的语言
 */
const setLocale = (locale: LocaleId): void => {
  document.documentElement.lang = locale;
  void import("@/i18n/apply")
    .then(({ setI18nLocale }) => {
      setI18nLocale(locale);
    })
    .catch((error: unknown) => {
      console.warn("[android] 同步 i18n 语言失败", error);
    });
};

/**
 * 订阅插件的 Intent 事件，插件未提供 addListener 时返回空退订
 * @param eventName - 事件名
 * @param handler - 事件处理
 * @returns 退订函数
 */
const subscribeIntent = <T>(eventName: string, handler: (payload: T) => void): (() => void) => {
  const source = storePlugin as unknown as {
    addListener: (
      name: string,
      listener: (payload: never) => void,
    ) => Promise<PluginListenerHandle>;
  };
  if (typeof source.addListener !== "function") return noop;
  return subscribeNativeEvent<T>(source, eventName, handler);
};

/**
 * 读取系统字体
 * @returns 字体族列表
 */
const listFonts = async (): Promise<string[]> => {
  const result = await callStoreExtension<{ fonts: string[] }>("listFonts");
  const fonts = result.value?.fonts ?? [];
  return fonts.length > 0 ? fonts : [...FALLBACK_FONTS];
};

/**
 * 打开系统应用设置页
 * @param category - 目标设置分类，仅用于告警
 * @param highlight - 目标设置项，仅用于告警
 */
const openSettings = async (category?: string, highlight?: string): Promise<void> => {
  const result = await callStoreExtension<{ ok: boolean }>("openAppSettings");
  if (result.value?.ok) return;
  const target = `${category ?? "应用"}${highlight ? `.${highlight}` : ""}`;
  console.warn(`[android] 打开系统设置失败：原生扩展缺失或系统页面不可用（${target}）`);
};

/**
 * 查询通知权限
 *
 * 原生扩展缺失时按已授权处理，避免引导页把 Web 端或旧安装包判成缺权限而卡住
 * @returns 通知权限是否可用
 */
const checkNotificationPermission = async (): Promise<boolean> => {
  const result = await callStoreExtension<{ granted: boolean }>("checkNotificationPermission");
  return result.value?.granted ?? true;
};

/**
 * 申请通知权限
 *
 * 系统弹框关闭后才返回，用户拒过一次后系统不再弹框，此时直接得到 false
 * @returns 申请后的通知权限状态
 */
const requestNotificationPermission = async (): Promise<boolean> => {
  const result = await callStoreExtension<{ granted: boolean }>("requestNotificationPermission");
  return result.value?.granted ?? true;
};

/**
 * 重启应用
 *
 * 插件能重建 Activity 时走原生重启，否则退化为重新加载 WebView
 */
const relaunch = async (): Promise<void> => {
  const result = await callStoreExtension("relaunch");
  if (result.ok) return;
  location.reload();
};

/**
 * 保存二进制到用户可见位置
 * @param data - 文件内容
 * @param fileName - 文件名
 * @param _title - 保存对话框标题，WebView 下载器无此概念
 * @returns 保存结果
 */
const saveFile = async (
  data: ArrayBuffer,
  fileName: string,
  _title: string,
): Promise<{ success: boolean; path?: string; canceled?: boolean; error?: string }> => {
  try {
    saveBlob(new Blob([data]), fileName);
    return { success: true, path: fileName };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
};

/**
 * 拉取远程二进制
 *
 * 渲染层不能直连第三方（CORS 与安全策略），先由原生 HTTP 插件落盘，
 * 再用 `convertFileSrc` 以同源地址读回字节，读完立即删除临时文件
 * @param url - 目标地址
 * @returns 字节内容
 */
const fetchRemoteBytes = async (url: string): Promise<IpcResponse<Buffer | null>> => {
  if (!/^https?:\/\//i.test(url)) return { success: false, error: "仅支持 http(s) 地址" };
  let savedPath: string | null = null;
  try {
    const response = await httpPlugin.request({
      url,
      saveTo: { filename: `remote-${Date.now().toString(36)}` },
    });
    savedPath = response.savedPath;
    if (!savedPath) return { success: false, error: "远程响应未落盘" };
    const localUrl = Capacitor.convertFileSrc(savedPath);
    const bytes = await (await fetch(localUrl)).arrayBuffer();
    return { success: true, data: bytes as unknown as Buffer };
  } catch (error) {
    console.warn("[android] 获取远程字节失败", error);
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (savedPath) await removePath(savedPath);
  }
};

/** Android 追加在系统分组上的能力，桌面类型里没有，调用方需运行时探测 */
export interface AndroidSystemApi extends SystemApi {
  /**
   * 交给系统浏览器打开外链
   * @param url - http(s) 地址
   */
  openExternal: (url: string) => Promise<void>;
  /**
   * 拉起系统相册选择图片
   * @returns 选中图片的字节与 MIME，取消时为 null
   */
  pickImage: () => Promise<PickedImage | null>;
}

/**
 * 创建系统分组实现
 *
 * 桌面专属能力保留空实现但维持 Promise 形状；Android 真实可用的能力
 * 走应用目录、WebView 下载器与原生插件扩展
 * @param osInfo - 可被插件异步修正的系统信息对象
 * @returns 系统 API
 */
const buildSystemApi = (osInfo: SystemApi["osInfo"]): AndroidSystemApi => ({
  installType: "portable",
  platform: "android",
  osInfo,
  toggleDevTools: async () => {},
  showInExplorer: async (_filePath) => {},
  copyTrackFile: async (_track: Track) => false,
  openLogsDir: async () => joinUnder((await getAppPaths()).data, "logs"),
  setLocale,
  focusMainWindow: async () => {},
  openSettings,
  onOpenSettings: () => noop,
  checkNotificationPermission,
  requestNotificationPermission,
  listFonts,
  fetchRemoteBytes,
  saveFile,
  relaunch,
  testNetworkProxy: async () => true,
  onProtocolUrl: (callback) =>
    subscribeIntent<{ url: string }>("protocolUrl", (payload) => callback(payload.url)),
  consumePendingProtocolUrl: async () => {
    const result = await callStoreExtension<{ url: string | null }>("consumePendingProtocolUrl");
    return result.value?.url ?? null;
  },
  onOpenFiles: (callback) =>
    subscribeIntent<{ files: string[] }>("openFiles", (payload) => callback(payload.files)),
  consumePendingAudioFiles: async () => {
    const result = await callStoreExtension<{ paths: string[] }>("consumePendingAudioFiles");
    return result.value?.paths ?? [];
  },
  getPathForFile: () => "",
  openExternal: openExternalNative,
  pickImage: pickImageNative,
});

/**
 * 创建系统分组实现
 * @returns 系统 API
 */
export const createSystemApi = (): SystemApi => {
  const osInfo = { type: "Android", arch: detectArch(), release: detectRelease() };
  // 插件能给出更准确的架构与版本时覆盖 UA 推断值
  void callStoreExtension<{ arch: string; release: string }>("getSystemInfo").then((result) => {
    const info = result.value;
    if (!info) return;
    osInfo.arch = info.arch || osInfo.arch;
    osInfo.release = info.release || osInfo.release;
  });
  return buildSystemApi(osInfo);
};
