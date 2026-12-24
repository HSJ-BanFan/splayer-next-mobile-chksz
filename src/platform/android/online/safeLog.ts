/**
 * 在线平台的日志脱敏
 *
 * 上游异常常把完整 URL、Cookie 或请求体拼进 message，直接打印会把登录态写入日志，
 * 统一先遮蔽敏感键值再截断，只保留排查所需的错误摘要
 */

/** 可能承载登录态、签名或账号标识的键名 */
const SENSITIVE_KEYS = [
  "access_token",
  "refresh_token",
  "token",
  "userid",
  "user_id",
  "uid",
  "authst",
  "auth",
  "authorization",
  "cookie",
  "set-cookie",
  "music_u",
  "music_a",
  "nmtid",
  "__csrf",
  "csrf",
  "password",
  "passwd",
  "pwd",
  "session",
  "sessionid",
  "secret",
  "signature",
  "ticket",
].join("|");

/** JSON 字符串中用引号包裹的敏感字段 */
const JSON_SECRET_PATTERN = new RegExp(`("(?:${SENSITIVE_KEYS})"\\s*:\\s*")([^"]*)(")`, "gi");

/** 查询串、表单与普通键值形式的敏感字段 */
const KEY_VALUE_SECRET_PATTERN = new RegExp(
  `\\b(${SENSITIVE_KEYS})\\b(\\s*[=:]\\s*)([^&\\s;,"'}\\]]+)`,
  "gi",
);

/** Cookie、Authorization 等整行敏感请求头 */
const HEADER_SECRET_PATTERN =
  /\b(proxy-authorization|authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+/gi;

/** Bearer、Basic 认证凭据 */
const AUTH_SCHEME_PATTERN = /\b(bearer|basic)\s+[a-z0-9._~+/=-]+/gi;

/** 脱敏结果的字符上限 */
const MAX_LOG_LENGTH = 320;

/**
 * 遮蔽文本里的登录态、Token 与账号标识
 * @param text - 待打印的错误文本
 * @returns 脱敏且截断后的文本
 */
export const redactSensitiveText = (text: string): string => {
  const redacted = text
    .replace(HEADER_SECRET_PATTERN, "$1: [REDACTED]")
    .replace(AUTH_SCHEME_PATTERN, "$1 [REDACTED]")
    .replace(JSON_SECRET_PATTERN, "$1[REDACTED]$3")
    .replace(KEY_VALUE_SECRET_PATTERN, "$1$2[REDACTED]");
  return redacted.length > MAX_LOG_LENGTH
    ? `${redacted.slice(0, MAX_LOG_LENGTH - 3)}...`
    : redacted;
};

/**
 * 提取异常的可读说明并脱敏
 * @param error - 捕获到的异常
 * @returns 可安全写入日志的错误摘要
 */
export const safeErrorSummary = (error: unknown): string => {
  if (error instanceof Error) return redactSensitiveText(error.message);
  if (error && typeof error === "object" && "message" in error) {
    return redactSensitiveText(String((error as { message: unknown }).message));
  }
  return redactSensitiveText(String(error));
};
