/**
 * Android 本地媒体地址识别与原生 URI 归一化
 *
 * 歌曲缓存与旧私有目录下载会返回 Capacitor WebView 地址（如
 * `https://localhost/_capacitor_file_/...`），这类地址以 `https://` 开头但实质指向本机文件；
 * 统一在这里识别并还原为 ExoPlayer 可直接读取的 `file://` / `content://` 地址，
 * 避免预置窗口误判成会过期的在线源而被截断
 */

/** Capacitor 本地文件代理地址，仅承认本机回环宿主，避免把公网路径误当本机文件 */
const CAPACITOR_FILE_URL =
  /^(?:https?|capacitor):\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/_capacitor_file_(\/.*)$/i;

/** Capacitor 本地 content 代理地址 */
const CAPACITOR_CONTENT_URL =
  /^(?:https?|capacitor):\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/_capacitor_content_(\/.*)$/i;

/**
 * 把 POSIX 绝对路径按路径段百分号编码为 `file://` URI
 *
 * 保留 `/` 分隔符并编码 `#`、`?`、`%`、空格与非 ASCII 字符，
 * 防止原生 `Uri.parse` 把文件名里的 `#` 或 `?` 截断成片段或查询串
 * @param absolutePath - 以 `/` 开头的绝对文件路径
 * @returns 原生 `Uri.parse` 可无损还原的 `file://` URI
 */
const encodeFileUri = (absolutePath: string): string => {
  const encodedPath = absolutePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `file://${encodedPath}`;
};

/**
 * 从 Capacitor 本地文件代理地址中提取原始绝对路径
 * @param raw - 原始地址字符串
 * @returns 以 `/` 开头的本地绝对路径，不匹配时返回 null
 */
export const extractCapacitorFilePath = (raw: string): string | null => {
  const match = CAPACITOR_FILE_URL.exec(raw.trim());
  return match?.[1] ?? null;
};

/**
 * 从 Capacitor 本地 content 代理地址中还原原始 `content://` URI
 *
 * Capacitor 转换时把 `content:/` 替换为 `/_capacitor_content_`，保留其余 `/authority/path`
 * 与原有百分号编码，因此还原时补回 `content:/` 即可，不能二次解码
 * @param raw - 原始地址字符串
 * @returns 还原后的 `content://` URI，不匹配时返回 null
 */
export const extractCapacitorContentUri = (raw: string): string | null => {
  const match = CAPACITOR_CONTENT_URL.exec(raw.trim());
  return match?.[1] ? `content:/${match[1]}` : null;
};

/**
 * 判断地址是否指向本机音频文件
 * @param raw - 音源地址字符串
 * @returns `file://`、`content://`、绝对路径或本机 Capacitor 代理地址返回 true
 */
export const isLocalMediaUrl = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^(?:file|content):\/\//i.test(trimmed)) return true;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  return extractCapacitorFilePath(trimmed) !== null || extractCapacitorContentUri(trimmed) !== null;
};

/**
 * 把本机路径或 Capacitor 代理地址转换为 ExoPlayer 可直接打开的原生 URI
 *
 * 已是 `file://`、`content://` 或普通公网 `http(s)://` 地址时保持原样，不重复编码
 * @param raw - 渲染层音源地址
 * @returns 供原生播放器使用的 URI
 */
export const toNativeMediaUrl = (raw: string): string => {
  const trimmed = raw.trim();
  const capacitorFile = extractCapacitorFilePath(trimmed);
  if (capacitorFile !== null) return encodeFileUri(capacitorFile);
  const capacitorContent = extractCapacitorContentUri(trimmed);
  if (capacitorContent !== null) return capacitorContent;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return encodeFileUri(trimmed);
  return trimmed;
};
