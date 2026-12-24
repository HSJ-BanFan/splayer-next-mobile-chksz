import type { Platform } from "@shared/types/platform";
import {
  searchAlbums,
  searchArtists,
  searchPlaylists,
  searchSongs,
  type SearchResult,
} from "./index";
/** 功能解析结论中搜索路由需要的最小字段，与在线功能解析结构兼容 */
export interface SearchFeatureResolution {
  feature: "search";
  access: "available";
  platform: Platform;
  providerId: string;
  fallback: boolean;
}

/** 可路由的搜索结果类别 */
export type SearchCategory = "songs" | "albums" | "artists" | "playlists";

/** 按功能解析后的搜索结果，携带真实来源用于导航与高亮 */
export interface RoutedSearchResult<T> extends SearchResult<T> {
  resolution: SearchFeatureResolution;
}

/** 搜索路由的可选条件，显式平台优先于偏好平台 */
export interface RoutedSearchContext {
  platform?: Platform;
  preferences?: { preferredPlatform?: Platform; fallbackToNetease?: boolean };
}

/**
 * 调用指定平台的原始搜索适配器
 * @param category - 搜索类别
 * @param platform - 实际请求的官方适配器平台
 * @param keyword - 搜索关键词
 * @param offset - 结果偏移
 * @param limit - 返回数量
 * @returns 原始搜索结果
 */
const searchCategory = <T>(
  category: SearchCategory,
  platform: Platform,
  keyword: string,
  offset: number,
  limit: number,
): Promise<SearchResult<T>> => {
  if (category === "songs") {
    return searchSongs(platform, keyword, offset, limit) as Promise<SearchResult<T>>;
  }
  if (category === "albums") {
    return searchAlbums(platform, keyword, offset, limit) as Promise<SearchResult<T>>;
  }
  if (category === "artists") {
    return searchArtists(platform, keyword, offset, limit) as Promise<SearchResult<T>>;
  }
  return searchPlaylists(platform, keyword, offset, limit) as Promise<SearchResult<T>>;
};

/**
 * 按用户偏好选择搜索平台，保留独立搜索的官方结果来源
 * @param category - 搜索类别
 * @param keyword - 搜索关键词
 * @param offset - 结果偏移
 * @param limit - 返回数量
 * @param context - 可选的显式平台条件
 * @returns 搜索结果及实际解析信息
 */
export const searchWithRouting = async <T>(
  category: SearchCategory,
  keyword: string,
  offset: number,
  limit: number,
  context: RoutedSearchContext = {},
): Promise<RoutedSearchResult<T>> => {
  const platform = context.platform ?? context.preferences?.preferredPlatform ?? "netease";
  const result = await searchCategory<T>(category, platform, keyword, offset, limit);
  return {
    ...result,
    resolution: {
      feature: "search",
      access: "available",
      platform,
      providerId: `official:${platform}`,
      fallback: false,
    },
  };
};
