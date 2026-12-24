/**
 * QQ 音乐响应字段收窄辅助
 */

import type { PlatformResponse } from "../http";

/** 已收窄的 JSON 对象 */
export type JsonRecord = Record<string, unknown>;

/**
 * 将未知值收窄为普通对象
 * @param value - 未知响应字段
 * @returns 非数组对象，否则空对象
 */
export const asRecord = (value: unknown): JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};

/**
 * 将未知值收窄为数组
 * @param value - 未知响应字段
 * @returns 原数组，否则空数组
 */
export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * 读取字符串或数字字段
 * @param value - 未知响应字段
 * @returns 文本，无效值转为空串
 */
export const asText = (value: unknown): string =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value))
    ? String(value)
    : "";

/**
 * 读取有效数字字段
 * @param value - 未知响应字段
 * @param fallback - 无有效数字时的默认值
 * @returns 有限数字
 */
export const asNumber = (value: unknown, fallback = 0): number => {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
};

/**
 * 读取正整数参数
 * @param value - 原始参数
 * @param fallback - 缺省值
 * @returns 至少为 1 的整数
 */
export const positiveInt = (value: unknown, fallback: number): number => {
  const result = Number(value);
  return Number.isFinite(result) && result > 0 ? Math.trunc(result) : fallback;
};

/**
 * 以 UTF-8 字节实现 Base64 编码，供官方歌词参数使用
 * @param text - 原始 UTF-8 文本
 * @returns Base64 文本
 */
export const encodeBase64 = (text: string): string => {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/**
 * 包装业务成功响应
 * @param body - 不含 code 的业务字段
 * @returns Android 平台通道响应
 */
export const qmOk = (body: JsonRecord): PlatformResponse => ({
  status: 200,
  body: { code: 200, ...body },
});

/**
 * 包装明确的业务拒绝
 * @param code - 非 200 的业务码
 * @param message - 面向调用方的错误描述
 * @param extra - 附加诊断字段
 * @returns Android 平台通道响应
 */
export const qmFail = (
  code: number,
  message: string,
  extra: JsonRecord = {},
): PlatformResponse => ({ status: 200, body: { code, message, ...extra } });
