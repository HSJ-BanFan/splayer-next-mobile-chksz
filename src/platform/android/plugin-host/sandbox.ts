/**
 * 插件沙箱管理（渲染层主线程侧）
 *
 * 每个插件独占一个 Web Worker 与心跳，按插件处理加载、调用、卸载和崩溃恢复，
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
  /** 脚本反向调用宿主能力，sessionId 用于回传时丢弃旧会话结果 */
  onHostCall: (
    pluginId: string,
    callId: string,
    method: HostCallMethod,
    args: unknown[],
    sessionId: number,
  ) => void;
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
  /** 单个插件的沙箱失联，需要上层仅重启该插件 */
  onHostLost: (pluginId: string) => void;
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
  sessionId: number;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 单个插件独占的 Worker 会话 */
interface PluginWorkerSession {
  pluginId: string;
  sessionId: number;
  worker: Worker;
  ready: boolean;
  heartbeatMisses: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  readyTask?: ReadyTask;
}

const callbacks: Partial<PluginHostCallbacks> = {};

/** 每个插件当前有效的 Worker 会话 */
const sessions = new Map<string, PluginWorkerSession>();

/** 正在等待结果的调用 */
const callTasks = new Map<string, CallTask>();

/** 每次加载递增，旧会话的上行消息一律丢弃 */
let nextSessionId = 1;

/**
 * 拒绝指定插件的就绪任务与未完成调用
 * @param session - 要清理的会话
 * @param error - 拒绝原因
 */
const rejectPending = (session: PluginWorkerSession, error: Error): void => {
  if (session.readyTask) {
    clearTimeout(session.readyTask.timer);
    const task = session.readyTask;
    session.readyTask = undefined;
    task.reject(error);
  }
  for (const [requestId, task] of callTasks) {
    if (task.pluginId !== session.pluginId || task.sessionId !== session.sessionId) continue;
    clearTimeout(task.timer);
    callTasks.delete(requestId);
    task.reject(error);
  }
};

/**
 * 释放一个插件会话并终止其 Worker
 * @param pluginId - 插件 id
 * @param code - 拒绝未完成任务使用的错误码
 * @param message - 拒绝未完成任务使用的错误描述
 * @param notifyLost - 是否通知上层沙箱失联
 */
const releaseSession = (
  pluginId: string,
  code: string,
  message: string,
  notifyLost: boolean,
): void => {
  const session = sessions.get(pluginId);
  if (!session) return;
  sessions.delete(pluginId);
  if (session.heartbeatTimer !== null) clearInterval(session.heartbeatTimer);
  session.worker.terminate();
  rejectPending(session, pluginError(code, message));
  if (notifyLost) callbacks.onHostLost?.(pluginId);
};

/**
 * 处理单个插件的 Worker 崩溃或心跳失联
 * @param session - 发生异常的会话
 * @param reason - 日志中的失联原因
 */
const handleSessionLost = (session: PluginWorkerSession, reason: string): void => {
  if (sessions.get(session.pluginId) !== session) return;
  callbacks.onLog?.(session.pluginId, "error", [
    `[host] 插件 ${session.pluginId} 的沙箱${reason}，仅重启该插件`,
  ]);
  releaseSession(
    session.pluginId,
    PluginErrorCodes.WORKER_CRASHED,
    `plugin ${session.pluginId} worker crashed`,
    true,
  );
};

/**
 * 创建绑定单个插件的 Worker 并启动其独立心跳
 * @param spec - 加载元信息
 * @returns 已发起加载的 Worker 会话
 */
