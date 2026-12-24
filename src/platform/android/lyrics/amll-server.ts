/**
 * AMLL 歌词库镜像模板
 *
 * 只接受 http(s) 且包含 `%s` 的模板，旧版默认镜像与非法值统一回落到官方接口
 */

/** 旧版预填的公共镜像，用户未修改时按未配置处理 */
export const LEGACY_AMLL_DB_SERVER = "https://amlldb.bikonoo.com/%p/%s.ttml";

/**
 * 规范化 AMLL 镜像配置
 * @param value - 设置中保存的原始值
 * @returns 可用的镜像模板，使用默认或非法时为官方接口
 */
export const normalizeAmllDbServer = (value: unknown): string => {
  if (typeof value !== "string") return "";
  const server = value.trim();
  if (!server || server === LEGACY_AMLL_DB_SERVER || !server.includes("%s")) return "";
  try {
    const protocol = new URL(server).protocol;
    return protocol === "http:" || protocol === "https:" ? server : "";
  } catch {
    return "";
  }
};

/**
 * 构造镜像直取地址
 * @param server - 已规范化的镜像模板
 * @param platform - 歌词平台
 * @param id - 平台歌曲 ID
 * @returns 替换平台目录与编码后 ID 的请求地址
 */
export const buildAmllDbUrl = (
  server: string,
  platform: "netease" | "qqmusic",
  id: string,
): string => {
  const directory = platform === "netease" ? "ncm-lyrics" : "qq-lyrics";
  return server.replace("%p", directory).replace("%s", encodeURIComponent(id));
};
