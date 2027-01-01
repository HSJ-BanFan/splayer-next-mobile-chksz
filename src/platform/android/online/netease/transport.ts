/**
 * 请求发送层
 *
 * 真正的网络与 Cookie 由原生 HTTP 插件负责（OkHttp + 持久化 CookieJar），
 * 这里只做三件事：把明文按 weapi / eapi 加密、拼出 URL 与请求头、把响应归一化成 { status, body }
 * 注意不能使用 fetch / XHR，WebView 里的跨域会被拦
 */

import { httpPlugin } from "../../plugins/http";
import {
  ANDROID_CLIENT,
  API_DOMAIN,
  DOMAIN,
  EAPI_DOMAIN,
  ENCRYPT_RESPONSE,
  SPECIAL_STATUS_CODES,
  UA_MAP,
  type CryptoMode,
} from "./config";
import { upgradeMediaUrls } from "../normalize";
import { eapi, eapiResDecrypt, weapi } from "./crypto";
import {
  getCookies,
  getDeviceId,
  getNuid,
  nextRequestId,
  randomHex,
  randomLetters,
  syncCookieMirror,
  assertSessionOwner,
  getRequestSession,
  getCookie,
} from "./session";
import type { NeteaseResponse, RequestFn, RequestOptions } from "./types";
import { isRecord } from "./types";

/** 单次请求超时时间，网易云接口偶有慢响应，比原生插件缺省的 15 秒放宽 */
const REQUEST_TIMEOUT_MS = 20000;

/** 请求失败，字段与主进程 NeteaseRequestError 对齐 */
export class NeteaseRequestError extends Error {
  /** 业务状态码 */
  readonly status: number;
  /** 响应体（解析失败时为兜底的 { code, msg }） */
  readonly body: Record<string, unknown>;

  /**
   * @param message - 错误描述
   * @param status - 业务状态码
   * @param body - 响应体
   */
  constructor(message: string, status: number, body: Record<string, unknown>) {
    super(message);
    this.name = "NeteaseRequestError";
    this.status = status;
    this.body = body;
  }
}

/**
 * 把响应头里的 set-cookie 拆成多行
 *
 * 原生插件把同名多值用逗号连接，Expires 属性本身也含逗号，
 * 故只在逗号后紧跟 `name=` 的位置切分
 * @param raw - 响应头原始值
 * @returns set-cookie 各行
 */
const splitSetCookie = (raw: string | undefined): string[] => {
  if (!raw) {
    return [];
  }
  return raw
    .split(/,(?=\s*[A-Za-z0-9_\-.]+=)/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
};

/**
 * 组装请求侧 cookie 参数
 *
 * jar 不提供读取接口，因此以镜像为底，再补上客户端伪装字段；
 * 这些值只出现在加密体与 eapi 请求头里，不会写进 jar
 * @param extra - 需要强制覆盖的字段
 * @returns cookie 名值对
 */
const buildCookieObject = (extra?: Record<string, string>): Record<string, string> => {
  const cookies: Record<string, string> = { ...getCookies(), ...extra };
  cookies.__remember_me = "true";
  cookies.ntes_kaola_ad = "1";
  if (!cookies._ntes_nuid) {
    cookies._ntes_nuid = getNuid();
  }
  if (!cookies._ntes_nnid) {
    cookies._ntes_nnid = `${cookies._ntes_nuid},${Date.now()}`;
  }
  if (!cookies.WNMCID) {
    cookies.WNMCID = `${randomLetters(6)}.${Date.now()}.01.0`;
  }
  if (!cookies.WEVNSM) {
    cookies.WEVNSM = "1.0.0";
  }
  if (!cookies.osver) {
    cookies.osver = ANDROID_CLIENT.osver;
  }
  if (!cookies.deviceId) {
    cookies.deviceId = getDeviceId();
  }
  if (!cookies.os) {
    cookies.os = ANDROID_CLIENT.os;
  }
  if (!cookies.channel) {
    cookies.channel = ANDROID_CLIENT.channel;
  }
  if (!cookies.appver) {
    cookies.appver = ANDROID_CLIENT.appver;
  }
  if (!cookies.NMTID) {
    cookies.NMTID = `00O${randomHex(38)}`;
  }
  return cookies;
};

/**
 * 组装 eapi 请求头字段
 * @param cookie - 请求侧 cookie 参数
 * @returns 放进加密体的 header 对象
 */
const buildEapiHeader = (cookie: Record<string, string>): Record<string, string> => {
  const header: Record<string, string> = {
    osver: cookie.osver,
    deviceId: cookie.deviceId,
    os: cookie.os,
    appver: cookie.appver,
    versioncode: "140",
    mobilename: "",
    buildver: String(Date.now()).slice(0, 10),
    resolution: "1920x1080",
    __csrf: cookie.__csrf ?? "",
    channel: cookie.channel,
    requestId: nextRequestId(),
  };
  if (cookie.MUSIC_U) {
    header.MUSIC_U = cookie.MUSIC_U;
  }
  if (cookie.MUSIC_A) {
    header.MUSIC_A = cookie.MUSIC_A;
  }
  if (cookie.NMTID) {
    header.NMTID = cookie.NMTID;
  }
  return header;
};

/** 一次请求的加密结果 */
interface EncryptedRequest {
  /** 完整 URL */
  url: string;
  /** 请求体 */
  body: string;
  /** 请求头 */
  headers: Record<string, string>;
}

/**
 * 按加密方式生成 URL、请求体与请求头
 * @param uri - 接口路径，形如 /api/xxx
 * @param data - 原始请求体
 * @param mode - 加密方式
 * @param options - 请求选项（域名、UA、cookie 覆盖）
 * @returns 加密后的请求
 */
const encryptRequest = async (
  uri: string,
  data: Record<string, unknown>,
  mode: CryptoMode,
  options: RequestOptions,
): Promise<EncryptedRequest> => {
  const cookie = buildCookieObject(options.cookie);
  const payload: Record<string, unknown> = { ...data, e_r: ENCRYPT_RESPONSE };

  if (mode === "weapi") {
    const csrfToken = cookie.__csrf ?? "";
    const targetDomain = options.domain ?? DOMAIN;
    payload.csrf_token = csrfToken;
    const encrypted = await weapi(payload);
    return {
      url: `${targetDomain}/weapi/${uri.slice(5)}${csrfToken ? `?csrf_token=${encodeURIComponent(csrfToken)}` : ""}`,
      body: new URLSearchParams({ ...encrypted }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: DOMAIN,
        Referer: targetDomain === DOMAIN ? `${DOMAIN}/st/webplayer` : `${DOMAIN}/`,
        "x-music-web-os": "web3",
        "User-Agent": options.ua ?? UA_MAP.weapi.pc,
      },
    };
  }

  if (mode === "api") {
    const plain = Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, String(value ?? "")]),
    );
    return {
      url: `${options.domain ?? API_DOMAIN}${uri}`,
      body: new URLSearchParams(plain).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": options.ua ?? UA_MAP.api.android,
      },
    };
  }

  payload.header = buildEapiHeader(cookie);
  const encrypted = await eapi(uri, payload);
  const userAgent = UA_MAP.api[cookie.os as keyof typeof UA_MAP.api] ?? UA_MAP.api.iphone;
  return {
    url: `${options.domain ?? EAPI_DOMAIN}/eapi/${uri.slice(5)}`,
    body: new URLSearchParams({ ...encrypted }).toString(),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": options.ua ?? userAgent,
    },
  };
};

