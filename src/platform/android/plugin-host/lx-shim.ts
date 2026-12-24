/**
 * LX 用户音源脚本兼容层
 *
 * 在沙箱里注入 `lx` / `window.lx`，把 lx-music-desktop `user_api` 的
 * `EVENT_NAMES` / `request` / `on` / `send` / `utils` / `currentScriptInfo` / `version` / `env`
 * 桥接到 splayer 宿主 API，语义与桌面端 `electron/main/plugins/lx-shim.ts` 保持一致
 *
 * 由 `sandbox.worker.ts` 在脚本执行前构造，保证 `lx.on` 与 `lx.send` 都能拿到实例
 */

import type {
  MusicCommentReq,
  MusicUrlReq,
  MusicUrlRes,
  PluginAction,
  PluginQuality,
  PluginUpdateInfo,
  SourceCapability,
} from "@shared/types/plugin";
import { PluginErrorCodes } from "@shared/defaults/plugin-api";
import { resolveLxQuality, unwrapPluginTrackId } from "@/services/pluginMusicInfo";
import { PluginBuffer, bufferApi } from "./buffer";
import { aesEncrypt, md5, randomBytes, rsaNoPadding } from "./crypto";
import { deflate, inflate } from "./zlib";

/** lx 原生音质名 → 宿主音质等级 */
const LX_TO_HOST_QUALITY: Record<string, PluginQuality> = {
  "128k": "lq",
  "128": "lq",
  standard: "lq",
  "192k": "sq",
  "192": "sq",
  "320k": "hq",
  "320": "hq",
  high: "hq",
  hq: "hq",
  flac: "lossless",
  ape: "lossless",
  wav: "lossless",
  lossless: "lossless",
  sq: "lossless",
  flac24bit: "hi-res",
  hires: "hi-res",
  "hi-res": "hi-res",
};

/** 默认 UA，多数音源接口会拒绝空 UA 或不带浏览器标识的请求 */
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** lx 事件名 */
const EVENT_NAMES = {
  request: "request",
  inited: "inited",
  updateAlert: "updateAlert",
  showConfigView: "showConfigView",
} as const;

/** RSA 原始运算的分组长度，与 lx-music 的 128 字节定长对齐 */
const RSA_BLOCK_SIZE = 128;

/** 注入脚本的脚本头元信息 */
export interface LxScriptInfo {
  name?: string;
  description?: string;
  version?: string;
  author?: string;
  homepage?: string;
}

/** lx 兼容层的构造参数 */
export interface LxShimDeps {
  /** 脚本源码，用于填充 currentScriptInfo.rawScript */
  source: string;
  /** 已解析的脚本头信息 */
  scriptInfo?: LxScriptInfo;
  /** 注入脚本的 splayer 对象 */
  splayer: Record<string, unknown>;
  /** 与宿主共享的动作处理器表，musicUrl 分派器会写入其中 */
  handlers: Map<PluginAction, (params: unknown) => unknown>;
  /** 脚本通过 inited 声明的音源能力，已归一化为宿主结构 */
  onSources: (sources: Record<string, SourceCapability>) => void;
  /** 脚本上报的新版本信息 */
  onUpdateAvailable: (info: PluginUpdateInfo) => void;
  /** 脚本内部告警，走宿主日志通道 */
  warn: (...args: unknown[]) => void;
}

/** lx 兼容层与宿主之间的桥接面 */
export interface LxShim {
  /** 注入脚本的 lx 对象 */
  lx: Record<string, unknown>;
  /** 脚本未自行发送 inited 时，由宿主在脚本执行后补齐一次初始化通知 */
  notifyInited: () => void;
}

/** lx.request 的回包结构，字段与 lx-music preload 对齐 */
export interface LxResponse {
  statusCode: number;
  statusMessage?: string;
  headers: Record<string, string>;
  bytes?: number;
  raw?: PluginBuffer;
  body?: unknown;
}

/** lx.request 的回调签名 */
type LxRequestCallback = (err: Error | null, resp?: LxResponse, body?: unknown) => void;