const createSession = (spec: PluginLoadSpec): PluginWorkerSession => {
  const instance = new Worker(new URL("./sandbox.worker.ts", import.meta.url), {
    type: "module",
    name: encodeURIComponent(spec.pluginId),
  });
  const session: PluginWorkerSession = {
    pluginId: spec.pluginId,
    sessionId: nextSessionId++,
    worker: instance,
    ready: false,
    heartbeatMisses: 0,
    heartbeatTimer: null,
  };
  sessions.set(spec.pluginId, session);

  instance.addEventListener("message", (event: MessageEvent<SandboxOut>) => {
    if (sessions.get(spec.pluginId)?.sessionId !== session.sessionId) return;
    session.heartbeatMisses = 0;
    try {
      dispatch(session, event.data);
    } catch (error) {
      callbacks.onLog?.(spec.pluginId, "error", [
        "[host] 沙箱上行消息处理失败:",
        error instanceof Error ? error.message : String(error),
      ]);
    }
  });
  instance.addEventListener("error", (event) => {
    if (sessions.get(spec.pluginId) !== session) return;
    callbacks.onLog?.(spec.pluginId, "error", [
      "[host] 沙箱 worker 异常退出:",
      event.message || "unknown error",
    ]);
    handleSessionLost(session, "异常退出");
  });
  instance.addEventListener("messageerror", () => {
    if (sessions.get(spec.pluginId) !== session) return;
    handleSessionLost(session, "消息反序列化失败");
  });

  session.heartbeatTimer = setInterval(() => {
    if (sessions.get(spec.pluginId) !== session) return;
    session.heartbeatMisses += 1;
    if (session.heartbeatMisses > HEARTBEAT_MAX_MISSES) {
      handleSessionLost(session, "心跳超时");
      return;
    }
    instance.postMessage({ kind: "ping" } satisfies SandboxIn);
  }, HEARTBEAT_INTERVAL);
  return session;
};

/**
 * 处理沙箱上行消息
 * @param session - 消息来源会话
 * @param message - 沙箱消息
 */
