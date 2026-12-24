/**
 * AMLL TTML 歌词库
 *
 * 语义对齐桌面端 `electron/main/apis/common/lyric/ttml.ts`：按平台 id 直取，
 * 或按歌名搜索后本地比对。失败一律返回 null，不把网络问题当作「无歌词」抛给上层
 */

import type { LyricSearchCandidate } from "@shared/types/lyrics";
import type { Track } from "@shared/types/player";
import { getConfigValue } from "../core/settings-store";
import { requestJson, requestText } from "../plugins/http";
import { buildAmllDbUrl, normalizeAmllDbServer } from "./amll-server";
import {
  getCandidateTags,
  getTTMLSearchText,
  normalize,
  pickBestCandidate,
  type LyricCandidate,
} from "./match";

/** 官方 API 根地址 */
const OFFICIAL_API = "https://api.amll.dev/v1/lyrics";

/** 单次请求超时 */
const TIMEOUT_MS = 8000;

/** 搜索单页条数 */
const SEARCH_PAGE_SIZE = "50";

/** 搜索接口单条结果中用到的字段 */
interface AmllSong {
  id?: number;
  musicNames?: string[];
  artistNames?: string[];
  albumNames?: string[];
}

/**
 * 请求官方 API
 * @param path - 接口路径与查询参数
 * @returns 响应中的 data，失败时为 null
 */
const requestData = async <T>(path: string): Promise<T | null> => {
  try {
    const body = await requestJson<{ data?: T }>({
      url: `${OFFICIAL_API}/${path}`,
      timeoutMs: TIMEOUT_MS,
    });
    return body?.data ?? null;
  } catch (error) {
    console.warn(`[lyrics] TTML 请求失败 ${path}`, error);
    return null;
  }
};

/**
 * 读取在线 TTML 开关
 * @returns 是否允许请求在线 TTML 歌词
 */
const isOnlineTtmlEnabled = (): boolean => getConfigValue("lyric.enableOnlineTTMLLyric") === true;

/**
 * 按平台 ID 从已配置镜像取 TTML
 * @param platform - 歌词平台
 * @param id - 平台歌曲 ID
 * @returns TTML 文本，未配置、请求失败或为空时为 null
 */
const fetchMirrorContent = async (
  platform: "netease" | "qqmusic",
  id: string,
): Promise<string | null> => {
  const server = normalizeAmllDbServer(getConfigValue("lyric.amllDbServer"));
  if (!server) return null;
  const url = buildAmllDbUrl(server, platform, id);
  try {
    const content = (await requestText({ url, timeoutMs: TIMEOUT_MS })).trim();
    return content || null;
  } catch (error) {
    console.warn("[lyrics] TTML 镜像请求失败", error);
    return null;
  }
};

/**
 * 按 AMLL 条目 id 取 TTML 文本
 * @param id - AMLL 条目 id
 * @returns TTML 文本，不存在时为 null
 */
export const fetchTTMLContent = async (id: string): Promise<string | null> => {
  if (!isOnlineTtmlEnabled()) return null;
  const data = await requestData<{ lyrics?: string }>(`get?id=${encodeURIComponent(id)}`);
  const content = data?.lyrics?.trim();
  return content ? content : null;
};

/**
 * 把 AMLL 搜索结果展平成候选
 *
 * 一个条目可能带多个歌名，逐个展开后再交由本地比对
 * @param items - 搜索返回的条目
 * @returns 候选列表
 */
const toCandidates = (items: AmllSong[]): LyricCandidate<string>[] =>
  items.flatMap((item) =>
    (item.musicNames ?? []).map((name) => ({
      name,
      artist: (item.artistNames ?? []).join("&"),
      ...(item.albumNames?.[0] ? { album: item.albumNames[0] } : {}),
      extra: String(item.id ?? ""),
    })),
  );

/**
 * 按关键词搜索 TTML 歌词候选
 * @param keyword - 搜索关键词
 * @param track - 当前歌曲，用于评分
 * @returns 候选列表，搜索失败时为空数组
 */
export const searchTTMLCandidates = async (
  keyword: string,
  track: Track,
): Promise<LyricSearchCandidate[]> => {
  if (!isOnlineTtmlEnabled()) return [];
  const query = new URLSearchParams({
    q: getTTMLSearchText(keyword, track),
    pageSize: SEARCH_PAGE_SIZE,
  });
  const data = await requestData<{ items?: AmllSong[] }>(`search?${query}`);
  const items = Array.isArray(data?.items) ? data.items : [];
  const title = normalize(track.title);
  // 同一条目有多个歌名时只展示与当前歌曲一致的那个，避免候选列表出现重复条目
  const picked = items.flatMap((item) => {
    const names = item.musicNames ?? [];
    const name = names.find((entry) => normalize(entry) === title) ?? names[0];
    if (!name || item.id === undefined) return [];
    return [
      {
        name,
        artist: (item.artistNames ?? []).join(" / "),
        ...(item.albumNames?.[0] ? { album: item.albumNames[0] } : {}),
        extra: String(item.id),
      } satisfies LyricCandidate<string>,
    ];
  });
  const best = pickBestCandidate(picked, track);

  return picked.map((candidate) => ({
    platform: "ttml" as const,
    id: candidate.extra,
    name: candidate.name,
    artist: candidate.artist,
    ...(candidate.album ? { album: candidate.album } : {}),
    tags: getCandidateTags(candidate, track),
    best: best?.extra === candidate.extra,
    autoMatched: false,
  }));
};

/**
 * 按歌曲元数据搜索 TTML 并取回文本
 * @param track - 当前歌曲
 * @returns TTML 文本，未匹配时为 null
 */
export const searchTTMLContent = async (track: Track): Promise<string | null> => {
  if (!isOnlineTtmlEnabled() || !track.title) return null;
  const query = new URLSearchParams({ musicName: track.title, pageSize: SEARCH_PAGE_SIZE });
  const data = await requestData<{ items?: AmllSong[] }>(`search?${query}`);
  const items = Array.isArray(data?.items) ? data.items : [];
  const best = pickBestCandidate(toCandidates(items), track);
  return best ? await fetchTTMLContent(best.extra) : null;
};

/**
 * 按平台 id 取 TTML 文本
 * @param platform - 歌词平台
 * @param ids - 候选 id 列表，依次尝试
 * @returns TTML 文本，全部未命中时为 null
 */
export const fetchTTMLByPlatform = async (
  platform: "netease" | "qqmusic",
  ids: readonly string[],
): Promise<string | null> => {
  if (!isOnlineTtmlEnabled()) return null;
  const mirror = normalizeAmllDbServer(getConfigValue("lyric.amllDbServer"));
  const param = platform === "netease" ? "ncmMusicId" : "qqMusicId";
  for (const id of ids) {
    if (!id) continue;
    if (mirror) {
      const content = await fetchMirrorContent(platform, id);
      if (content) return content;
      continue;
    }
    const data = await requestData<{ lyrics?: string }>(`get?${param}=${encodeURIComponent(id)}`);
    const content = data?.lyrics?.trim();
    if (content) return content;
  }
  return null;
};
