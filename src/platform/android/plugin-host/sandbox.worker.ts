/**
 * 插件沙箱 Worker
 *
 * 每个 worker 只托管创建时绑定的一个插件脚本，替代桌面端主进程里的 `vm` 上下文：
 * 脚本以 `new Function` 包装执行并注入 `splayer` 全局，脚本对 `splayer` 的每次调用都经 postMessage RPC
 * 回到渲染层主线程，再由主线程转成原生桥调用（网络 / 存储 / 播放 / 曲库）
 *
 * 协议见 `@shared/types/plugin` 的 SandboxIn / SandboxOut
 */

import type {
  HostApi,
  HostRequestOptions,
  HostRequestResult,
  HostStorage,
  PluginAction,
  PluginErrorPayload,
  PluginLocaleDeclarations,
  PluginRegistration,
  PluginUpdateInfo,
  RegisterArgs,
  SandboxIn,
  SandboxOut,
  SourceCapability,
} from "@shared/types/plugin";
import { PluginErrorCodes } from "@shared/defaults/plugin-api";
import { bufferApi, PluginBuffer } from "./buffer";
import { aesDecrypt, aesEncrypt, hmac, md5, randomBytes, rsaEncrypt, sha1, sha256 } from "./crypto";
import { buildLxShim } from "./lx-shim";
import { blockedGlobal, installSandboxGuards } from "./sandbox-guards";
import { deflate, gunzip, gzip, inflate } from "./zlib";

/** worker 全局作用域的最小形状，避免依赖 lib.webworker */
interface WorkerScope {
  postMessage: (message: SandboxOut) => void;
  addEventListener: (type: "message", listener: (event: MessageEvent) => void) => void;
  name?: string;
}

const scope = self as unknown as WorkerScope;
const postToHost = scope.postMessage.bind(scope);

/**
 * 解码创建 Worker 时绑定的插件身份
 * @returns 插件 id，名称为空或编码损坏时返回 null
 */
const resolveBoundPluginId = (): string | null => {
  if (!scope.name) return null;
  try {
    return decodeURIComponent(scope.name);
  } catch {
    return null;
  }
};

const boundPluginId = resolveBoundPluginId();
installSandboxGuards(scope as unknown as Record<string, unknown>);

/** 单个插件的上下文记录 */
interface PluginContextRecord {
  pluginId: string;
  /** 脚本声明的 API 版本，透传给 splayer.apiLevel */
  apiLevel: number;
  /** 宿主语言，透传给 splayer.locale */
  locale: string;
  /** 宿主版本，透传给 splayer.appVersion */
  appVersion: string;
  /** 动作处理器 */
  handlers: Map<PluginAction, (params: unknown) => unknown>;
  /** 播放事件回调 */
  playerEventHandlers: Map<string, Array<(data: unknown) => void>>;
  /** 设置变更回调 */
  settingChangeHandlers: Map<string, Array<(value: unknown) => void>>;
  /** 已登记的源能力 */
  registeredSources: Record<string, SourceCapability>;
  /** 已登记的控件 / UI 声明 */
  registration: PluginRegistration;
  /** 等待主线程返回的宿主调用 */
  hostCallWaiters: Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >;
  /** 进行中的动作调用，用于取消 */
  inflight: Map<string, AbortController>;
  /** 用户设置缓存 */
  userSettingsCache: Record<string, unknown>;
  disposed: boolean;
}

/** requestAnimationFrame 兜底的帧间隔 */
const RAF_TICK_MS = 16;

const records = new Map<string, PluginContextRecord>();

/** 同时等待的宿主调用上限 */
const MAX_PENDING_HOST_CALLS = 64;

/**
 * 把任意值转成可跨 postMessage 传递的日志参数
 * @param value - 原始参数
 * @param depth - 当前递归深度
 * @returns 可结构化克隆的值
 */
