/**
 * 插件沙箱管理（渲染层主线程侧）
 *
 * 负责创建 Web Worker、按插件路由消息、实现加载与调用超时、心跳探活与崩溃恢复，
 * 对应桌面端 `electron/main/plugins/host.ts` 里的 pluginHost
 */

import type {
  HostCallMethod,
  PlaybackEventKind,
  PluginAction,
  PluginErrorPayload,
  PluginRegistration,
  PluginUpdateInfo,
  SandboxIn,
  SandboxOut,
  SourceCapability,
} from "@shared/types/plugin";
import {
  ACTION_TIMEOUTS,
  HEARTBEAT_INTERVAL,
  HEARTBEAT_MAX_MISSES,
  PLUGIN_LOAD_TIMEOUT,
  PluginErrorCodes,
} from "@shared/defaults/plugin-api";
import { pluginError } from "./errors";

/** 单次动作调用的兜底超时 */
const ACTION_DEFAULT_TIMEOUT = 20_000;

/** 宿主回调集合 */
export interface PluginHostCallbacks {
  /** 脚本执行完成且已上报音源 */
  onReady: (pluginId: string, sources: Record<string, SourceCapability>) => void;
  /** 音源增量上报 */
  onSourcesUpdate: (pluginId: string, sources: Record<string, SourceCapability>) => void;
  /** 控件 / 设置 / 菜单注册上报 */
  onRegistered: (pluginId: string, registration: PluginRegistration) => void;
  /** 动作调用结果 */
  onResult: (
    pluginId: string,
    requestId: string,
    ok: boolean,
    data?: unknown,
    error?: PluginErrorPayload,
  ) => void;
  /** 脚本反向调用宿主能力 */
  onHostCall: (pluginId: string, callId: string, method: HostCallMethod, args: unknown[]) => void;
  /** 脚本日志 */
  onLog: (
    pluginId: string | undefined,
    level: "debug" | "info" | "warn" | "error",
    args: unknown[],
  ) => void;
  /** 脚本检测到新版本 */
  onUpdateAvailable: (pluginId: string, info: PluginUpdateInfo) => void;
  /** 脚本致命错误 */
  onFatal: (pluginId: string, error: PluginErrorPayload) => void;
  /** 沙箱整体失联，需要上层重启所有插件 */
  onHostLost: () => void;
}

/** 加载插件所需的元信息 */
export interface PluginLoadSpec {
  /** 插件 id */
  pluginId: string;
  /** 脚本声明的 apiLevel */
  apiLevel: number;
  /** 当前界面语言 */
  locale: string;
  /** 应用版本 */
  appVersion: string;
  /** 已持久化的设置项 */
  userSettings: Record<string, unknown>;
  /** 脚本源码 */
  source: string;
  /** 头部元信息，供脚本展示 */
  scriptInfo: {
    name: string;
    description: string;
    version: string;
    author: string;
    homepage: string;
  };
}

