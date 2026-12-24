/**
 * 系统「打开方式」脚本导入
 *
 * 文件管理器或浏览器把 .js 交给本应用后，脚本文本由原生读出，这里取走并按本地导入的同一套
 * 流程处理：注册表解析清单、推导授权、同 id 覆盖安装，权限不因来源不同而放宽
 */

import { toast } from "@/composables/useToast";
import i18n from "@/i18n";
import {
  consumePendingPluginScript as takePendingScript,
  onScriptImportRequested,
} from "../plugins/system";
import { requestInstallConfirmation } from "./install-preview";
import { listPlugins, previewPluginSource } from "./registry";

/** 串行消费队列，冷启动、原生事件、回到前台可能先后触发 */
let queue: Promise<void> = Promise.resolve();

/**
 * 取走待导入脚本并安装
 *
 * 注册表要先初始化才能落盘，这里先走一次列表调用：否则安装会抢在初始化之前写 registry.json，
 * 之后初始化按文件重建实例会把同一个插件启动两次
 * @returns 消费结束
 */
const consumePending = async (): Promise<void> => {
  const pending = await takePendingScript();
  if (!pending) return;
  if (pending.status === "error") {
    toast.error(pending.error);
    return;
  }
  await window.api.plugins.list();
  const preview = await previewPluginSource(pending.text);
  if (!preview.ok || !preview.preview) {
    toast.error(preview.error ?? i18n.global.t("settings.plugins.importFailed"));
    return;
  }
  const result = await requestInstallConfirmation(preview.preview);
  if (!result.ok && !result.cancelled) {
    toast.error(result.error ?? i18n.global.t("settings.plugins.importFailed"));
    return;
  }
  if (result.cancelled) return;
  if (result.warning) {
    toast.warning(i18n.global.t("settings.plugins.installWarning", { reason: result.warning }));
    return;
  }
  // 提示用插件清单里的名字，脚本自己声明之前只有来源文件名可用
  const installed = listPlugins().find((info) => info.manifest.id === result.id);
  const name = installed?.manifest.name ?? pending.name;
  toast.success(i18n.global.t("settings.plugins.openWithSuccess", { name }));
};

/**
 * 取走系统「打开方式」带进来的脚本并安装
 *
 * 多次触发串行执行，没有待导入脚本的那一次直接返回，同一个脚本不会被装两遍
 * @returns 本次消费结束
 */
export const consumePendingPluginScript = (): Promise<void> => {
  queue = queue.then(consumePending).catch((error: unknown) => {
    console.warn("[plugins] 系统脚本导入失败", error);
  });
  return queue;
};

/**
 * 接上系统「打开方式」的脚本导入
 *
 * 冷启动时渲染层还没就绪，脚本留在原生侧等这一轮来取；App 已在前台时新 intent 只换掉待导入
 * 脚本，靠原生事件与回到前台的可见性变化补一次消费，不用轮询定时器
 */
export const installScriptImport = (): void => {
  onScriptImportRequested(() => void consumePendingPluginScript());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void consumePendingPluginScript();
  });
  void consumePendingPluginScript();
};
