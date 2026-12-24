/**
 * 插件市场来源校验与脚本读取
 *
 * 对齐桌面端 3de233b / 9754fbb：市场安装与市场渠道更新只信任活跃市场索引中核对过的条目，
 * 比较插件标识时忽略大小写，拉取脚本后复核 @id、@version 与 SHA-256 摘要
 */

import type { MarketPlugin } from "@shared/types/plugin";
import { loadScript, type LoadedScript } from "./manifest";
import { fetchMarket, fetchScript } from "./net";

/** 允许 http 调试的本机地址 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** 官方市场仓库的 raw 前缀，命中时强制脚本位于 main/plugins/<id>.js */
const OFFICIAL_RAW_PREFIXES = ["/SPlayer-Dev/plugins/", "/LiuyeStudio/SPlayer-Plugins/"] as const;

/** 并发拉取按索引列表合并，不缓存已结束的请求 */
const pendingReads = new Map<string, Promise<MarketPlugin[]>>();

/**
 * 计算文本的 SHA-256 十六进制小写摘要
 * @param data - 原始文本
 * @returns 64 位十六进制摘要
 */
export const sha256Hex = async (data: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

/**
 * 校验市场条目的脚本地址与插件标识是否合法
 * @param entry - 市场索引条目
 * @returns 合法时为 true
 */
export const isValidMarketScriptUrl = (entry: MarketPlugin): boolean => {
  if (typeof entry.id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(entry.id)) {
    return false;
  }
  if (typeof entry.updateUrl !== "string" || !entry.updateUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(entry.updateUrl);
  } catch {
    return false;
  }
  const allowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname));
  if (!allowedProtocol || parsed.username || parsed.password) return false;
  if (!parsed.pathname.toLowerCase().endsWith(".js")) return false;

  if (parsed.hostname.toLowerCase() === "raw.githubusercontent.com") {
    const matchedPrefix = OFFICIAL_RAW_PREFIXES.find((prefix) =>
      parsed.pathname.toLowerCase().startsWith(prefix.toLowerCase()),
    );
    if (matchedPrefix) {
      if (parsed.search || parsed.hash) return false;
      const relative = parsed.pathname.slice(matchedPrefix.length);
      const match = /^main\/plugins\/([a-z0-9][a-z0-9._-]*)\.js$/i.exec(relative);
      if (!match) return false;
      return match[1].toLowerCase() === entry.id.toLowerCase();
    }
  }
  return true;
};

/**
 * 从指定市场索引中查找插件条目，比较标识时忽略大小写
 * @param id - 插件标识
 * @param urls - 活跃市场索引地址列表
 * @returns 仍在市场中的条目，未找到时为 undefined
 */
export const findMarketEntry = async (
  id: string,
  urls: string[],
): Promise<MarketPlugin | undefined> => {
  if (typeof id !== "string" || !id.trim()) return undefined;
  const key = urls.join("\n");
  let reading = pendingReads.get(key);
  if (!reading) {
    reading = fetchMarket(urls)
      .then((result) => {
        const errors = result.errors ?? [];
        if (urls.length > 0 && errors.length === urls.length) {
          throw new Error(errors[0]?.message || "Failed to fetch plugin market");
        }
        return result.plugins;
      })
      .finally(() => {
        pendingReads.delete(key);
      });
    pendingReads.set(key, reading);
  }
  const canonicalId = id.trim().toLowerCase();
  const matches = (await reading).filter(
    (entry) => typeof entry.id === "string" && entry.id.toLowerCase() === canonicalId,
  );
  if (matches.length > 1) throw new Error("Ambiguous marketplace plugin ID");
  return matches[0];
};

/** 已核对的市场脚本读取结果 */
export interface VerifiedMarketScript {
  /** 原始脚本文本 */
  raw: string;
  /** 解析后的清单与源码 */
  loaded: LoadedScript;
  /** 原始文本的 SHA-256 摘要 */
  digest: string;
}

/**
 * 读取并校验市场条目对应的脚本，确认其标识与版本均与索引一致
 * @param entry - 市场索引中选中的条目
 * @returns 已核对的源码、清单及本次内容摘要
 */
export const readMarketScript = async (entry: MarketPlugin): Promise<VerifiedMarketScript> => {
  if (!isValidMarketScriptUrl(entry)) {
    throw new Error("Invalid marketplace script URL");
  }
  const raw = await fetchScript(entry.updateUrl);
  const loaded = await loadScript(raw);
  if (
    loaded.manifest.id.toLowerCase() !== entry.id.toLowerCase() ||
    loaded.manifest.version !== entry.version
  ) {
    throw new Error("Marketplace version changed; refresh and try again");
  }
  return { raw, loaded, digest: await sha256Hex(raw) };
};