/** 等待脚本就绪的任务 */
interface ReadyTask {
  resolve: (sources: Record<string, SourceCapability>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 等待动作结果的任务 */
interface CallTask {
  pluginId: string;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const callbacks: Partial<PluginHostCallbacks> = {};

/** 已就绪的插件 */
const readyPlugins = new Set<string>();

/** 正在等待 ready 的插件 */
const readyTasks = new Map<string, ReadyTask>();

/** 正在等待结果的调用 */
const callTasks = new Map<string, CallTask>();

let worker: Worker | null = null;

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

let heartbeatMisses = 0;

/**
 * 创建沙箱 worker
 * @returns worker 实例
 */
const createWorker = (): Worker => {
  const instance = new Worker(new URL("./sandbox.worker.ts", import.meta.url), {
    type: "module",
  });
  instance.addEventListener("message", (event: MessageEvent<SandboxOut>) => {
    heartbeatMisses = 0;
    dispatch(event.data);
  });
  instance.addEventListener("error", (event) => {
    callbacks.onLog?.(undefined, "error", ["[host] 沙箱 worker 异常退出:", event.message]);
    handleHostLost();
  });
  return instance;
};

/**
 * 确保 worker 与心跳已就绪
 * @returns worker 实例
 */
const ensureWorker = (): Worker => {
  if (!worker) {
    worker = createWorker();
    heartbeatMisses = 0;
    heartbeatTimer = setInterval(() => {
      if (!worker) return;
      heartbeatMisses += 1;
      if (heartbeatMisses > HEARTBEAT_MAX_MISSES) {
        callbacks.onLog?.(undefined, "error", ["[host] 沙箱心跳超时，重启 worker"]);
        handleHostLost();
        return;
      }
      worker.postMessage({ kind: "ping" } satisfies SandboxIn);
    }, HEARTBEAT_INTERVAL);
  }
  return worker;
};

/**
 * 向沙箱下发指令
 * @param message - 沙箱指令
 */
const send = (message: SandboxIn): void => {
  ensureWorker().postMessage(message);
};

/**
 * 沙箱失联后清理状态并通知上层
 */
const handleHostLost = (): void => {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  worker?.terminate();
  worker = null;
  heartbeatMisses = 0;
  readyPlugins.clear();

  const crashed = pluginError(PluginErrorCodes.WORKER_CRASHED, "plugin host crashed");
  for (const task of readyTasks.values()) {
    clearTimeout(task.timer);
    task.reject(crashed);
  }
  readyTasks.clear();
  for (const task of callTasks.values()) {
    clearTimeout(task.timer);
    task.reject(pluginError(PluginErrorCodes.WORKER_CRASHED, "plugin host crashed"));
  }
  callTasks.clear();
  callbacks.onHostLost?.();
};

/**
 * 处理沙箱上行消息
 * @param message - 沙箱消息
 */
const dispatch = (message: SandboxOut): void => {
  switch (message.kind) {
    case "hostReady":
      break;
    case "pong":
      break;
    case "ready": {
      readyPlugins.add(message.pluginId);
      const task = readyTasks.get(message.pluginId);
      if (task) {
        clearTimeout(task.timer);
        readyTasks.delete(message.pluginId);
        task.resolve(message.sources);
      }
      callbacks.onReady?.(message.pluginId, message.sources);
      break;
    }
    case "sourcesUpdate":
      callbacks.onSourcesUpdate?.(message.pluginId, message.sources);
      break;
    case "registered":
      callbacks.onRegistered?.(message.pluginId, {
        events: message.events,
        controls: message.controls,
        settings: message.settings,
        menus: message.menus,
        locales: message.locales,
      });
      break;
    case "result": {
      const task = callTasks.get(message.requestId);
      if (task) {
        clearTimeout(task.timer);
        callTasks.delete(message.requestId);
        if (message.ok) {
          task.resolve(message.data);
        } else {
          const error = pluginError(
            message.error?.code ?? PluginErrorCodes.HANDLER_ERROR,
            message.error?.message ?? "plugin handler failed",
          );
          task.reject(error);
        }
      }
      callbacks.onResult?.(
        message.pluginId,
        message.requestId,
        message.ok,
        message.data,
        message.error,
      );
      break;
    }
    case "hostCall":
      callbacks.onHostCall?.(message.pluginId, message.callId, message.method, message.args);
      break;
    case "log":
      callbacks.onLog?.(message.pluginId, message.level, message.args);
      break;
    case "updateAvailable":
      callbacks.onUpdateAvailable?.(message.pluginId, message.info);
      break;
    case "fatal": {
      readyPlugins.delete(message.pluginId);
      const task = readyTasks.get(message.pluginId);
      if (task) {
        clearTimeout(task.timer);
        readyTasks.delete(message.pluginId);
        task.reject(pluginError(message.error.code, message.error.message));
      }
      callbacks.onFatal?.(message.pluginId, message.error);
      break;
    }
  }
};

/**
 * 注册宿主回调
 * @param handlers - 回调集合，可只覆盖部分
 */
export const setPluginHostCallbacks = (handlers: Partial<PluginHostCallbacks>): void => {
  Object.assign(callbacks, handlers);
};

/**
 * 判断插件是否已就绪
 * @param pluginId - 插件 id
 * @returns 已就绪时为 true
 */
export const isPluginReady = (pluginId: string): boolean => readyPlugins.has(pluginId);

/**
 * 加载并执行插件脚本
 * @param spec - 加载元信息与源码
 * @returns 脚本注册的音源能力
 */
export const loadPlugin = (spec: PluginLoadSpec): Promise<Record<string, SourceCapability>> => {
  const existing = readyTasks.get(spec.pluginId);
  if (existing) {
    clearTimeout(existing.timer);
    readyTasks.delete(spec.pluginId);
  }
  return new Promise<Record<string, SourceCapability>>((resolve, reject) => {
    const timer = setTimeout(() => {
      readyTasks.delete(spec.pluginId);
      reject(pluginError(PluginErrorCodes.LOAD_TIMEOUT, `plugin ${spec.pluginId} load timeout`));
    }, PLUGIN_LOAD_TIMEOUT);
    readyTasks.set(spec.pluginId, { resolve, reject, timer });
    send({ kind: "loadPlugin", ...spec });
  });
};

/**
 * 调用插件的动作处理器
 * @param pluginId - 插件 id
 * @param requestId - 调用标识
 * @param action - 动作名
 * @param params - 动作参数
 * @returns 处理器返回值
 */
export const callPluginAction = (
  pluginId: string,
  requestId: string,
  action: PluginAction,
  params: unknown,
): Promise<unknown> => {
  const timeout = ACTION_TIMEOUTS[action as keyof typeof ACTION_TIMEOUTS] ?? ACTION_DEFAULT_TIMEOUT;
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      callTasks.delete(requestId);
      send({ kind: "cancel", pluginId, requestId });
      reject(pluginError(PluginErrorCodes.REQUEST_TIMEOUT, `plugin ${pluginId} request timeout`));
    }, timeout);
    callTasks.set(requestId, { pluginId, resolve, reject, timer });
    send({ kind: "call", pluginId, requestId, action, params });
  });
};