/** lx.on('request') 的处理器形状 */
type LxRequestHandler = (request: {
  source: string;
  action: string;
  info: Record<string, unknown>;
}) => unknown;

/** lx 侧看到的歌曲信息，字段比宿主 Candidate 更全 */
interface LxMusicInfo {
  id: string;
  songmid: string;
  songId: string;
  name: string;
  singer: string;
  source: string;
  interval: string | null;
  img: string | null;
  lrc: string | null;
  otherSource: unknown;
  types: string[];
  _types: Record<string, unknown>;
  typeUrl: Record<string, unknown>;
  hash?: string;
  strMediaMid?: string;
  copyrightId?: string;
  albumId: string;
  albumName: string;
  meta: Record<string, unknown> & {
    songId: string;
    albumName: string;
    albumId: string;
    picUrl: string | null;
    hash?: string;
  };
  [key: string]: unknown;
}

/**
 * 构造带错误码的异常
 * @param code - 插件错误码
 * @param message - 错误描述
 * @returns 带 code 字段的异常
 */
const lxError = (code: string, message: string): Error => {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
};

/**
 * 把音频质量字符串翻译为宿主等级
 * @param quality - lx 原生音质名
 * @returns 宿主等级，未知时为 null
 */
const mapLxQualityToHost = (quality: string): PluginQuality | null =>
  LX_TO_HOST_QUALITY[String(quality).toLowerCase()] ?? null;

/**
 * 把任意二进制输入归一为垫片缓冲
 * @param value - 字符串、字节数组、ArrayBuffer 或普通数组
 * @returns 垫片缓冲
 */
const toBuffer = (value: unknown): PluginBuffer => {
  if (value instanceof PluginBuffer) return value;
  if (value instanceof Uint8Array) return new PluginBuffer(value);
  if (typeof ArrayBuffer !== "undefined" && value instanceof ArrayBuffer) {
    return new PluginBuffer(new Uint8Array(value));
  }
  if (Array.isArray(value)) return new PluginBuffer(Uint8Array.from(value as number[]));
  if (typeof value === "string") return bufferApi.from(value);
  return new PluginBuffer(new Uint8Array(0));
};

/** lx 音源动作名到宿主动作的映射，脚本里 `lyric` 与 `musicLyric` 两种写法都常见 */
const LX_ACTION_MAP: Record<string, PluginAction> = {
  musicUrl: "musicUrl",
  musicSearch: "musicSearch",
  search: "musicSearch",
  lyric: "musicLyric",
  musicLyric: "musicLyric",
  pic: "musicPic",
  musicPic: "musicPic",
  comment: "musicComment",
  musicComment: "musicComment",
};

/**
 * 取字符串字段，嵌套对象与数组都按名称展开
 * @param value - 任意字段值
 * @returns 清洗后的文本，取不到时为空串
 */
const nestedText = (value: unknown): string => {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => nestedText(item))
      .filter(Boolean)
      .join("/");
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return nestedText(record.name ?? record.title ?? record.url);
  }
  return "";
};

/** 搜索结果缓存条数上限，超出后按插入顺序淘汰 */
const SEARCH_CACHE_LIMIT = 400;

/**
 * 从脚本搜索结果里取出候选数组
 * @param raw - 脚本 `musicSearch` 的返回值
 * @returns 候选数组与可选总数
 */
const pickSearchEntries = (raw: unknown): { entries: unknown[]; total?: number } => {
  if (Array.isArray(raw)) return { entries: raw };
  if (!raw || typeof raw !== "object") return { entries: [] };
  const payload = raw as Record<string, unknown>;
  const list = [payload.list, payload.data, payload.songs, payload.result].find(Array.isArray);
  const total = Number(payload.total ?? payload.totalCount ?? payload.count);
  return {
    entries: (list as unknown[] | undefined) ?? [],
    total: Number.isFinite(total) ? total : undefined,
  };
};

/**
 * 把 lx 搜索结果归一成宿主候选
 * @param raw - 单个搜索结果
 * @returns 宿主候选，缺少 id 或名称时为 null
 */
