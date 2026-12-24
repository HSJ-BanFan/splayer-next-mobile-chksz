/**
 * 插件网络访问
 *
 * 全部经原生 `httpPlugin` 走 OkHttp，天然绕过 WebView 的 CORS 限制；
 * 插件链路一律不携带宿主账号 cookie，响应头也会剥离 Set-Cookie，语义对齐 `electron/main/plugins/net.ts`
 */

import {
  PluginErrorCodes,
  INSTALL_URL_MAX_SIZE,
  INSTALL_URL_TIMEOUT,
} from "@shared/defaults/plugin-api";
import type {
  HostRequestOptions,
  HostRequestResult,
  MarketPlugin,
  PluginMarketSourceError,
} from "@shared/types/plugin";
import { loadMarketIndexes, parseMarketIndex } from "@shared/utils/market";
import { httpPlugin, type HttpResponse } from "../plugins/http";
import { pluginError } from "./errors";

/** 网络请求默认超时 */
const REQUEST_DEFAULT_TIMEOUT = 15_000;

/** 网络请求最大超时 */
const REQUEST_MAX_TIMEOUT = 60_000;

/** 插件二进制响应最多读取的字节数，与原生内联响应上限一致 */
const MAX_BINARY_BYTES = 8 * 1024 * 1024;

/** 带 Range 的探测请求只需少量字节，防止服务端忽略 Range 时把整首音频拉进内存 */
const RANGE_PROBE_MAX_BYTES = 4096;

/** 不得回传给插件的响应头，防止借市场索引或普通请求读取宿主账号会话 */
const CREDENTIAL_RESPONSE_HEADERS = new Set(["set-cookie", "set-cookie2"]);

/**
 * 剥离响应头中的凭据下发字段
 * @param headers - 原生桥返回的响应头
 * @returns 不含 Set-Cookie 的新对象
 */
const sanitizeResponseHeaders = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers).filter(([key]) => !CREDENTIAL_RESPONSE_HEADERS.has(key.toLowerCase())),
  );

/**
 * 解码原生返回的 base64 字节
 * @param payload - base64 文本
 * @returns 原始字节
 */
const decodeBase64Bytes = (payload: string): Uint8Array => {
  const binary = atob(payload.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

/**
 * 判断地址是否允许访问，仅允许 https 与本地 http
 * @param raw - 目标地址
 * @returns 解析后的 URL
 */
const assertAllowedUrl = (raw: string): URL => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw pluginError(PluginErrorCodes.URL_NOT_ALLOWED, `invalid url: ${raw}`);
  }
  const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);
  const allowed =
    url.protocol === "https:" || (url.protocol === "http:" && localHosts.has(url.hostname));
  if (!allowed) {
    throw pluginError(PluginErrorCodes.URL_NOT_ALLOWED, `protocol not allowed: ${url.protocol}`);
  }
  return url;
};

/**
 * 判断插件请求的地址是否允许访问
 *
 * 与安装链路不同，音源接口里仍有大量 http 直连（老接口、内网代理），桌面端同样放行，
 * 因此这里只校验协议本身，不做主机名限制
 * @param raw - 目标地址
 * @returns 解析后的 URL
 */
const assertRequestUrl = (raw: string): URL => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw pluginError(PluginErrorCodes.URL_NOT_ALLOWED, `invalid url: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw pluginError(PluginErrorCodes.URL_NOT_ALLOWED, `protocol not allowed: ${url.protocol}`);
  }
  return url;
};

/**
 * 拉取插件脚本文本，不携带宿主 cookie
 * @param url - 脚本地址
 * @returns 脚本原文
 */
export const fetchScript = async (url: string): Promise<string> => {
  const target = assertAllowedUrl(url);
  let response: HttpResponse;
  try {
    response = await httpPlugin.request({
      url: target.toString(),
      method: "GET",
      timeoutMs: INSTALL_URL_TIMEOUT,
      useCookies: false,
    });
  } catch (error) {
    throw pluginError(
      PluginErrorCodes.NETWORK_ERROR,
      `network error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw pluginError(PluginErrorCodes.NETWORK_ERROR, `HTTP ${response.status}`);
  }
  if (new TextEncoder().encode(response.body).byteLength > INSTALL_URL_MAX_SIZE) {
    throw pluginError(PluginErrorCodes.UNKNOWN, "plugin script is too large");
  }
  return response.body;
};

/**
 * 拉取单个插件市场索引
 * @param url - 索引地址
 * @returns 市场条目列表
 */
export const fetchMarketIndex = async (url: string): Promise<MarketPlugin[]> => {
  const body = await fetchScript(url);
  try {
    return parseMarketIndex(body);
  } catch {
    throw pluginError(PluginErrorCodes.NETWORK_ERROR, "invalid market index");
  }
};

/**
 * 拉取并合并多个插件市场索引，单个索引失败不影响其它索引
 * @param urls - 索引地址列表，顺序即优先级
 * @returns 合并后的条目与逐索引失败信息
 */
export const fetchMarket = (
  urls: string[],
): Promise<{ plugins: MarketPlugin[]; errors: PluginMarketSourceError[] }> =>
  loadMarketIndexes(urls, fetchMarketIndex);

/**
 * 执行插件发起的一次网络请求
 * @param url - 目标地址
 * @param options - 请求选项
 * @returns 状态码、响应头与响应体
 */
export const hostRequest = async (
  url: string,
  options: HostRequestOptions = {},
): Promise<HostRequestResult> => {
  const target = assertRequestUrl(url);
  const timeoutMs = Math.min(
    Math.max(options.timeout ?? REQUEST_DEFAULT_TIMEOUT, 1_000),
    REQUEST_MAX_TIMEOUT,
  );
  let body: string | undefined;
  if (typeof options.body === "string") {
    body = options.body;
  } else if (options.body instanceof ArrayBuffer) {
    body = new TextDecoder("utf-8").decode(new Uint8Array(options.body));
  } else if (options.body instanceof Uint8Array) {
    body = new TextDecoder("utf-8").decode(options.body);
  }

  const binary = options.responseType === "arraybuffer";
  const hasRange = Object.entries(options.headers ?? {}).some(
    ([key, value]) => key.toLowerCase() === "range" && typeof value === "string" && value.trim(),
  );

  let response: HttpResponse;
  try {
    response = await httpPlugin.request({
      url: target.toString(),
      method: options.method ?? "GET",
      headers: options.headers,
      body,
      timeoutMs,
      useCookies: false,
      ...(binary
        ? {
            responseBodyEncoding: "base64" as const,
            maxBodyBytes: hasRange ? RANGE_PROBE_MAX_BYTES : MAX_BINARY_BYTES,
          }
        : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const timeout = /timeout/i.test(message);
    throw pluginError(
      timeout ? PluginErrorCodes.REQUEST_TIMEOUT : PluginErrorCodes.NETWORK_ERROR,
      timeout ? "request timeout" : `network error: ${message}`,
    );
  }

  const result: HostRequestResult = {
    status: response.status,
    headers: sanitizeResponseHeaders(response.headers),
    body: response.body,
  };
  if (options.responseType === "json") {
    try {
      result.body = JSON.parse(response.body) as unknown;
    } catch {
      result.body = response.body;
    }
  } else if (options.responseType === "arraybuffer") {
    // 原生侧以 base64 回传真实字节，避免按 UTF-8 解码文本再编码造成二进制损坏
    result.body = decodeBase64Bytes(response.body) as unknown;
  }
  return result;
};