const toLoggable = (value: unknown, depth = 0): unknown => {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") return value;
  if (type === "undefined") return "undefined";
  if (type === "function") return `[function ${(value as () => void).name || "anonymous"}]`;
  if (type === "bigint") return (value as bigint).toString();
  if (type === "symbol") return String(value);
  if (depth >= 3) return "[object]";
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (value instanceof Uint8Array) return `[Uint8Array ${value.byteLength}]`;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => toLoggable(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 20)) {
    out[key] = toLoggable(item, depth + 1);
  }
  return out;
};

/**
 * 构造带错误码的沙箱内异常
 * @param code - 插件错误码
 * @param message - 错误描述
 * @returns 带 code 字段的异常
 */
const sandboxError = (code: string, message: string): Error => {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
};

/**
 * 调用宿主能力，等待主线程回包
 * @param record - 插件上下文
 * @param method - 宿主方法名
 * @param args - 方法参数
 * @returns 宿主返回值
 */
const hostCall = (
  record: PluginContextRecord,
  method: string,
  args: unknown[],
): Promise<unknown> => {
  if (record.disposed)
    return Promise.reject(sandboxError(PluginErrorCodes.NOT_READY, "Plugin unloaded"));
  if (record.hostCallWaiters.size >= MAX_PENDING_HOST_CALLS) {
    return Promise.reject(sandboxError(PluginErrorCodes.UNKNOWN, "Too many pending host calls"));
  }
  const callId = crypto.randomUUID();
  return new Promise<unknown>((resolve, reject) => {
    record.hostCallWaiters.set(callId, { resolve, reject });
    try {
      postToHost({
        kind: "hostCall",
        pluginId: record.pluginId,
        callId,
        method: method as never,
        args,
      });
    } catch (error) {
      record.hostCallWaiters.delete(callId);
      reject(
        sandboxError(
          PluginErrorCodes.UNKNOWN,
          `host call args are not cloneable: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  });
};

/**
 * 判断是否为纯对象
 * @param value - 任意值
 * @returns 普通对象或 null 原型对象时为 true
 */
const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
};

/**
 * 复制词条树，只保留纯对象与字符串
 *
 * 脚本可能把函数或类实例塞进词条，直接 postMessage 会抛 DataCloneError 并丢掉整条注册消息，
 * 因此这里只挑出可结构化克隆的部分，权威校验交给主线程的 i18n 模块
 * @param node - 待复制节点
 * @returns 只含字符串叶子的副本，不是纯对象时为 null
 */
const copyMessageTree = (node: unknown): Record<string, unknown> | null => {
  if (!isPlainRecord(node)) return null;
  const copied: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === "string") {
      copied[key] = value;
      continue;
    }
    const nested = copyMessageTree(value);
    if (nested) copied[key] = nested;
  }
  return copied;
};

/**
 * 复制脚本声明的界面语言
 * @param locales - 脚本声明的语言
 * @returns 可结构化克隆的副本，没有任何合格声明时返回 undefined
 */
const copyLocales = (locales: unknown): PluginLocaleDeclarations | undefined => {
  if (!isPlainRecord(locales)) return undefined;
  const copied: PluginLocaleDeclarations = {};
  for (const [code, raw] of Object.entries(locales)) {
    if (!isPlainRecord(raw)) continue;
    const messages = copyMessageTree(raw.messages);
    if (!messages) continue;
    copied[code] = { label: typeof raw.label === "string" ? raw.label : "", messages };
  }
  return Object.keys(copied).length > 0 ? copied : undefined;
};

/**
 * 合并脚本上报的注册信息
 * @param record - 插件上下文
 * @param args - 脚本传入的注册参数
 */
const mergeRegistration = (record: PluginContextRecord, args: RegisterArgs): void => {
  const { registration } = record;
  if (args.events) registration.events = args.events;
  if (args.controls !== undefined) registration.controls = Boolean(args.controls);
  if (args.settings) {
    registration.settings = args.settings;
    // 先补齐未持久化的默认值，保证 getSetting 立刻可读
    for (const item of args.settings) {
      if (!(item.key in record.userSettingsCache)) {
        record.userSettingsCache[item.key] = item.default;
      }
    }
  }
  if (args.menus) registration.menus = args.menus;
  const locales = copyLocales(args.locales);
  if (locales) registration.locales = locales;
};

/** 日志级别 */
type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * 上报日志，参数先转成可结构化克隆的形态
 * @param pluginId - 插件 id
 * @param level - 日志级别
 * @param args - 原始参数
 */
const postLog = (pluginId: string, level: LogLevel, args: unknown[]): void => {
  postToHost({
    kind: "log",
    pluginId,
    level,
    args: args.map((item) => toLoggable(item)),
  });
};

/**
 * 合并脚本声明的音源并同步给主线程
 * @param record - 插件上下文
 * @param sources - 归一化后的音源能力
 */
const reportSources = (
  record: PluginContextRecord,
  sources: Record<string, SourceCapability>,
): void => {
  if (record.disposed) return;
  Object.assign(record.registeredSources, sources);
  postToHost({
    kind: "sourcesUpdate",
    pluginId: record.pluginId,
    sources: { ...record.registeredSources },
  });
};

/**
 * 构造注入脚本的 splayer 对象
 * @param record - 插件上下文
 * @returns 宿主 API
 */
const buildSplayer = (record: PluginContextRecord): HostApi => {
  const player = {
    on: (kind: string, handler: (data: unknown) => void): void => {
      const list = record.playerEventHandlers.get(kind) ?? [];
      list.push(handler);
      record.playerEventHandlers.set(kind, list);
    },
    play: (): void => {
      void hostCall(record, "player.play", []).catch(() => undefined);
    },
    pause: (): void => {
      void hostCall(record, "player.pause", []).catch(() => undefined);
    },
    next: (): void => {
      void hostCall(record, "player.next", []).catch(() => undefined);
    },
    prev: (): void => {
      void hostCall(record, "player.prev", []).catch(() => undefined);
    },
    seek: (positionMs: number): void => {
      void hostCall(record, "player.seek", [positionMs]).catch(() => undefined);
    },
    setVolume: (volume: number): void => {
      void hostCall(record, "player.setVolume", [volume]).catch(() => undefined);
    },
    getPosition: (): Promise<number> =>
      hostCall(record, "player.getPosition", []) as Promise<number>,
    stop: (): Promise<unknown> => hostCall(record, "player.stop", []),
    playTrack: (track: unknown): Promise<unknown> => hostCall(record, "player.playTrack", [track]),
    addToQueue: (tracks: unknown, position?: "next" | "end"): Promise<unknown> =>
      hostCall(record, "player.addToQueue", [tracks, position ?? "next"]),
    setPlayMode: (mode: { repeat?: "list" | "one"; shuffle?: "on" | "off" }): Promise<unknown> =>
      hostCall(record, "player.setPlayMode", [mode]),
    getQueue: (): Promise<unknown> => hostCall(record, "player.getQueue", []),
    getStatus: (): Promise<unknown> => hostCall(record, "player.getStatus", []),
    getNowPlaying: (): Promise<unknown> => hostCall(record, "player.getNowPlaying", []),
  };

  const storage: HostStorage = {
    get: <T = unknown>(key: string): Promise<T | null> =>
      hostCall(record, "storage.get", [key]) as Promise<T | null>,
    set: async (key: string, value: unknown): Promise<void> => {
      await hostCall(record, "storage.set", [key, value]);
    },
    remove: async (key: string): Promise<void> => {
      await hostCall(record, "storage.remove", [key]);
    },
    keys: () => hostCall(record, "storage.keys", []) as Promise<string[]>,
  };

  return {
    pluginId: record.pluginId,
    apiLevel: record.apiLevel,
    locale: record.locale,
    appVersion: record.appVersion,
    request: (url: string, options?: HostRequestOptions): Promise<HostRequestResult> =>
      hostCall(record, "request", [url, options ?? {}]) as Promise<HostRequestResult>,
    register: (args: RegisterArgs): void => {
      if (record.disposed) return;
      if (args.sources) reportSources(record, args.sources);
      const hasUi =
        Boolean(args.events) ||
        args.controls !== undefined ||
        Boolean(args.settings) ||
        Boolean(args.menus) ||
        Boolean(args.locales);
      if (hasUi) {
        mergeRegistration(record, args);
        postToHost({
          kind: "registered",
          pluginId: record.pluginId,
          events: record.registration.events,
          controls: record.registration.controls,
          settings: record.registration.settings,
          menus: record.registration.menus,
          locales: record.registration.locales,
        });
      }
    },
    on: (action: PluginAction, handler: (params: unknown) => unknown): void => {
      record.handlers.set(action, handler);
    },
    log: {
      debug: (...args: unknown[]): void => postLog(record.pluginId, "debug", args),
      info: (...args: unknown[]): void => postLog(record.pluginId, "info", args),
      warn: (...args: unknown[]): void => postLog(record.pluginId, "warn", args),
      error: (...args: unknown[]): void => postLog(record.pluginId, "error", args),
    },
    storage,
    getSetting: (key: string): unknown => record.userSettingsCache[key],
    player,
    music: {
      searchOnline: (options: unknown): Promise<unknown> =>
        hostCall(record, "music.searchOnline", [options]),
      searchLibrary: (query: string, limit?: number): Promise<unknown> =>
        hostCall(record, "music.searchLibrary", [query, limit]),
    },
    api: {
      call: (platform: string, name: string, params: unknown): Promise<unknown> =>
        hostCall(record, "api.call", [platform, name, params]),
    },
    notify: async (message: string): Promise<void> => {
      await hostCall(record, "notify", [message]);
    },
    onSettingChange: (key: string, handler: (value: unknown) => void): void => {
      const list = record.settingChangeHandlers.get(key) ?? [];
      list.push(handler);
      record.settingChangeHandlers.set(key, list);
    },
  } as HostApi;
};

/** 工具方法接受的二进制入参 */
type BinaryInput = string | ArrayBufferLike | ArrayBufferView;

/**
 * 构造注入脚本的 utils 对象
 * @returns 与桌面端同形的 buffer / base64 / crypto / zlib 集合
 */
const buildUtils = (): Record<string, unknown> => ({
  buffer: {
    /**
     * 由字符串或字节构造缓冲
     * @param input - 字符串、字节数组或 ArrayBuffer
     * @param encoding - 字符串编码
     * @returns 字节缓冲
     */
    from(input: string | ArrayLike<number> | ArrayBufferLike, encoding?: string): PluginBuffer {
      if (typeof input === "string") return bufferApi.from(input, encoding);
      return bufferApi.from(input as ArrayLike<number>);
    },

    /**
     * 按编码把缓冲转成字符串
     * @param value - 字节缓冲
     * @param encoding - 目标编码，缺省 utf-8
     * @returns 文本
     */
    bufToString(value: Uint8Array, encoding?: string): string {
      return bufferApi.from(value).toString(encoding ?? "utf-8");
    },

    /**
     * 拼接多个缓冲
     * @param list - 缓冲列表
     * @param totalLength - 结果长度
     * @returns 拼接结果
     */
    concat(list: readonly Uint8Array[], totalLength?: number): PluginBuffer {
      return bufferApi.concat(list, totalLength);
    },
  },
  base64: {
    /**
     * 把文本编码为 Base64
     * @param value - 原始文本
     * @returns Base64 字符串
     */
    encode(value: string): string {
      return bufferApi.from(value).toString("base64");
    },

    /**
     * 把 Base64 解码为文本
     * @param value - Base64 字符串
     * @returns 解码后的文本
     */
    decode(value: string): string {
      return bufferApi.from(value, "base64").toString("utf-8");
    },
  },
  crypto: {
    /**
     * 计算 MD5
     * @param input - 待摘要数据
     * @returns 十六进制摘要
     */
    md5: (input: BinaryInput): string => md5(input),

    /**
     * 计算 SHA-1
     * @param input - 待摘要数据
     * @returns 十六进制摘要
     */
    sha1: (input: BinaryInput): string => sha1(input),

    /**
     * 计算 SHA-256
     * @param input - 待摘要数据
     * @returns 十六进制摘要
     */
    sha256: (input: BinaryInput): string => sha256(input),

    /**
     * 计算 HMAC
     * @param algorithm - 哈希算法，支持 md5 / sha1 / sha256
     * @param key - 密钥
     * @param input - 待签名数据
     * @returns 十六进制摘要
     */
    hmac: (algorithm: string, key: BinaryInput, input: BinaryInput): string =>
      hmac(algorithm, key, input),

    /**
     * 生成随机字节
     * @param size - 字节数
     * @returns 随机缓冲
     */
    randomBytes: (size: number): PluginBuffer => randomBytes(size),

    /**
     * AES 加密，填充方式 PKCS#7
     * @param data - 明文
     * @param key - 密钥
     * @param mode - 模式名，如 `aes-128-cbc`
     * @param iv - 初始向量
     * @returns 密文缓冲
     */
    aesEncrypt: (data: BinaryInput, key: BinaryInput, mode: string, iv?: BinaryInput) =>
      aesEncrypt(data, key, mode, iv),

    /**
     * AES 解密
     * @param data - 密文
     * @param key - 密钥
     * @param mode - 模式名，如 `aes-128-cbc`
     * @param iv - 初始向量
     * @returns 明文缓冲
     */
    aesDecrypt: (data: BinaryInput, key: BinaryInput, mode: string, iv?: BinaryInput) =>
      aesDecrypt(data, key, mode, iv),

    /**
     * RSA 公钥加密，填充方式 PKCS#1 v1.5
     * @param data - 明文
     * @param publicKey - PEM 或 Base64 公钥
     * @returns 密文缓冲
     */
    rsaEncrypt: (data: BinaryInput, publicKey: string): PluginBuffer => rsaEncrypt(data, publicKey),
  },
  zlib: {
    /**
     * 解压 zlib 数据
     * @param input - zlib 字节
     * @returns 解压结果
     */
    inflate: (input: BinaryInput): PluginBuffer => inflate(input),

    /**
     * 压缩为 zlib 数据
     * @param input - 原始数据
     * @returns 压缩结果
     */
    deflate: (input: BinaryInput): PluginBuffer => deflate(input),

    /**
     * 解压 gzip 数据
     * @param input - gzip 字节
     * @returns 解压结果
     */
    gunzip: (input: BinaryInput): PluginBuffer => gunzip(input),

    /**
     * 压缩为 gzip 数据
     * @param input - 原始数据
     * @returns 压缩结果
     */
    gzip: (input: BinaryInput): PluginBuffer => gzip(input),
  },
});

/**
 * 在 worker 内执行脚本源码
 * @param record - 插件上下文
 * @param source - 脚本源码
 * @param scriptInfo - 已解析的脚本头信息，填充给 lx.currentScriptInfo
 */
const runScript = (
  record: PluginContextRecord,
  source: string,
  scriptInfo: {
    name?: string;
    description?: string;
    version?: string;
    author?: string;
    homepage?: string;
  },
): void => {
  const splayer = buildSplayer(record);
  (splayer as unknown as { utils: Record<string, unknown> }).utils = buildUtils();
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.splayer = splayer;
  globals.Buffer = bufferApi;

  const consoleShim = {
    log: (...args: unknown[]): void => postLog(record.pluginId, "info", args),
    info: (...args: unknown[]): void => postLog(record.pluginId, "info", args),
    debug: (...args: unknown[]): void => postLog(record.pluginId, "debug", args),
    trace: (...args: unknown[]): void => postLog(record.pluginId, "debug", args),
    warn: (...args: unknown[]): void => postLog(record.pluginId, "warn", args),
    error: (...args: unknown[]): void => postLog(record.pluginId, "error", args),
    group: (...args: unknown[]): void => postLog(record.pluginId, "info", args),
    groupCollapsed: (...args: unknown[]): void => postLog(record.pluginId, "info", args),
    groupEnd: (): void => undefined,
    table: (...args: unknown[]): void => postLog(record.pluginId, "info", args),
    dir: (...args: unknown[]): void => postLog(record.pluginId, "info", args),
    clear: (): void => undefined,
    time: (): void => undefined,
    timeEnd: (): void => undefined,
    timeLog: (): void => undefined,
    count: (): void => undefined,
    countReset: (): void => undefined,
    assert: (condition: unknown, ...args: unknown[]): void => {
      if (condition) return;
      postLog(record.pluginId, "error", args);
    },
  };

  // LX 脚本以 window.lx 取用事件名与请求工具，沙箱里补出同一套形状
  const shim = buildLxShim({
    source,
    scriptInfo,
    splayer: splayer as unknown as Record<string, unknown>,
    handlers: record.handlers,
    onSources: (sources): void => reportSources(record, sources),
    onUpdateAvailable: (info: PluginUpdateInfo): void => {
      if (record.disposed) return;
      postToHost({ kind: "updateAvailable", pluginId: record.pluginId, info });
    },
    warn: (...args: unknown[]): void => postLog(record.pluginId, "warn", args),
  });
  globals.lx = shim.lx;
  // 多数 LX 脚本直接读 globalThis.lx，必须写到真实全局作用域
  const runtimeGlobal = globalThis as unknown as Record<string, unknown>;
  runtimeGlobal.lx = shim.lx;
  runtimeGlobal.splayer = splayer;
  runtimeGlobal.window = runtimeGlobal;
  globals.window = globals;

  // 浏览器 API 兜底，脚本用它做节流或动画时不会因为缺少实现直接抛错
  if (!globals.requestAnimationFrame) {
    globals.requestAnimationFrame = (callback: (time: number) => void): number =>
      setTimeout(() => callback(Date.now()), RAF_TICK_MS) as unknown as number;
    globals.cancelAnimationFrame = (handle: number): void => {
      clearTimeout(handle);
    };
  }
  if (!globals.performance) globals.performance = { now: (): number => Date.now() };

  // Worker 的原生 timer 是 WebIDL 方法，被插件存进普通对象再当方法调用时会报 Illegal invocation；
  // 绑定为普通函数后注入脚本作用域，兼容插件常见的 `timers = { setTimeout, clearTimeout }` 写法。
  const sandboxSetTimeout = setTimeout.bind(globalThis);
  const sandboxClearTimeout = clearTimeout.bind(globalThis);

  // 把网络与 worker 原生入口遮蔽掉，插件只能经 splayer 访问外部世界
  const factory = new Function(
    "splayer",
    "Buffer",
    "console",
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "importScripts",
    "postMessage",
    "Worker",
    "SharedWorker",
    "BroadcastChannel",
    "indexedDB",
    "caches",
    "setTimeout",
    "clearTimeout",
    `"use strict";\n${source}\n`,
  );
  factory(
    splayer,
    bufferApi,
    consoleShim,
    blockedGlobal("fetch"),
    blockedGlobal("XMLHttpRequest"),
    blockedGlobal("WebSocket"),
    blockedGlobal("EventSource"),
    blockedGlobal("importScripts"),
    blockedGlobal("postMessage"),
    blockedGlobal("Worker"),
    blockedGlobal("SharedWorker"),
    blockedGlobal("BroadcastChannel"),
    blockedGlobal("indexedDB"),
    blockedGlobal("caches"),
    sandboxSetTimeout,
    sandboxClearTimeout,
  );

  // 脚本注册完 inited 监听后再发初始化通知；脚本已自行 send('inited') 时不再重复触发
  shim.notifyInited();
};

/**
 * 处理主线程下发的加载指令
 * @param message - 加载消息
 */
const handleLoad = (message: Extract<SandboxIn, { kind: "loadPlugin" }>): void => {
  // 重复加载同一插件时先释放旧上下文，避免旧脚本挂起的宿主调用永不返回
  const previous = records.get(message.pluginId);
  if (previous) {
    previous.disposed = true;
    for (const waiter of previous.hostCallWaiters.values()) {
      waiter.reject(sandboxError(PluginErrorCodes.NOT_READY, "Plugin unloaded"));
    }
    previous.hostCallWaiters.clear();
    previous.inflight.clear();
    records.delete(message.pluginId);
  }

  const record: PluginContextRecord = {
    pluginId: message.pluginId,
    apiLevel: message.apiLevel,
    locale: message.locale,
    appVersion: message.appVersion,
    handlers: new Map(),
    playerEventHandlers: new Map(),
    settingChangeHandlers: new Map(),
    registeredSources: {},
    registration: { events: [], controls: false, settings: [], menus: [], locales: {} },
    hostCallWaiters: new Map(),
    inflight: new Map(),
    userSettingsCache: { ...message.userSettings },
    disposed: false,
  };
  records.set(message.pluginId, record);

  try {
    runScript(record, message.source, message.scriptInfo ?? {});
  } catch (error) {
    const hasRuntime = record.handlers.size > 0 || Object.keys(record.registeredSources).length > 0;
    if (!hasRuntime) {
      record.disposed = true;
      records.delete(message.pluginId);
      postToHost({
        kind: "fatal",
        pluginId: message.pluginId,
        error: {
          code: PluginErrorCodes.SCRIPT_ERROR,
          message:
            error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
        },
      });
      return;
    }
    // 顶层尾部的可选逻辑（如自动注册 UI）出错不影响已注册的音源，降级忽略
    postToHost({
      kind: "log",
      pluginId: message.pluginId,
      level: "warn",
      args: ["[host] 插件脚本顶层执行抛出异常（音源/处理器已就绪，降级忽略）:", toLoggable(error)],
    });
  }

  // 同步注册已完成，下一轮微任务上报就绪，让 registered 先于 ready 抵达主线程
  queueMicrotask(() => {
    postToHost({
      kind: "ready",
      pluginId: message.pluginId,
      sources: { ...record.registeredSources },
    });
  });
};

/**
 * 处理主线程下发的动作调用
 * @param message - 调用消息
 */
const handleCall = (message: Extract<SandboxIn, { kind: "call" }>): void => {
  const record = records.get(message.pluginId);
  const reply = (ok: boolean, data?: unknown, error?: PluginErrorPayload): void => {
    postToHost({
      kind: "result",
      pluginId: message.pluginId,
      requestId: message.requestId,
      ok,
      data,
      error,
    });
  };
  if (!record) {
    reply(false, undefined, {
      code: PluginErrorCodes.NOT_READY,
      message: "plugin not loaded",
    });
    return;
  }
  const handler = record.handlers.get(message.action);
  if (!handler) {
    reply(false, undefined, {
      code: PluginErrorCodes.ACTION_UNSUPPORTED,
      message: `action "${message.action}" not registered`,
    });
    return;
  }

  const controller = new AbortController();
  record.inflight.set(message.requestId, controller);

  Promise.resolve()
    .then(() => handler(message.params))
    .then((data) => {
      record.inflight.delete(message.requestId);
      if (controller.signal.aborted) {
        reply(false, undefined, { code: PluginErrorCodes.CANCELLED, message: "cancelled" });
        return;
      }
      reply(true, data);
    })
    .catch((error: unknown) => {
      record.inflight.delete(message.requestId);
      if (controller.signal.aborted) {
        reply(false, undefined, { code: PluginErrorCodes.CANCELLED, message: "cancelled" });
        return;
      }
      const coded = error as { code?: string; message?: string };
      reply(false, undefined, {
        code: coded?.code ?? PluginErrorCodes.HANDLER_ERROR,
        message: coded?.message ?? String(error),
      });
    });
};

/**
 * 处理主线程下发的宿主调用结果
 * @param message - 结果消息
 */
const handleHostResult = (message: Extract<SandboxIn, { kind: "hostResult" }>): void => {
  const record = records.get(message.pluginId);
  const waiter = record?.hostCallWaiters.get(message.callId);
  if (!record || !waiter) return;
  record.hostCallWaiters.delete(message.callId);
  if (message.ok) {
    waiter.resolve(message.data);
    return;
  }
  const error = new Error(message.error?.message ?? "host call failed") as Error & {
    code?: string;
  };
  error.code = message.error?.code;
  waiter.reject(error);
};

/**
 * 处理主线程下发的播放事件
 * @param message - 事件消息
 */
const handleEvent = (message: Extract<SandboxIn, { kind: "event" }>): void => {
  const record = records.get(message.pluginId);
  const handlers = record?.playerEventHandlers.get(message.event);
  if (!handlers?.length) return;
  for (const handler of handlers) {
    try {
      handler(message.data);
    } catch (error) {
      postToHost({
        kind: "log",
        pluginId: message.pluginId,
        level: "error",
        args: [`[host] 播放事件处理器抛出异常:`, toLoggable(error)],
      });
    }
  }
};

/**
 * 处理主线程下发的设置变更
 * @param message - 设置消息
 */
const handleSettingsUpdate = (message: Extract<SandboxIn, { kind: "settingsUpdate" }>): void => {
  const record = records.get(message.pluginId);
  if (!record) return;
  for (const [key, value] of Object.entries(message.settings)) {
    record.userSettingsCache[key] = value;
    for (const handler of record.settingChangeHandlers.get(key) ?? []) {
      try {
        handler(value);
      } catch (error) {
        postToHost({
          kind: "log",
          pluginId: message.pluginId,
          level: "error",
          args: [`[host] 设置变更处理器抛出异常:`, toLoggable(error)],
        });
      }
    }
  }
};

/**
 * 卸载插件，释放上下文并拒绝未完成的宿主调用
 * @param pluginId - 插件 id
 */
const handleUnload = (pluginId: string): void => {
  const record = records.get(pluginId);
  if (!record) return;
  record.disposed = true;
  for (const waiter of record.hostCallWaiters.values()) {
    waiter.reject(sandboxError(PluginErrorCodes.NOT_READY, "Plugin unloaded"));
  }
  record.hostCallWaiters.clear();
  record.inflight.clear();
  records.delete(pluginId);
};

/**
 * 分发主线程消息
 * @param message - 沙箱指令
 */
const handleMessage = (message: SandboxIn): void => {
  // 原生消息对象可被任意脚本伪造，只接受宿主为当前 Worker 会话下发的指令
  if (message.kind !== "ping" && message.pluginId !== boundPluginId) return;
  switch (message.kind) {
    case "loadPlugin":
      handleLoad(message);
      break;
    case "unloadPlugin":
      handleUnload(message.pluginId);
      break;
    case "call":
      handleCall(message);
      break;
    case "cancel": {
      const record = records.get(message.pluginId);
      const controller = record?.inflight.get(message.requestId);
      if (controller) {
        controller.abort();
        record?.inflight.delete(message.requestId);
      }
      break;
    }
    case "hostResult":
      handleHostResult(message);
      break;
    case "event":
      handleEvent(message);
      break;
    case "settingsUpdate":
      handleSettingsUpdate(message);
      break;
    case "ping":
      postToHost({ kind: "pong" });
      break;
  }
};

scope.addEventListener("message", (event) => {
  const message = event.data as SandboxIn;
  try {
    handleMessage(message);
  } catch (error) {
    postToHost({
      kind: "log",
      pluginId: boundPluginId ?? undefined,
      level: "error",
      args: ["[host] 沙箱消息处理失败:", toLoggable(error)],
    });
  }
});

postToHost({ kind: "hostReady" });