const toSearchCandidate = (raw: unknown): Record<string, unknown> | null => {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const meta =
    typeof item.meta === "object" && item.meta !== null
      ? (item.meta as Record<string, unknown>)
      : {};
  const id = nestedText(
    item.songmid ?? item.id ?? item.songId ?? item.hash ?? item.mid ?? meta.songId,
  );
  const name = nestedText(item.name ?? item.title ?? item.songname ?? item.songName);
  if (!id || !name) return null;
  const cover = nestedText(item.img ?? item.pic ?? item.picUrl ?? item.cover ?? meta.picUrl);
  // lx 的 interval 是秒，宿主统一用毫秒
  const seconds = Number(item.interval ?? item.duration);
  const songmid = nestedText(item.songmid) || id;
  const hash = nestedText(item.hash);
  // 取址时脚本按源读各自的标识（rid / copyrightId / albumAudioId / mediaMid），这些只存在于
  // 搜索结果里；宿主只保留 extra 里的附加字段，所以整条原始结果都塞进 extra，取址时再展开
  return {
    id,
    name,
    singer: nestedText(item.singer ?? item.artist ?? item.ar) || undefined,
    album: nestedText(item.albumName ?? item.album ?? item.al) || undefined,
    cover: cover || undefined,
    durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined,
    extra: { ...item, id, songmid, ...(hash ? { hash } : {}) },
  };
};

/**
 * 归一脚本上报的 source 能力
 * @param rawSources - 脚本 inited 事件里的 sources
 * @returns 宿主可用的能力表，以及每个源声明的原始音质串
 */
const normalizeSources = (
  rawSources: Record<string, unknown> | undefined,
): { sources: Record<string, SourceCapability>; declared: Record<string, string[]> } => {
  const sources: Record<string, SourceCapability> = {};
  const declared: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(rawSources ?? {})) {
    const capability = (raw ?? {}) as {
      name?: string;
      actions?: string[];
      qualitys?: string[];
      qualities?: string[];
    };
    const rawQualities = (capability.qualitys ?? capability.qualities ?? []).map((item) =>
      String(item).toLowerCase(),
    );
    const qualities = new Set<PluginQuality>();
    for (const quality of rawQualities) {
      const mapped = mapLxQualityToHost(quality);
      if (mapped) qualities.add(mapped);
    }
    const actions: PluginAction[] = [];
    for (const action of capability.actions ?? []) {
      const mapped = LX_ACTION_MAP[action];
      if (mapped && !actions.includes(mapped)) actions.push(mapped);
    }
    if (actions.length === 0) continue;
    sources[key] = {
      name: capability.name ?? key,
      actions,
      qualities: Array.from(qualities),
    };
    declared[key] = rawQualities;
  }
  return { sources, declared };
};

/**
 * 把宿主传入的歌曲信息补全成 lx 脚本期待的形状
 *
 * 宿主已按音源补好 songmid / hash / strMediaMid / albumAudioId 等标识，这里只补 meta
 * 里的同名字段兜底，并把 `types` / `_types` 与本次请求的音质对齐（脚本普遍读
 * `_types[type]` 取 hash，缺条目会直接报「获取播放地址失败」）
 * @param raw - 宿主侧歌曲信息
 * @param source - 音源 key
 * @param quality - 本次请求的 lx 音质串
 * @param fallback - 上次搜索该曲时缓存的原始结果，用来补齐宿主没带的标识
 * @returns 补全后的歌曲信息
 */
