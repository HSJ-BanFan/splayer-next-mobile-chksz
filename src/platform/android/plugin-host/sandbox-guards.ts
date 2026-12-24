import { PluginErrorCodes } from "@shared/defaults/plugin-api";
import { pluginError } from "./errors";

/** 插件脚本不得自行调用的全局入口 */
const BLOCKED_GLOBALS = [
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "WebSocketStream",
  "WebTransport",
  "EventSource",
  "importScripts",
  "postMessage",
  "Worker",
  "SharedWorker",
  "BroadcastChannel",
  "indexedDB",
  "caches",
] as const;

/**
 * 构造拒绝访问指定全局入口的函数
 * @param name - 被禁止的入口名
 * @returns 调用时抛出权限错误的函数
 */
export const blockedGlobal = (name: string): (() => never) => {
  return () => {
    throw pluginError(
      PluginErrorCodes.PERMISSION_DENIED,
      `${name} is not available in the sandbox`,
    );
  };
};

/**
 * 封住 Worker 的原生联网、消息与共享存储入口，脚本只能经 splayer 访问宿主
 * @param target - 已捕获宿主消息通道后的 Worker 全局对象
 */
export const installSandboxGuards = (target: Record<string, unknown>): void => {
  for (const name of BLOCKED_GLOBALS) {
    Object.defineProperty(target, name, {
      value: blockedGlobal(name),
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
};