const dispatch = (session: PluginWorkerSession, message: SandboxOut): void => {
  if (
    message.kind !== "hostReady" &&
    message.kind !== "pong" &&
    message.pluginId !== undefined &&
    message.pluginId !== session.pluginId
  ) {
    return;
  }
  switch (message.kind) {
    case "hostReady":
    case "pong":
      break;
    case "ready": {
      session.ready = true;
      const task = session.readyTask;
      if (task) {
        clearTimeout(task.timer);
        session.readyTask = undefined;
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
        if (task.pluginId !== session.pluginId || task.sessionId !== session.sessionId) break;
        clearTimeout(task.timer);
        callTasks.delete(message.requestId);
        if (message.ok) {
          task.resolve(message.data);
        } else {
          task.reject(
            pluginError(
              message.error?.code ?? PluginErrorCodes.HANDLER_ERROR,
              message.error?.message ?? "plugin handler failed",
            ),
          );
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
      callbacks.onHostCall?.(
        message.pluginId,
        message.callId,
        message.method,
        message.args,
        session.sessionId,
      );
      break;
    case "log":
      callbacks.onLog?.(message.pluginId, message.level, message.args);
      break;
    case "updateAvailable":
      callbacks.onUpdateAvailable?.(message.pluginId, message.info);
      break;
    case "fatal":
      session.ready = false;
      rejectPending(session, pluginError(message.error.code, message.error.message));
      callbacks.onFatal?.(message.pluginId, message.error);
      break;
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
export const isPluginReady = (pluginId: string): boolean => sessions.get(pluginId)?.ready ?? false;

/**
 * 加载并执行插件脚本，替换同 id 的旧 Worker 会话
 * @param spec - 加载元信息与源码
 * @returns 脚本注册的音源能力
 */
export const loadPlugin = (spec: PluginLoadSpec): Promise<Record<string, SourceCapability>> => {
  releaseSession(spec.pluginId, PluginErrorCodes.NOT_READY, "plugin reloaded", false);
  return new Promise<Record<string, SourceCapability>>((resolve, reject) => {
    let session: PluginWorkerSession;
    try {
      session = createSession(spec);
    } catch (error) {
      reject(
        pluginError(
          PluginErrorCodes.WORKER_CRASHED,
          `plugin ${spec.pluginId} worker start failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return;
    }
    const task: ReadyTask = {
      resolve,
      reject,
      timer: setTimeout(() => {
        if (session.readyTask !== task) return;
        session.readyTask = undefined;
        reject(pluginError(PluginErrorCodes.LOAD_TIMEOUT, `plugin ${spec.pluginId} load timeout`));
        releaseSession(spec.pluginId, PluginErrorCodes.NOT_READY, "plugin load timed out", false);
      }, PLUGIN_LOAD_TIMEOUT),
    };
    session.readyTask = task;
    try {
      session.worker.postMessage({ kind: "loadPlugin", ...spec } satisfies SandboxIn);
    } catch (error) {
      releaseSession(
        spec.pluginId,
        PluginErrorCodes.WORKER_CRASHED,
        `plugin ${spec.pluginId} load message failed`,
        false,
      );
      reject(
        pluginError(
          PluginErrorCodes.WORKER_CRASHED,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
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
  const session = sessions.get(pluginId);
  if (!session?.ready) {
    return Promise.reject(
      pluginError(PluginErrorCodes.NOT_READY, `plugin "${pluginId}" is not ready`),
    );
  }
  const timeout = ACTION_TIMEOUTS[action as keyof typeof ACTION_TIMEOUTS] ?? ACTION_DEFAULT_TIMEOUT;
  return new Promise<unknown>((resolve, reject) => {
    const task: CallTask = {
      pluginId,
      sessionId: session.sessionId,
      resolve,
      reject,
      timer: setTimeout(() => {
        if (callTasks.get(requestId) !== task) return;
        callTasks.delete(requestId);
        if (sessions.get(pluginId)?.sessionId === session.sessionId) {
          session.worker.postMessage({ kind: "cancel", pluginId, requestId } satisfies SandboxIn);
        }
        reject(pluginError(PluginErrorCodes.REQUEST_TIMEOUT, `plugin ${pluginId} request timeout`));
      }, timeout),
    };
    callTasks.set(requestId, task);
    try {
      session.worker.postMessage({ kind: "call", pluginId, requestId, action, params });
    } catch (error) {
      clearTimeout(task.timer);
      callTasks.delete(requestId);
      reject(
        pluginError(
          PluginErrorCodes.UNKNOWN,
          `plugin ${pluginId} request is not cloneable: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  });
};

/**
 * 取消一次进行中的调用
 * @param pluginId - 插件 id
 * @param requestId - 调用标识
 */
export const cancelPluginAction = (pluginId: string, requestId: string): void => {
  const task = callTasks.get(requestId);
  if (task && task.pluginId === pluginId) {
    clearTimeout(task.timer);
    callTasks.delete(requestId);
    task.reject(pluginError(PluginErrorCodes.CANCELLED, "cancelled"));
  }
  const session = sessions.get(pluginId);
  if (session) {
    session.worker.postMessage({ kind: "cancel", pluginId, requestId } satisfies SandboxIn);
  }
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
  const session = sessions.get(pluginId);
  if (!session?.ready) return;
  session.worker.postMessage({ kind: "event", pluginId, event, data } satisfies SandboxIn);
};

/**
 * 下发设置变更
 * @param pluginId - 插件 id
 * @param settings - 变更的设置项
 */
export const sendSettingsUpdate = (pluginId: string, settings: Record<string, unknown>): void => {
  const session = sessions.get(pluginId);
  if (!session) return;
  session.worker.postMessage({ kind: "settingsUpdate", pluginId, settings } satisfies SandboxIn);
};

/**
 * 回传脚本宿主调用的结果
 * @param pluginId - 插件 id
 * @param callId - 调用标识
 * @param ok - 是否成功
 * @param data - 成功时的返回值
 * @param error - 失败时的错误负载
 * @param sessionId - 发起调用的会话，不等于当前会话时丢弃
 */
export const sendHostResult = (
  pluginId: string,
  callId: string,
  ok: boolean,
  data?: unknown,
  error?: PluginErrorPayload,
  sessionId?: number,
): void => {
  const session = sessions.get(pluginId);
  if (!session || (sessionId !== undefined && session.sessionId !== sessionId)) return;
  session.worker.postMessage({ kind: "hostResult", pluginId, callId, ok, data, error });
};

/**
 * 卸载插件并终止其 Worker
 * @param pluginId - 插件 id
 */
export const unloadPlugin = (pluginId: string): void => {
  releaseSession(pluginId, PluginErrorCodes.NOT_READY, "plugin unloaded", false);
};

/**
 * 释放全部插件 Worker 与定时器
 */
export const disposePluginHost = (): void => {
  for (const pluginId of [...sessions.keys()]) {
    releaseSession(pluginId, PluginErrorCodes.NOT_READY, "plugin host disposed", false);
  }
};