const normalizeLxMusicInfo = (
  raw: MusicUrlReq["musicInfo"] | undefined,
  source: string,
  quality: string,
  fallback: Record<string, unknown> = {},
): LxMusicInfo => {
  const info = (raw ?? { songmid: "" }) as Record<string, unknown>;
  const meta =
    typeof info.meta === "object" && info.meta !== null
      ? (info.meta as Record<string, unknown>)
      : {};
  const fallbackMeta =
    typeof fallback.meta === "object" && fallback.meta !== null
      ? (fallback.meta as Record<string, unknown>)
      : {};

  /**
   * 取顶层或 meta 里的文本字段
   * @param key - 字段名
   * @returns 去空白后的文本，缺失时为空串
   */
  const textAt = (key: string): string => {
    const value = info[key] ?? meta[key] ?? fallback[key] ?? fallbackMeta[key];
    if (typeof value === "string") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return "";
  };

  const name = textAt("name") || textAt("title");
  const singer = textAt("singer") || textAt("artist");
  const albumName = textAt("albumName");
  const albumId = textAt("albumId");
  const interval = typeof info.interval === "string" ? info.interval : null;
  const img = (info.img ?? info.pic ?? meta.picUrl ?? info.picUrl ?? fallback.img ?? null) as
    string | null;
  // 调用方可能把整条宿主 Track.id 当 songmid 传下来，脚本只认原始标识
  const songmid = unwrapPluginTrackId(textAt("songmid") || textAt("id"));
  const id = unwrapPluginTrackId(textAt("id")) || songmid;
  const isKugou = source === "kg" || source === "kugou";
  const strMediaMid = textAt("strMediaMid") || textAt("mediaMid");

  // 各源取地址用的标识原样保留，缺失的才从 id 兜底，避免把脚本需要的数字 songId 覆盖成 mid
  const identifiers: Record<string, string> = {
    id,
    songmid,
    songId: unwrapPluginTrackId(textAt("songId")) || id,
    hash: textAt("hash") || (isKugou && /^[0-9a-f]{32}$/i.test(id) ? id : ""),
    strMediaMid,
    mediaMid: textAt("mediaMid") || strMediaMid,
    mid: textAt("mid"),
    albumMid: textAt("albumMid"),
    albumAudioId: textAt("albumAudioId"),
    copyrightId: textAt("copyrightId"),
    rid: textAt("rid"),
    musicrid: textAt("musicrid"),
  };

  const declaredTypes = Array.isArray(info.types)
    ? (info.types as unknown[]).filter((item): item is string => typeof item === "string")
    : [];
  const types = declaredTypes.includes(quality) ? declaredTypes : [...declaredTypes, quality];
  const streamTypes =
    typeof info._types === "object" && info._types !== null
      ? { ...(info._types as Record<string, unknown>) }
      : {};
  const streamKey = identifiers.hash || strMediaMid || identifiers.musicrid;
  if (!streamTypes[quality] && streamKey) streamTypes[quality] = { size: 0, hash: streamKey };

  const result = {
    ...info,
    id,
    songmid,
    name,
    singer,
    source,
    albumId,
    albumName,
    interval,
    img,
    lrc: (info.lrc as string | null | undefined) ?? null,
    otherSource: info.otherSource ?? null,
    types,
    _types: streamTypes,
    typeUrl:
      typeof info.typeUrl === "object" && info.typeUrl !== null
        ? (info.typeUrl as Record<string, unknown>)
        : {},
    meta: { ...meta, songId: identifiers.songId, albumName, albumId, picUrl: img },
  } as LxMusicInfo;

  for (const [key, value] of Object.entries(identifiers)) {
    if (value) result[key] = value;
  }
  for (const key of ["hash", "strMediaMid", "albumAudioId", "copyrightId", "rid", "musicrid"]) {
    if (identifiers[key]) result.meta[key] = identifiers[key];
  }
  return result;
};

/**
 * 构造 lx.utils，参数顺序与 lx-music 的 user_api 完全一致
 * @returns lx 工具集合
 */
