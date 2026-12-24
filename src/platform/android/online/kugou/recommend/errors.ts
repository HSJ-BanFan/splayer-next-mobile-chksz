/**
 * 酷狗个性化推荐接口的错误分类
 *
 * 只映射能由 HTTP 状态、本地信封或公开码表证实的失败，
 * 其余上游业务错误统一归为 upstreamRejected，不猜测具体含义
 */

import { PlatformRequestError } from "../../http";

/** 推荐接口的失败类别 */
export type KugouRecommendationErrorKind =
  | "sessionMissing"
  | "authExpired"
  | "riskControl"
  | "rateLimited"
  | "network"
  | "upstreamRejected"
  | "invalidResponse"
  | "unsupported";

/** 推荐接口失败的统一描述 */
export interface KugouRecommendationFailure {
  ok: false;
  kind: KugouRecommendationErrorKind;
  message: string;
  loginRequired: boolean;
  status?: number;
  code?: number;
}

/** 推荐适配层主动抛出的已分类错误 */
export class KugouRecommendationError extends Error {
  readonly kind: KugouRecommendationErrorKind;
  readonly status?: number;
  readonly code?: number;
  readonly loginRequired: boolean;

  /**
   * @param kind - 失败类别
   * @param message - 面向用户或日志的描述
   * @param detail - 可选的 HTTP 状态与上游错误码
   */
  constructor(
    kind: KugouRecommendationErrorKind,
    message: string,
    detail: { status?: number; code?: number } = {},
  ) {
    super(message);
    this.name = "KugouRecommendationError";
    this.kind = kind;
    this.loginRequired = kind === "sessionMissing" || kind === "authExpired";
    this.status = detail.status;
    this.code = detail.code;
  }
}

/** 酷狗码表中明确表示登录信息失效的错误码 */
const AUTH_EXPIRED_CODES = new Set([20017, 20018]);

/** 酷狗码表中明确表示需要通过验证的全局风控错误码 */
const RISK_CONTROL_CODE = 20028;

/**
 * 读取响应体里的业务错误码
 * @param body - 上游响应体
 * @returns 非零的有限错误码，未找到时为 undefined
 */
const readUpstreamCode = (body: Record<string, unknown>): number | undefined => {
  for (const key of ["error_code", "errcode", "err_code"]) {
    const raw = body[key];
    if (raw === undefined || raw === null || raw === "") continue;
    const code = Number(raw);
    if (Number.isFinite(code) && code !== 0) return code;
  }
  return undefined;
};

/**
 * 把请求层抛出的异常归类为稳定的失败描述
 * @param error - 请求层、响应解析或适配层抛出的异常
 * @returns 包含类别、提示、是否需要重新登录与可选状态码的结果
 */
export const classifyKugouRecommendError = (error: unknown): KugouRecommendationFailure => {
  if (error instanceof KugouRecommendationError) {
    return {
      ok: false,
      kind: error.kind,
      message: error.message,
      loginRequired: error.loginRequired,
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.code !== undefined ? { code: error.code } : {}),
    };
  }
  if (error instanceof PlatformRequestError) {
    const code = readUpstreamCode(error.body ?? {});
    const status = error.status;
    const base = {
      ok: false as const,
      message: error.message || "酷狗接口请求失败",
      status,
      ...(code !== undefined ? { code } : {}),
    };
    if (code !== undefined && AUTH_EXPIRED_CODES.has(code)) {
      return { ...base, kind: "authExpired", loginRequired: true };
    }
    if (code === RISK_CONTROL_CODE) {
      return { ...base, kind: "riskControl", loginRequired: false };
    }
    if (status === 401 || status === 403) {
      return { ...base, kind: "authExpired", loginRequired: true };
    }
    if (status === 429) {
      return { ...base, kind: "rateLimited", loginRequired: false };
    }
    if (status === 0) {
      return { ...base, kind: "network", loginRequired: false };
    }
    if (error.message.includes("响应不是对象") || error.message.includes("合法 JSON")) {
      return { ...base, kind: "invalidResponse", loginRequired: false };
    }
    return { ...base, kind: "upstreamRejected", loginRequired: false };
  }
  if (error instanceof SyntaxError) {
    return {
      ok: false,
      kind: "invalidResponse",
      message: "酷狗接口响应不是合法 JSON",
      loginRequired: false,
    };
  }
  if (error instanceof Error) {
    return { ok: false, kind: "network", message: error.message, loginRequired: false };
  }
  return { ok: false, kind: "network", message: String(error), loginRequired: false };
};
