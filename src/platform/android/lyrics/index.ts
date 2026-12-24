/**
 * Android 歌词能力装配
 *
 * 网易云沿用原有逐字歌词通道；QQ 音乐与酷狗按所选曲目来源调用官方接口，
 * 其余平台仍由插件或后续波次提供
 */

import type {
  LyricMatchResponse,
  LyricMatchResult,
  LyricMatchSource,
  LyricsApi,
  LyricSearchResponse,
  LyricTextResponse,
} from "@shared/types/lyrics";
import type { Platform } from "@shared/types/platform";
import type { Track } from "@shared/types/player";
import { pickStorageDirectory } from "../core/storage-dir";
import { matchLocalLyric } from "./local";
import { fetchNeteaseLyric, matchNeteaseByQuery, searchNeteaseCandidates } from "./netease";
import { fetchOfficialLyric } from "./official";
import {
  clearManualMatch,
  forgetMatchId,
  getManualMatch,
  setManualMatch,
  setMatchId,
} from "./store";
import {
  fetchTTMLByPlatform,
  fetchTTMLContent,
  searchTTMLCandidates,
  searchTTMLContent,
} from "./ttml";

/** 统一包装失败响应 */
const failure = (error: unknown): { ok: false; error: string } => ({
  ok: false,
  error: error instanceof Error ? error.message : String(error),
});

/** 统一包装文本响应 */
const textOf = (content: string | null): LyricTextResponse => ({ ok: true, data: content });

/** 统一包装匹配响应 */
const matchOf = (data: LyricMatchResult | null): LyricMatchResponse => ({ ok: true, data });

/**
 * 按 id 取歌词
 * @param platform - 歌词来源
 * @param id - 平台歌曲 id
 * @param track - 当前曲目，官方歌词检索可使用歌名、歌手与时长
 * @returns 歌词匹配结果
 */
const resolveById = async (
  platform: Platform,
  id: string,
  track?: Track,
): Promise<LyricMatchResponse> => {
  if (platform === "kuwo" || platform === "migu") {
    return { ok: false, error: `Android 端暂不支持 ${platform} 的歌词接口，改由插件提供` };
  }
  try {
    return matchOf(
      platform === "netease"
        ? await fetchNeteaseLyric(id)
        : await fetchOfficialLyric(platform, id, track),
    );
  } catch (error) {
    return failure(error);
  }
};

/**
 * 按元数据模糊匹配歌词
 * @param platform - 歌词来源
 * @param track - 当前歌曲
 * @returns 歌词匹配结果
 */
const resolveByQuery = async (platform: Platform, track: Track): Promise<LyricMatchResponse> => {
  if (platform === "kuwo" || platform === "migu") {
    return { ok: false, error: `Android 端暂不支持 ${platform} 的歌词接口，改由插件提供` };
  }
  try {
    return matchOf(
      platform === "netease"
        ? await matchNeteaseByQuery(track)
        : await fetchOfficialLyric(platform, track.id, track),
    );
  } catch (error) {
    return failure(error);
  }
};

/**
 * 按关键词搜索候选
 * @param source - 歌词来源
 * @param keyword - 搜索关键词
 * @param track - 当前歌曲
 * @returns 候选列表
 */
const resolveCandidates = async (
  source: LyricMatchSource,
  keyword: string,
  track: Track,
): Promise<LyricSearchResponse> => {
  try {
    if (source === "netease")
      return { ok: true, data: await searchNeteaseCandidates(keyword, track) };
    if (source === "ttml") return { ok: true, data: await searchTTMLCandidates(keyword, track) };
    return { ok: true, data: [] };
  } catch (error) {
    return failure(error);
  }
};

/**
 * 组装网易云的 TTML overlay 候选 id
 * @param track - 当前歌曲
 * @param platform - 平台
 * @returns 依次尝试的 id
 */
const overlayIds = (track: Track, platform: "netease" | "qqmusic"): string[] =>
  platform === "netease"
    ? [track.extId ?? "", track.source === "netease" ? track.id : ""]
    : [track.extId ?? "", track.source === "qqmusic" ? track.id : ""];

/** Android 歌词能力实现 */
export const androidLyricsApi: LyricsApi = {
  matchById: (platform, id, track) => resolveById(platform, id, track),

  matchByQuery: (platform, track) => resolveByQuery(platform, track),

  forgetMatch: async (track, platform) => {
    forgetMatchId(track, platform);
  },

  rememberMatch: async (track, platform, id) => {
    setMatchId(track, platform, id);
  },

  searchCandidates: (platform, keyword, track) => resolveCandidates(platform, keyword, track),

  fetchTTMLById: async (id) => {
    try {
      return textOf(await fetchTTMLContent(id));
    } catch (error) {
      return failure(error);
    }
  },

  getManualMatch: async (track) => getManualMatch(track),

  setManualMatch: async (track, match) => {
    setManualMatch(track, match);
  },

  clearManualMatch: async (track) => {
    clearManualMatch(track);
  },

  fetchTTMLOverlay: async (track, platform) => {
    try {
      return textOf(await fetchTTMLByPlatform(platform, overlayIds(track, platform)));
    } catch (error) {
      return failure(error);
    }
  },

  searchTTML: async (track) => {
    try {
      return textOf(await searchTTMLContent(track));
    } catch (error) {
      return failure(error);
    }
  },

  matchLocalLyric: async (track, order) => {
    try {
      return textOf(await matchLocalLyric(track, order));
    } catch (error) {
      return failure(error);
    }
  },

  pickLyricRepoDir: async () => {
    const picked = await pickStorageDirectory();
    return picked.canceled || !picked.dir ? null : picked.dir;
  },
};
