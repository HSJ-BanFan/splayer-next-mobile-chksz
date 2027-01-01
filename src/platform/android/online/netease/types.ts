/**
 * 网易云请求层的公共类型与入参取值工具
 *
 * 接口函数的入参来自渲染层的 Record<string, unknown>，取值时统一走这里的 helper，
 * 避免在端点实现里到处做类型断言
 */

import type { CryptoMode } from "./config";
import type { NeteaseSessionOwner } from "./session";

/** 接口入参，与主进程的 Query 等价 */
export type Query = Record<string, unknown>;

/** 请求结果，字段与主进程 RequestResponse 对齐 */
export interface NeteaseResponse {
  /** 业务状态码（一般是响应体里的 code，命中特殊码时归一化为 200） */
  status: number;
  /** 解析后的响应体 */
  body: Record<string, unknown>;
  /** 本次响应携带的 set-cookie 原始行，登录类接口要把它们回填给渲染层 */
  setCookie: string[];
}

/** 单次请求的额外选项 */
export interface RequestOptions {
  /** 加密方式，缺省为 eapi */
  crypto?: CryptoMode;
  /** 覆盖默认域名 */
  domain?: string;
  /** 覆盖默认 User-Agent */
  ua?: string;
  /** 追加到原生 cookie 之上的请求参数（仅在需要强制某些字段时使用） */
  cookie?: Record<string, string>;
  /** 写操作只提交一次，结果不明确时保留错误供调用方核对 */
  retry?: false;
  /** 上层端点捕获的请求归属，避免切换间隙把旧请求挂到新账号 */
  sessionOwner?: NeteaseSessionOwner;
}

/** 请求函数签名 */
export type RequestFn = (
  uri: string,
  data: Record<string, unknown>,
  options?: RequestOptions,
) => Promise<NeteaseResponse>;

/** 单个接口实现 */
export type NeteaseModule = (query: Query, request: RequestFn) => Promise<NeteaseResponse>;

/**
 * 判断是否为普通对象
 * @param value - 待判断的值
 * @returns 是否为可索引对象
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 取字符串参数
 * @param value - 原始值
 * @param fallback - 缺省值
 * @returns 字符串
 */
export const stringParam = (value: unknown, fallback = ""): string => {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return fallback;
  }
  return String(value);
};

/**
 * 取数字参数
 * @param value - 原始值
 * @param fallback - 缺省值
 * @returns 数字，无法解析时返回缺省值
 */
export const numberParam = (value: unknown, fallback: number): number => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * 取布尔参数，把 "false" / 0 也视为假
 * @param value - 原始值
 * @param fallback - 缺省值
 * @returns 布尔值
 */
export const booleanParam = (value: unknown, fallback: boolean): boolean => {
  if (value === undefined || value === null) {
    return fallback;
  }
  return !(value === false || value === "false" || value === 0 || value === "0");
};
