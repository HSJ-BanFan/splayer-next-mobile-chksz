/**
 * 酷狗请求层
 *
 * 两种通道：公开接口直接 GET（mobilecdn / songsearch），
 * 网关接口需要设备标识、时间戳与 Android 签名，并按接口补 x-router 路由头
 */

import { httpPlugin } from "../../plugins/http";
import { PlatformRequestError, fetchText } from "../http";
import { KG_APPID, KG_CLIENTVER, KG_DFID, KG_GATEWAY_URL } from "./config";
import { cleanKgResponse, getDeviceMid, signatureAndroidParams } from "./crypto";

/** 与在线平台其他通道一致的超时时间 */
const REQUEST_TIMEOUT_MS = 20000;

/** 网关请求头里的客户端标识 */
const GATEWAY_UA = "Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi";

/** 网关响应体，错误码字段在不同接口上叫法不同 */
export interface KgBody {
  status?: number;
  error_code?: number;
  errcode?: number;
  err_code?: number;
  [key: string]: unknown;
}

/** 一次网关请求的可选项 */
export interface KgGatewayOptions {
  /** 请求方法，网关搜索与 privilege 用 POST */
  method?: "GET" | "POST";
  /** 网关地址，个别接口走 openapi 域名 */
  baseURL?: string;
  /** 查询参数，会与设备默认参数合并 */
  params?: Record<string, unknown>;
  /** 请求体，参与签名计算 */
  data?: Record<string, unknown>;
  /** 额外请求头 */
  headers?: Record<string, string>;
}

/**
 * 解析响应文本
 * @param status - HTTP 状态码
 * @param text - 原始响应文本
 * @returns 解析后的响应体
 */
const parseKgBody = (status: number, text: string): KgBody => {
  const parsed = JSON.parse(cleanKgResponse(text) || "{}") as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PlatformRequestError("酷狗接口响应不是对象", status, { text: text.slice(0, 200) });
  }
  return parsed as KgBody;
};

/**
 * 校验业务错误码
 * @param body - 响应体
 * @param status - HTTP 状态码
 * @param scene - 出错时用于说明的来源
 * @returns 校验通过的响应体
 */
const assertKgCode = (body: KgBody, status: number, scene: string): KgBody => {
  const code = body.error_code ?? body.errcode ?? body.err_code ?? 0;
  if (code !== 0 && code !== 200) {
    throw new PlatformRequestError(`酷狗${scene}返回错误码 ${code}`, status, body);
  }
  return body;
};

/**
 * 请求公开接口
 * @param url - 完整地址
 * @param headers - 额外请求头
 * @returns 校验过的响应体
 */
export const kgRequest = async <T = KgBody>(
  url: string,
  headers: Record<string, string> = {},
): Promise<T> => {
  const { status, text } = await fetchText(url, headers);
  return assertKgCode(parseKgBody(status, text), status, "接口") as T;
};

/**
 * 发起一次带签名的网关请求
 * @param path - 网关相对路径，如 `/v5/url`
 * @param options - 方法、参数、请求体与额外请求头
 * @returns 校验过的响应体
 */
export const kgGatewayRequest = async <T = KgBody>(
  path: string,
  options: KgGatewayOptions = {},
): Promise<T> => {
  const method = options.method ?? "GET";
  const baseURL = options.baseURL ?? KG_GATEWAY_URL;
  const clienttime = Math.floor(Date.now() / 1000);
  const mid = getDeviceMid();
  const serializedData = options.data ? JSON.stringify(options.data) : "";
  const params: Record<string, unknown> = {
    dfid: KG_DFID,
    mid,
    uuid: "-",
    appid: KG_APPID,
    clientver: KG_CLIENTVER,
    clienttime,
    ...(options.params ?? {}),
  };
  params.signature ??= signatureAndroidParams(params, serializedData);

  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    query.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  }

  const headers: Record<string, string> = {
    "User-Agent": GATEWAY_UA,
    dfid: KG_DFID,
    clienttime: String(clienttime),
    mid,
    "kg-rc": "1",
    "kg-thash": "5d816a0",
    "kg-rec": "1",
    "kg-rf": "B9EDA08A64250DEFFBCADDEE00F8F25F",
    ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    ...(options.headers ?? {}),
  };

  const response = await httpPlugin.request({
    url: `${baseURL}${path}?${query.toString()}`,
    method,
    headers,
    ...(method === "POST" ? { body: serializedData } : {}),
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (response.status >= 400) {
    throw new PlatformRequestError(`酷狗网关返回 ${response.status}`, response.status);
  }
  return assertKgCode(
    parseKgBody(response.status, response.body ?? ""),
    response.status,
    "网关",
  ) as T;
};
