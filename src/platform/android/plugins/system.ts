import { registerNativePlugin, subscribeNativeEvent } from "../native";

/** 原生相册选图结果 */
export interface PickedImage {
  /** 图片字节的 Base64 编码 */
  base64: string;
  /** 图片 MIME，由原生 contentResolver 读出 */
  mimeType: string;
}

/** 系统「打开方式」送进来的脚本 */
export type PendingPluginScript =
  | {
      /** 原生已读出脚本文本 */
      status: "ready";
      /** 来源文件名，插件清单没给名字时用来提示 */
      name: string;
      /** 脚本文本，仍要经注册表解析清单与推导授权 */
      text: string;
    }
  | {
      /** 原生读取失败 */
      status: "error";
      /** 来源文件名 */
      name: string;
      /** 失败原因，直接给用户看 */
      error: string;
    };

/** 原生系统插件接口 */
interface SplayerSystemPlugin {
  /**
   * 交给系统浏览器打开 http(s) 外链
   * @param options - url 为目标地址
   */
  openExternal: (options: { url: string }) => Promise<void>;
  /**
   * 拉起系统相册选择一张图片
   * @returns 图片字节与 MIME，用户取消时为 undefined
   */
  pickImage: () => Promise<PickedImage | undefined>;
  /**
   * 取走系统「打开方式」送进来的脚本，取走即清空
   * @returns 待导入脚本，没有待导入脚本时为 undefined
   */
  consumePendingPlugin: () => Promise<PendingPluginScript | undefined>;
}

/** 原生系统插件代理 */
const systemPlugin = registerNativePlugin<SplayerSystemPlugin>("SplayerSystem");

/**
 * 交给系统浏览器打开外链
 *
 * 跳转由 Activity 发起并带 NEW_TASK，WebView 不参与导航，App 界面不会被外链替换
 * @param url - 已校验的 http(s) 地址
 * @returns 原生侧拉起外部应用后兑现，无可用应用时 reject
 */
export const openExternalNative = (url: string): Promise<void> =>
  systemPlugin.openExternal({ url });

/**
 * 拉起系统相册选择图片
 *
 * Android 13 及以上是系统照片选择器，12 及以下进相册，都不需要存储权限
 * @returns 选中图片的字节与 MIME，取消时为 null
 */
export const pickImageNative = async (): Promise<PickedImage | null> =>
  (await systemPlugin.pickImage()) ?? null;

/**
 * 取走系统「打开方式」送进来的脚本
 *
 * 原生侧取走即清空，同一次打开只取得到一次
 * @returns 待导入脚本，没有时为 null
 */
export const consumePendingPluginScript = async (): Promise<PendingPluginScript | null> =>
  (await systemPlugin.consumePendingPlugin()) ?? null;

/**
 * 订阅脚本送达事件
 *
 * App 已在前台时新 intent 不会再走冷启动，靠这个事件立刻去取脚本
 * @param handler - 收到事件后的回调
 * @returns 退订函数
 */
export const onScriptImportRequested = (handler: () => void): (() => void) =>
  subscribeNativeEvent<undefined>(
    systemPlugin as unknown as { addListener: never },
    "scriptImport",
    handler,
  );
