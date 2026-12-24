/**
 * 插件媒体地址的安全边界
 *
 * 插件由第三方提供，其返回的地址会交给原生播放器或 HTTP 插件直接访问，
 * 因此只接受无凭据的公网 HTTPS 地址，避免本地文件与内网探测
 */

/** 媒体地址最大长度，避免异常超长输入进入 URL 解析与日志 */
const MAX_MEDIA_URL_LENGTH = 4096;

/** 仅允许补全协议时把 http 升为 https，其余场景必须原本就是 https */
const HTTP_SCHEME = "http:";

/** 最终允许的地址协议 */
const HTTPS_SCHEME = "https:";

/** 本地单标签与保留后缀，统一拒绝 */
const PRIVATE_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".lan",
  ".home.arpa",
];

/** IPv4 内网、环回、链路本地与保留地址段 */
const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 0x00ffffff],
  [0x0a000000, 0x0affffff],
  [0x64400000, 0x647fffff],
  [0x7f000000, 0x7fffffff],
  [0xa9fe0000, 0xa9feffff],
  [0xac100000, 0xac1fffff],
  [0xc0000000, 0xc00000ff],
  [0xc0000200, 0xc00002ff],
  [0xc0586300, 0xc05863ff],
  [0xc0a80000, 0xc0a8ffff],
  [0xc6120000, 0xc613ffff],
  [0xc6336400, 0xc63364ff],
  [0xcb007100, 0xcb0071ff],
  [0xe0000000, 0xefffffff],
  [0xf0000000, 0xffffffff],
];

/**
 * 判断 IPv4 字面量是否落入内网或保留网段
 * @param hostname - URL 解析后的主机名
 * @returns 是否不可访问
 */
const isBlockedIpv4 = (hostname: string): boolean => {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return true;
  const address = (((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0;
  return BLOCKED_IPV4_RANGES.some(([start, end]) => address >= start && address <= end);
};

/**
 * 判断 IPv6 字面量是否不属于可访问的公网单播范围
 * @param hostname - URL 解析后的主机名，可能带方括号
 * @returns 是否不可访问
 */
const isBlockedIpv6 = (hostname: string): boolean => {
  const address = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!/^[0-9a-f:.]+$/.test(address)) return true;
  const firstGroup = Number.parseInt(address.split(":")[0] || "0", 16);
  // 只允许 2000::/3 全球单播，其余环回、ULA、链路本地、组播与映射地址全部拒绝
  if (!Number.isFinite(firstGroup) || firstGroup < 0x2000 || firstGroup > 0x3fff) return true;
  // 文档段、Teredo、基准测试与 6to4 可嵌入或转发到私网，一并拒绝
  return (
    address.startsWith("2001:db8:") ||
    address.startsWith("2001:0:") ||
    address.startsWith("2001::") ||
    address.startsWith("2001:2:") ||
    address.startsWith("2002:")
  );
};

/**
 * 判断主机名是否可能指向公网
 * @param hostname - URL 解析后的主机名
 * @returns 是否为可访问的公网主机
 */
const isPublicHostname = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  if (host.includes(":")) return !isBlockedIpv6(host);
  if (/^[0-9.]+$/.test(host)) return !isBlockedIpv4(host);
  if (!host.includes(".")) return false;
  return !PRIVATE_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
};

/**
 * 校验并归一化插件返回的媒体地址
 * @param value - 插件返回的原始地址
 * @param options - allowHttpUpgrade 为 true 时仅把 http 升级为 https 再校验
 * @returns 安全的 https 地址，非法时返回 undefined
 */
export const normalizePluginMediaUrl = (
  value: unknown,
  options: { allowHttpUpgrade?: boolean } = {},
): string | undefined => {
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!raw || raw.length > MAX_MEDIA_URL_LENGTH) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol === HTTP_SCHEME && options.allowHttpUpgrade && /^http:\/\//i.test(raw)) {
    parsed = new URL(`https://${raw.slice("http://".length)}`);
  }
  if (parsed.protocol !== HTTPS_SCHEME) return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (!isPublicHostname(parsed.hostname)) return undefined;
  return parsed.href;
};