/**
 * 解析响应文本
 *
 * 默认是明文 JSON；配置了 e_r 或服务端强制加密时是十六进制密文，需要先解密
 * @param text - 响应文本
 * @param gzipHeader - 响应头 x-aeapi-gzip 的值
 * @returns 响应体，无法解析时为 null
 */
const parseResponse = async (
  text: string,
  gzipHeader: string | undefined,
): Promise<Record<string, unknown> | null> => {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (!/^[0-9a-fA-F]+$/.test(trimmed)) {
    return null;
  }
  return eapiResDecrypt(trimmed, gzipHeader === "true");
};

/**
 * 归一化业务状态码
 * @param body - 响应体
 * @param httpStatus - HTTP 状态码
 * @returns 业务状态码，命中特殊码时返回 200
 */
const normalizeStatus = (body: Record<string, unknown>, httpStatus: number): number => {
  const code = Number(body.code ?? httpStatus);
  if (!Number.isFinite(code) || code === 0) {
    return httpStatus;
  }
  return SPECIAL_STATUS_CODES.has(code) ? 200 : code;
};

/**
 * 发送一次网易云请求
 * @param uri - 接口路径，形如 /api/xxx
 * @param data - 请求体
 * @param options - 请求选项，加密方式缺省为 eapi
 * @returns 状态码与响应体
 */
export const request: RequestFn = async (
  uri: string,
  data: Record<string, unknown>,
  options: RequestOptions = {},
) => {
  const owner = options.sessionOwner ?? (await getRequestSession());
  assertSessionOwner(owner);
  const account = getCookie("MUSIC_U");
  const crypto = options.crypto ?? "eapi";
  const encrypted = await encryptRequest(uri, data, crypto, options);
  assertSessionOwner(owner);
  if (account !== getCookie("MUSIC_U")) throw new Error("网易云账号凭据已更新");

  let response: Awaited<ReturnType<typeof httpPlugin.request>>;
  try {
    response = await httpPlugin.request({
      url: encrypted.url,
      method: "POST",
      headers: encrypted.headers,
      body: encrypted.body,
      timeoutMs: REQUEST_TIMEOUT_MS,
      neteaseGeneration: owner.generation,
      ...(options.retry === false ? { singleSubmission: true } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new NeteaseRequestError(`网络请求失败：${message}`, 502, {
      code: 502,
      msg: `网络请求失败：${message}`,
    });
  }

  assertSessionOwner(owner);
  if (account !== getCookie("MUSIC_U")) throw new Error("网易云账号凭据已更新");
  const setCookie = splitSetCookie(response.headers["set-cookie"]);
  syncCookieMirror(setCookie, owner);
  const responseAccount = getCookie("MUSIC_U");

  const parsed = await parseResponse(response.body, response.headers["x-aeapi-gzip"]);
  assertSessionOwner(owner);
  if (responseAccount !== getCookie("MUSIC_U")) throw new Error("网易云账号凭据已更新");
  const body = parsed ? upgradeMediaUrls(parsed) : null;
  if (!body) {
    const status = response.status >= 400 ? response.status : 502;
    throw new NeteaseRequestError("平台响应解析失败", status, {
      code: status,
      msg: "平台响应解析失败",
    });
  }

  const status = normalizeStatus(body, response.status);
  const result: NeteaseResponse = { status, body, setCookie };
  if (status !== 200) {
    const msg =
      typeof body.msg === "string"
        ? body.msg
        : typeof body.message === "string"
          ? body.message
          : "";
    throw new NeteaseRequestError(`netease ${status}: ${msg}`, status, body);
  }
  return result;
};
