/**
 * 插件市场索引工具
 *
 * Android 宿主与桌面主进程共用：索引地址校验、索引文本解析、多索引并发拉取与合并
 */

import type { MarketPlugin, PluginMarketSourceError } from "@shared/types/plugin";

/** 允许 http 的 loopback 主机，便于本地起服务调试索引 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** 索引文件名，自定义索引必须指向该文件 */
const REGISTRY_FILE = "registry.json";

/** 索引里可以透传的 kind 取值 */
const MARKET_KINDS = new Set(["source", "control", "unknown"]);

/**
 * 归一化索引里的 id
 *
 * 安装时 `manifest.normalizeId` 会把 `@id` 统一小写，索引侧不同步小写就会让「已安装」对不上
 * @param raw - 索引条目里的 id
 * @returns 小写并去空白的 id
 */
const normalizeMarketId = (raw: string): string => raw.trim().toLowerCase();

/**
 * 判断是否为可用的插件索引地址
 *
 * 只接受 https（loopback 放行 http），且路径以 registry.json 结尾，避免误填脚本直链
 * @param raw - 待校验地址
 * @returns 地址是否可用
 */
export const isRegistryUrl = (raw: string): boolean => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  ) {
    return false;
  }
  return url.pathname.toLowerCase().endsWith(REGISTRY_FILE);
};

/**
 * 解析索引文本为市场条目
 *
 * 缺 id 或 updateUrl 的条目无法安装，直接丢弃；其余字段缺省时由界面兜底展示
 * @param body - 索引 JSON 文本
 * @returns 市场条目列表
 */
export const parseMarketIndex = (body: string): MarketPlugin[] => {
  const parsed = JSON.parse(body) as { plugins?: MarketPlugin[] };
  if (!Array.isArray(parsed.plugins)) return [];
  return parsed.plugins
    .filter((item) => Boolean(item?.id) && Boolean(item?.updateUrl))
    .map((item) => ({
      id: normalizeMarketId(item.id),
      name: item.name,
      author: item.author,
      version: item.version,
      description: item.description,
      homepage: item.homepage,
      updateUrl: item.updateUrl,
      ...(MARKET_KINDS.has(item.kind ?? "") ? { kind: item.kind } : {}),
    }));
};

/**
 * 合并多份索引条目，同 id 保留靠前索引里的那条
 *
 * 比较键用小写，避免大小写不一致的同一插件在界面里出现两张卡片
 * @param indexes - 按索引优先级排列的条目列表
 * @returns 去重后的市场条目
 */
export const mergeMarketIndexes = (indexes: MarketPlugin[][]): MarketPlugin[] => {
  const seen = new Set<string>();
  const merged: MarketPlugin[] = [];
  for (const plugins of indexes) {
    for (const plugin of plugins) {
      const key = plugin.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(plugin);
    }
  }
  return merged;
};

/**
 * 并发拉取多个索引并合并，单个索引失败不影响其它索引
 * @param urls - 索引地址列表，顺序即优先级
 * @param load - 单个索引的拉取实现，由各平台注入
 * @returns 合并后的条目与逐索引失败信息
 */
export const loadMarketIndexes = async (
  urls: string[],
  load: (url: string) => Promise<MarketPlugin[]>,
): Promise<{ plugins: MarketPlugin[]; errors: PluginMarketSourceError[] }> => {
  const results = await Promise.allSettled(urls.map((url) => load(url)));
  const indexes: MarketPlugin[][] = [];
  const errors: PluginMarketSourceError[] = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      indexes.push(result.value);
      return;
    }
    const reason = result.reason;
    errors.push({
      url: urls[index],
      message: reason instanceof Error ? reason.message : String(reason),
    });
  });
  return { plugins: mergeMarketIndexes(indexes), errors };
};