const buildLxUtils = () => ({
  crypto: {
    /**
     * AES 加密，参数顺序为 (数据, 模式, 密钥, 初始向量)
     * @param buffer - 明文
     * @param mode - 模式名，如 `aes-128-cbc`
     * @param key - 密钥
     * @param iv - 初始向量
     * @returns 密文缓冲
     */
    aesEncrypt(buffer: unknown, mode: string, key: unknown, iv?: unknown): PluginBuffer {
      return aesEncrypt(toBuffer(buffer), toBuffer(key), mode, iv ? toBuffer(iv) : undefined);
    },

    /**
     * RSA 公钥运算，左补零到 128 字节且不做填充
     * @param buffer - 待加密数据
     * @param key - PEM 或 Base64 公钥
     * @returns 密文缓冲
     */
    rsaEncrypt(buffer: unknown, key: string): PluginBuffer {
      return rsaNoPadding(toBuffer(buffer), key, RSA_BLOCK_SIZE);
    },

    /**
     * 生成随机字节
     * @param size - 字节数
     * @returns 随机缓冲
     */
    randomBytes(size: number): PluginBuffer {
      return randomBytes(size);
    },

    /**
     * 计算 MD5
     * @param input - 字符串或字节
     * @returns 十六进制摘要
     */
    md5(input: string | Uint8Array): string {
      return md5(input);
    },
  },
  buffer: {
    /**
     * 由字符串或字节构造缓冲
     * @param data - 数据来源
     * @param encoding - 字符串编码
     * @returns 垫片缓冲
     */
    from(data: unknown, encoding?: string): PluginBuffer {
      if (typeof data === "string") return bufferApi.from(data, encoding);
      return toBuffer(data);
    },

    /**
     * 按编码把缓冲转成字符串
     * @param value - 缓冲或字符串
     * @param encoding - 目标编码，缺省 utf-8
     * @returns 文本
     */
    bufToString(value: unknown, encoding = "utf-8"): string {
      if (typeof value === "string") return bufferApi.from(value, "latin1").toString(encoding);
      return toBuffer(value).toString(encoding);
    },
  },
  zlib: {
    /**
     * 解压 zlib 数据
     * @param value - zlib 字节
     * @returns 解压结果
     */
    inflate: async (value: unknown): Promise<PluginBuffer> => inflate(toBuffer(value)),
    /**
     * 压缩为 zlib 数据
     * @param value - 原始数据
     * @returns 压缩结果
     */
    deflate: async (value: unknown): Promise<PluginBuffer> => deflate(toBuffer(value)),
  },
});

/**
 * 构造 lx 兼容层
 * @param deps - 宿主提供的桥接依赖
 * @returns lx 对象与初始化通知方法
 */