/**
 * 取消一次进行中的调用
 * @param pluginId - 插件 id
 * @param requestId - 调用标识
 */
export const cancelPluginAction = (pluginId: string, requestId: string): void => {
  const task = callTasks.get(requestId);
  if (task) {
    clearTimeout(task.timer);
    callTasks.delete(requestId);
    task.reject(pluginError(PluginErrorCodes.CANCELLED, "cancelled"));
  }
  send({ kind: "cancel", pluginId, requestId });
};

/**
 * 向插件下发播放事件
 * @param pluginId - 插件 id
 * @param event - 事件类型
 * @param data - 事件负载
 */
export const sendPluginEvent = (
  pluginId: string,
  event: PlaybackEventKind,
  data: unknown,
): void => {
  if (!worker || !readyPlugins.has(pluginId)) return;
  send({ kind: "event", pluginId, event, data });
};

/**
 * 下发设置变更
 * @param pluginId - 插件 id
 * @param settings - 变更的设置项
 */
export const sendSettingsUpdate = (pluginId: string, settings: Record<string, unknown>): void => {
  if (!worker) return;
  send({ kind: "settingsUpdate", pluginId, settings });
};

/**
 * 回传脚本宿主调用的结果
 * @param pluginId - 插件 id
 * @param callId - 调用标识
 * @param ok - 是否成功
 * @param data - 成功时的返回值
 * @param error - 失败时的错误负载
 */
export const sendHostResult = (
  pluginId: string,
  callId: string,
  ok: boolean,
  data?: unknown,
  error?: PluginErrorPayload,
): void => {
  if (!worker) return;
  send({ kind: "hostResult", pluginId, callId, ok, data, error });
};

/**
 * 卸载插件上下文
 * @param pluginId - 插件 id
 */
export const unloadPlugin = (pluginId: string): void => {
  readyPlugins.delete(pluginId);
  const task = readyTasks.get(pluginId);
  if (task) {
    clearTimeout(task.timer);
    readyTasks.delete(pluginId);
    task.reject(pluginError(PluginErrorCodes.NOT_READY, "plugin unloaded"));
  }
  if (!worker) return;
  send({ kind: "unloadPlugin", pluginId });
};

/**
 * 释放 worker 与全部定时器
 */
export const disposePluginHost = (): void => {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  worker?.terminate();
  worker = null;
  readyPlugins.clear();
  for (const task of readyTasks.values()) clearTimeout(task.timer);
  readyTasks.clear();
  for (const task of callTasks.values()) clearTimeout(task.timer);
  callTasks.clear();
};
