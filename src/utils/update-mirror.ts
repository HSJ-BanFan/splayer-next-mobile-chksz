/**
 * GitHub 下载加速地址拼接
 *
 * 加速服务以「前缀 + 原始地址」的方式转发，形如
 * `https://ghfast.top/https://github.com/owner/repo/releases/download/...`，
 * 所以前缀只需要归一化成带尾部斜杠的字符串，原始地址保持不动
 */

/**
 * 判断地址中是否含有空白、控制字符或反斜杠
 * @param value - 待校验的地址
 * @returns 含有不安全字符时为 true
 */
const hasUnsafeUrlCharacter = (value: string): boolean =>
  Array.from(value).some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return char.trim() === "" || code <= 0x1f || code === 0x7f || char === "\\";
  });

/**
 * 判断更新地址是否为不含凭据、片段或控制字符的 HTTPS 地址
 * @param value - 待校验的地址
 * @returns 可交给更新请求与下载使用的 HTTPS 地址
 */
export const isHttpsUrl = (value: string): boolean => {
  if (!value || hasUnsafeUrlCharacter(value)) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
};

/**
 * 归一化单条加速地址，只接受纯 HTTPS 源
 * @param mirror - 用户填写的地址
 * @returns 带尾部斜杠的前缀，非 HTTPS 或带查询、片段、凭据时为空串
 */
export const normalizeMirror = (mirror: string): string => {
  const value = mirror.trim();
  if (!isHttpsUrl(value)) return "";
  const url = new URL(value);
  if (url.search) return "";
  const path = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  return `${url.origin}${path}`;
};

/**
 * 按加速地址顺序拼出候选地址，原始地址始终保留在末尾兜底
 * @param url - GitHub 原始地址
 * @param mirrors - 加速地址前缀列表，顺序即优先级
 * @param directFirst - 原始地址是否优先，检查更新时直连更快
 * @returns 去重后的候选地址列表
 */
export const buildMirrorUrls = (url: string, mirrors: string[], directFirst = false): string[] => {
  if (!isHttpsUrl(url)) return [];
  const forwarded = mirrors
    .map(normalizeMirror)
    .filter(Boolean)
    .map((prefix) => `${prefix}${url}`)
    .filter(isHttpsUrl);
  return [...new Set(directFirst ? [url, ...forwarded] : [...forwarded, url])];
};