export const buildLxShim = (deps: LxShimDeps): LxShim => {
  let requestHandler: LxRequestHandler | null = null;
  let sourcesRegistered = false;
  let initedNotified = false;
  let updateAlerted = false;
  const initedHandlers: Array<(payload: Record<string, unknown>) => void> = [];
  // 脚本声明的音质白名单，取址时按它把宿主音质就近降级，否则会报「不支持音质」
  let declaredQualities: Record<string, string[]> = {};
  // 搜索结果按「音源:标识」缓存，取址时补齐宿主没带上的 hash / strMediaMid / rid 等字段
  const searchCache = new Map<string, Record<string, unknown>>();

  /**
   * 记住一条搜索候选，供后续取址补齐标识
   * @param source - 音源 key
   * @param candidate - 归一后的搜索候选
   */
  const rememberCandidate = (source: string, candidate: Record<string, unknown>): void => {
    const extra =
      typeof candidate.extra === "object" && candidate.extra !== null
        ? (candidate.extra as Record<string, unknown>)
        : {};
    // 归一后的候选只有宿主字段，脚本要的 hash / strMediaMid / rid 都留在 extra 里，合并后再存
    const flat = { ...extra, ...candidate };
    const keys = [flat.id, flat.songmid, flat.hash].filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
    for (const key of keys) {
      const cacheKey = `${source}:${key}`;
      searchCache.delete(cacheKey);
      searchCache.set(cacheKey, flat);
    }
    while (searchCache.size > SEARCH_CACHE_LIMIT) {
      const oldest = searchCache.keys().next().value;
      if (oldest === undefined) break;
      searchCache.delete(oldest);
    }
  };

  /**
   * 按歌曲标识取回搜索结果
   * @param source - 音源 key
   * @param musicInfo - 宿主传入的歌曲信息
   * @returns 命中的候选，未命中时为空对象
   */
  const lookupCandidate = (source: string, musicInfo: unknown): Record<string, unknown> => {
    const info = (musicInfo ?? {}) as Record<string, unknown>;
    const meta =
      typeof info.meta === "object" && info.meta !== null
        ? (info.meta as Record<string, unknown>)
        : {};
    for (const value of [info.songmid, info.id, info.songId, meta.songId, info.hash]) {
      if (typeof value !== "string" && typeof value !== "number") continue;
      const hit = searchCache.get(`${source}:${unwrapPluginTrackId(String(value))}`);
      if (hit) return hit;
    }
    return {};
  };

  /**
   * 触发脚本注册的 inited 处理器
   * @param sources - 已归一化的音源表
   */
  const notifyScriptInited = (sources: Record<string, SourceCapability>): void => {
    initedNotified = true;
    const payload = { status: true, sources, openDevTools: false };
    for (const handler of initedHandlers) handler(payload);
  };

  const lxApi: Record<string, unknown> = {
    EVENT_NAMES,
    version: "2.0.0",
    // 桌面端脚本里的 env 判断分支据此选择接口形态
    env: "desktop",

    /**
     * 发起网络请求，回调签名与 lx-music preload 对齐
     * @param url - 请求地址
     * @param options - 请求选项
     * @param callback - 回调 `(err, response, body)`
     * @returns 中止函数
     */
    request(
      url: string,
      options: Record<string, unknown> | undefined,
      callback: LxRequestCallback,
    ): () => void {
      const opts = options ?? {};
      const method = String(opts.method ?? "GET").toUpperCase();
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(
        (opts.headers as Record<string, unknown> | undefined) ?? {},
      )) {
        if (typeof value === "string") headers[key] = value;
        else if (value != null) headers[key] = String(value);
      }

      // 脚本可能传对象 body 或 form/formData，桌面端按 JSON 与 urlencode 两种方式序列化
      let body: string | undefined;
      let formContentType: string | undefined;
      const rawBody = opts.body;
      const rawForm = (opts.form ?? opts.formData) as Record<string, unknown> | undefined;
      if (rawBody != null) {
        if (typeof rawBody === "string") body = rawBody;
        else if (rawBody instanceof Uint8Array) body = new TextDecoder().decode(rawBody);
        else if (typeof ArrayBuffer !== "undefined" && rawBody instanceof ArrayBuffer) {
          body = new TextDecoder().decode(new Uint8Array(rawBody));
        } else if (typeof rawBody === "object") {
          try {
            body = JSON.stringify(rawBody);
          } catch {
            body = undefined;
          }
        }
      } else if (rawForm && typeof rawForm === "object") {
        const form = new URLSearchParams();
        for (const [field, value] of Object.entries(rawForm)) {
          if (value == null) continue;
          form.append(field, String(value));
        }
        body = form.toString();
        formContentType = "application/x-www-form-urlencoded";
      }

      const hasUserAgent = Object.keys(headers).some((key) => key.toLowerCase() === "user-agent");
      if (!hasUserAgent) headers["User-Agent"] = DEFAULT_USER_AGENT;
      const finalHeaders: Record<string, string> = formContentType
        ? { "content-type": formContentType, ...headers }
        : headers;

      let aborted = false;
      const safeCallback: LxRequestCallback = (err, response, parsed) => {
        if (aborted) return;
        try {
          callback(err, response, parsed);
        } catch (callbackError) {
          deps.warn(
            "[lx] request 回调抛出异常:",
            callbackError instanceof Error ? callbackError.message : String(callbackError),
          );
        }
      };

      const splayerRequest = deps.splayer.request as (
        target: string,
        options: Record<string, unknown>,
      ) => Promise<{ status: number; headers: Record<string, string>; body: unknown }>;

      // 未指定 responseType 时 lx 回传的是文本，脚本自己 JSON.parse；只有显式 json /
      // arraybuffer 才转换，跟着 lx 语义走才不会让脚本二次 parse 报错
      const requestedType =
        typeof opts.responseType === "string" ? opts.responseType.toLowerCase() : "text";
      const binary = requestedType === "arraybuffer" || requestedType === "buffer";

      splayerRequest(url, {
        method,
        headers: finalHeaders,
        body,
        timeout: typeof opts.timeout === "number" ? opts.timeout : undefined,
        responseType: binary ? "arraybuffer" : requestedType === "json" ? "json" : "text",
      })
        .then((response) => {
          if (aborted) return;
          const value = response.body;
          let raw: PluginBuffer;
          if (binary) {
            raw = value instanceof Uint8Array ? new PluginBuffer(value) : new PluginBuffer();
          } else if (typeof value === "string") {
            raw = bufferApi.from(value);
          } else {
            raw = bufferApi.from(value === undefined ? "" : JSON.stringify(value));
          }
          const body = binary ? raw : (value ?? "");
          safeCallback(
            null,
            {
              statusCode: response.status,
              statusMessage: response.status === 200 ? "OK" : "",
              headers: response.headers,
              bytes: raw.byteLength,
              raw,
              body,
            },
            body,
          );
        })
        .catch((error: unknown) => {
          if (aborted) return;
          safeCallback(error instanceof Error ? error : new Error(String(error)));
        });

      return () => {
        aborted = true;
      };
    },

    /**
     * 订阅 lx 事件
     * @param eventName - 事件名
     * @param handler - 处理器
     * @returns 订阅完成的 Promise
     */
    on(eventName: string, handler: (payload: unknown) => void): Promise<void> {
      if (eventName === EVENT_NAMES.request) {
        requestHandler = handler as LxRequestHandler;
        return Promise.resolve();
      }
      if (eventName === EVENT_NAMES.inited) {
        initedHandlers.push(handler as (payload: Record<string, unknown>) => void);
        return Promise.resolve();
      }
      if (eventName === EVENT_NAMES.showConfigView) {
        // 新版脚本会注册配置界面回调，宿主没有对应界面，收下即可，不能 reject
        return Promise.resolve();
      }
      return Promise.reject(new Error("The event is not supported: " + eventName));
    },

    /**
     * 向宿主发送 lx 事件
     * @param eventName - 事件名
     * @param data - 事件载荷
     * @returns 处理完成的 Promise
     */
    send(eventName: string, data: Record<string, unknown> = {}): Promise<void> {
      if (eventName === EVENT_NAMES.inited) {
        const rawSources = data.sources as Record<string, unknown> | undefined;
        if (rawSources && sourcesRegistered) {
          return Promise.reject(new Error("Script is inited"));
        }
        let normalized: Record<string, SourceCapability> = {};
        if (rawSources) {
          sourcesRegistered = true;
          const parsed = normalizeSources(rawSources);
          declaredQualities = parsed.declared;
          normalized = parsed.sources;
          deps.onSources(normalized);
        }
        notifyScriptInited(normalized);
        return Promise.resolve();
      }
      if (eventName === EVENT_NAMES.updateAlert) {
        if (updateAlerted) {
          return Promise.reject(new Error("The update alert can only be called once."));
        }
        updateAlerted = true;
        deps.onUpdateAvailable({
          log: typeof data.log === "string" ? data.log : undefined,
          updateUrl: typeof data.updateUrl === "string" ? data.updateUrl : undefined,
          version: typeof data.version === "string" ? data.version : undefined,
          updatedAt: Date.now(),
        });
        return Promise.resolve();
      }
      if (eventName === EVENT_NAMES.showConfigView) {
        // 脚本想弹出自己的配置界面，宿主暂无该界面，静默接受避免脚本收到未处理拒绝
        return Promise.resolve();
      }
      return Promise.reject(new Error("The event is not supported: " + eventName));
    },

    utils: buildLxUtils(),

    currentScriptInfo: {
      name: deps.scriptInfo?.name ?? "",
      description: deps.scriptInfo?.description ?? "",
      version: deps.scriptInfo?.version ?? "",
      author: deps.scriptInfo?.author ?? "",
      homepage: deps.scriptInfo?.homepage ?? "",
      rawScript: deps.source,
    },
  };

  // 分派器先于脚本执行装表，脚本只需 lx.on('request') 就能响应 musicUrl 调用
  deps.handlers.set("musicUrl", async (params: unknown): Promise<MusicUrlRes> => {
    if (!requestHandler) {
      throw lxError(PluginErrorCodes.NOT_READY, "lx plugin has not registered the request handler");
    }
    const request = (params ?? {}) as MusicUrlReq;
    const source = request.source ?? "";
    const quality = resolveLxQuality(request.quality, declaredQualities[source] ?? []);
    const raw = await Promise.resolve(
      requestHandler({
        source,
        action: "musicUrl",
        info: {
          type: quality,
          musicInfo: normalizeLxMusicInfo(
            request.musicInfo,
            source,
            quality,
            lookupCandidate(source, request.musicInfo),
          ),
        },
      }),
    );
    // 只回传 url，避免脚本结果里的闭包或 Proxy 在 postMessage 结构化克隆时抛错
    if (typeof raw === "string" && raw.length > 0) return { url: raw };
    if (raw && typeof raw === "object") {
      const url = (raw as Record<string, unknown>).url;
      if (typeof url === "string" && url.length > 0) return { url };
    }
    throw lxError(PluginErrorCodes.HANDLER_ERROR, "lx plugin returned invalid musicUrl result");
  });

  // 声明了 musicSearch 的音源同样走脚本的 request 处理器，脚本不用另写搜索接口
  deps.handlers.set("musicSearch", async (params: unknown): Promise<unknown> => {
    if (!requestHandler) {
      throw lxError(PluginErrorCodes.NOT_READY, "lx plugin has not registered the request handler");
    }
    const request = (params ?? {}) as {
      source?: string;
      keyword?: string;
      page?: number;
      limit?: number;
    };
    const limit = request.limit ?? 20;
    const keyword = request.keyword ?? "";
    const source = request.source ?? "";
    // 脚本里的搜索分支一律按 action === 'search' 判断，宿主动作名是 musicSearch，必须换回来
    const raw = await Promise.resolve(
      requestHandler({
        source,
        action: "search",
        info: {
          keyword,
          // 少量脚本读 info.text 而不是 info.keyword，两个都带上
          text: keyword,
          page: request.page ?? 1,
          pagesize: limit,
          limit,
        },
      }),
    );
    if (raw === undefined || raw === null) {
      throw lxError(
        PluginErrorCodes.HANDLER_ERROR,
        "lx plugin returned invalid musicSearch result",
      );
    }
    const { entries, total } = pickSearchEntries(raw);
    const list = entries.map(toSearchCandidate).filter((item) => item !== null);
    // 搜索结果是取址时最全的一份标识，先存起来供 musicUrl 补齐
    for (const candidate of list) rememberCandidate(source, candidate);
    if (list.length === 0) return { list: [], total: total ?? 0, hasMore: false };
    return {
      list,
      total: total ?? (request.page ?? 1) * limit - limit + list.length,
      hasMore: total === undefined ? entries.length >= limit : (request.page ?? 1) * limit < total,
    };
  });

  // 评论与取址共用 request 分发器；返回值由宿主按有界结构规整，不在脚本侧信任其形状
  deps.handlers.set("musicComment", async (params: unknown): Promise<unknown> => {
    if (!requestHandler) {
      throw lxError(PluginErrorCodes.NOT_READY, "lx plugin has not registered the request handler");
    }
    const request = (params ?? {}) as MusicCommentReq;
    const source = request.source ?? "";
    const raw = await Promise.resolve(
      requestHandler({
        source,
        action: "musicComment",
        info: {
          type: request.type,
          page: request.page,
          limit: request.limit,
          musicInfo: normalizeLxMusicInfo(
            request.musicInfo as unknown as MusicUrlReq["musicInfo"],
            source,
            "320k",
            lookupCandidate(source, request.musicInfo),
          ),
        },
      }),
    );
    if (raw === undefined || raw === null) {
      throw lxError(
        PluginErrorCodes.HANDLER_ERROR,
        "lx plugin returned invalid musicComment result",
      );
    }
    return raw;
  });

  return {
    lx: lxApi,
    notifyInited: (): void => {
      if (initedNotified) return;
      notifyScriptInited({});
    },
  };
};
