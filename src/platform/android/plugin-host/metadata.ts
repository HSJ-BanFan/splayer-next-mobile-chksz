/**
 * 插件歌词 / 封面匹配
 *
 * 语义对齐 `electron/main/plugins/metadata.ts`：先定位插件的音乐信息，再调用 musicLyric / musicPic
 */

import type {
  MusicLyricRes,
  MusicPicRes,
  PluginMatchCoverArgs,
  PluginMatchLyricArgs,
} from "@shared/types/plugin";
import type { Track } from "@shared/types/player";
import { matchOnlineLyric } from "../lyrics/online-fallback";
import { callOn, type PluginRuntime } from "./runtime";

/** 平台源到插件音源的映射 */
const PLATFORM_TO_PLUGIN_SOURCE: Record<string, string> = {
  netease: "wy",
  qqmusic: "tx",
  kugou: "kg",
};

/** 脚本返回的搜索候选 */
interface SearchCandidate {
  id?: string;
  name?: string;
  singer?: string;
  album?: string;
  durationMs?: number;
  cover?: string;
  extra?: Record<string, unknown>;
}

/** 归一化后的候选项 */
interface LyricCandidate {
  name: string;
  artist: string;
  album?: string;
  /** 毫秒 */
  duration?: number;
  extra: SearchCandidate;
}

/** 归一化文本用于比较 */
const normalize = (text: string | undefined | null): string => {
  if (!text) return "";
  return text.toLowerCase().replace(/[、&;，,/|()·・\s\-_'"‘’“”`~!?？！.。]+/g, "");
};

/**
 * 双向 includes 命中
 * @param left - 左侧文本
 * @param right - 右侧文本
 * @returns 任一方包含另一方时为 true
 */
const bothContains = (left: string, right: string): boolean =>
  left.length > 0 && right.length > 0 && (left.includes(right) || right.includes(left));

/**
 * 拆分候选歌手文本
 * @param text - 歌手文本
 * @returns 归一化后的歌手列表
 */
const splitArtists = (text: string | undefined | null): string[] =>
  (text ?? "")
    .split(/[、&;，,/|·・]+/g)
    .map(normalize)
    .filter(Boolean);

/**
 * Track 全部歌手归一化
 * @param track - 目标曲目
 * @returns 归一化后的歌手名
 */
const normalizeTrackArtists = (track: Track): string[] =>
  (track.artists ?? []).map((artist) => normalize(artist.name)).filter(Boolean);

/**
 * 判断候选歌手与曲目歌手是否匹配
 * @param candidateArtist - 候选歌手文本
 * @param trackArtists - 归一化后的曲目歌手
 * @returns 全等与包含命中状态
 */
const artistMatches = (
  candidateArtist: string | undefined | null,
  trackArtists: readonly string[],
): { exact: boolean; contains: boolean } => {
  if (trackArtists.length === 0) return { exact: false, contains: false };
  const candFull = normalize(candidateArtist);
  const candParts = splitArtists(candidateArtist);
  if (!candFull) return { exact: false, contains: false };
  const exact = trackArtists.some(
    (artist) => candFull === artist || candParts.some((part) => part === artist),
  );
  if (exact) return { exact: true, contains: false };
  const contains = trackArtists.some(
    (artist) =>
      artist.length >= 2 &&
      (bothContains(candFull, artist) || candParts.some((part) => bothContains(part, artist))),
  );
  return { exact: false, contains };
};

/**
 * 时长是否在容差内
 * @param leftMs - 左侧时长（毫秒）
 * @param rightMs - 右侧时长（毫秒）
 * @param tolMs - 容差（毫秒）
 * @returns 是否接近
 */
const durationClose = (leftMs?: number, rightMs?: number, tolMs = 5000): boolean => {
  if (!leftMs || !rightMs) return false;
  return Math.abs(leftMs - rightMs) <= tolMs;
};

/**
 * 时长差是否大到能确认「不是同一首」
 * @param leftMs - 左侧时长（毫秒）
 * @param rightMs - 右侧时长（毫秒）
 * @param tolMs - 容差（毫秒）
 * @returns 是否差距过大
 */
const durationFar = (leftMs?: number, rightMs?: number, tolMs = 20000): boolean => {
  if (!leftMs || !rightMs) return false;
  return Math.abs(leftMs - rightMs) > tolMs;
};

/** 子串命中时短串占长串的最低长度比，过低视为巧合 */
const NAME_CONTAIN_MIN_RATIO = 0.34;

/**
 * 从候选中挑选最匹配的一条
 *
 * 硬性条件（不满足直接跳过）：
 *  - name 全等，或双向 includes 且短串占长串比例 ≥ NAME_CONTAIN_MIN_RATIO
 *  - 双方都给了 duration 时，差距不能超过 20s
 *  - track 有 artist 时，候选必须命中至少一个 artist，避免同名异歌手误匹配
 *
 * 打分规则（分数越高越优先）：
 *  - name 全等：+10；name 子串命中：+4
 *  - artist 全等：+5；artist 双向 includes：+2
 *  - album 全等（且 track 有 album）：+2
 *  - duration 接近（±5s）：+3
 * @param candidates - 候选列表
 * @param track - 目标曲目
 * @returns 最佳候选，无匹配时为 null
 */
const pickBestCandidate = (candidates: SearchCandidate[], track: Track): SearchCandidate | null => {
  const trackName = normalize(track.title);
  const trackArtists = normalizeTrackArtists(track);
  const trackAlbum = normalize(track.album?.name);
  const trackDuration = track.duration;

  let best: LyricCandidate | null = null;
  let bestScore = 0;

  for (const candidate of candidates) {
    if (!candidate?.name) continue;
    const entry: LyricCandidate = {
      name: candidate.name,
      artist: candidate.singer ?? "",
      album: candidate.album,
      duration: candidate.durationMs,
      extra: candidate,
    };
    const candName = normalize(entry.name);
    const candAlbum = normalize(entry.album);

    const nameExact = candName.length > 0 && candName === trackName;
    if (!nameExact) {
      if (!bothContains(candName, trackName)) continue;
      const longer = Math.max(candName.length, trackName.length);
      const shorter = Math.min(candName.length, trackName.length);
      if (shorter / longer < NAME_CONTAIN_MIN_RATIO) continue;
    }

    if (durationFar(entry.duration, trackDuration)) continue;

    const artist = artistMatches(entry.artist, trackArtists);
    if (trackArtists.length > 0 && !artist.exact && !artist.contains) continue;
    // 置信度地板：name 仅子串命中时必须有 artist 或时长佐证，否则视为巧合 substring 丢弃
    if (
      !nameExact &&
      !artist.exact &&
      !artist.contains &&
      !durationClose(entry.duration, trackDuration)
    ) {
      continue;
    }

    let score = nameExact ? 10 : 4;
    if (artist.exact) score += 5;
    else if (artist.contains) score += 2;
    if (trackAlbum && candAlbum === trackAlbum) score += 2;
    if (durationClose(entry.duration, trackDuration)) score += 3;

    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }

  return best?.extra ?? null;
};

/**
 * 定位插件可用的音乐信息
 * @param runtime - 插件运行时
 * @param source - 音源标识
 * @param track - 目标曲目
 * @returns 音乐信息，无法定位时为 null
 */
const findMusicInfo = async (
  runtime: PluginRuntime,
  source: string,
  track: Track,
): Promise<Record<string, unknown> | null> => {
  if (track.source === "plugin") {
    const info = track.plugin;
    if (info && info.pluginId === runtime.manifest.id && info.source === source) {
      return info.musicInfo as unknown as Record<string, unknown>;
    }
    return null;
  }

  if (PLATFORM_TO_PLUGIN_SOURCE[track.source] === source && track.id) {
    const singer = (track.artists ?? []).map((artist) => artist.name).join("/");
    return {
      songmid: track.id,
      id: track.id,
      name: track.title,
      singer,
      album: track.album?.name,
      durationMs: track.duration,
    };
  }

  const keyword = `${track.title} ${(track.artists ?? []).map((artist) => artist.name).join(" ")}`
    .trim()
    .slice(0, 200);
  if (!keyword) return null;

  const result = (await callOn(runtime, "musicSearch", { source, keyword })) as
    { list?: SearchCandidate[] } | undefined;
  const candidates = Array.isArray(result?.list) ? result.list : [];
  const best = pickBestCandidate(candidates, track);
  if (!best) return null;
  return best.extra ?? (best as unknown as Record<string, unknown>);
};

/**
 * 匹配插件歌词
 *
 * 插件未声明歌词动作、匹配失败或没取到词时，改由宿主的在线匹配兜底
 * @param args - 匹配参数
 * @param runtime - 插件运行时
 * @returns 匹配结果
 */
export const matchPluginLyric = async (
  args: PluginMatchLyricArgs,
  runtime: PluginRuntime,
): Promise<{ ok: boolean; data?: MusicLyricRes; error?: string }> => {
  if (runtime.status.state !== "ready") {
    return { ok: false, error: "plugin not ready" };
  }

  const capability = runtime.sources[args.source];
  const supported = capability?.actions.includes("musicLyric") ?? false;
  if (supported) {
    try {
      const musicInfo = await findMusicInfo(runtime, args.source, args.track);
      if (musicInfo) {
        const lyric = (await callOn(runtime, "musicLyric", {
          source: args.source,
          musicInfo,
        })) as MusicLyricRes | undefined;
        const content = lyric?.lyric || lyric?.awlyric;
        if (lyric && content) {
          return {
            ok: true,
            data: {
              ...lyric,
              lyric: lyric.lyric || lyric.awlyric || "",
            },
          };
        }
      }
    } catch (error) {
      console.warn(
        "[plugins] matchLyric failed",
        runtime.manifest.id,
        args.source,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  try {
    const fallback = await matchOnlineLyric(args.track);
    if (!fallback) return { ok: false, error: "no matching music info" };
    return { ok: true, data: fallback };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * 匹配插件封面
 * @param args - 匹配参数
 * @param runtime - 插件运行时
 * @returns 匹配结果
 */
export const matchPluginCover = async (
  args: PluginMatchCoverArgs,
  runtime: PluginRuntime,
): Promise<{ ok: boolean; data?: MusicPicRes; error?: string }> => {
  if (runtime.status.state !== "ready") {
    return { ok: false, error: "plugin not ready" };
  }

  try {
    const musicInfo = await findMusicInfo(runtime, args.source, args.track);
    if (!musicInfo) return { ok: false, error: "no matching music info" };

    const pic = (await callOn(runtime, "musicPic", {
      source: args.source,
      musicInfo,
    })) as MusicPicRes | undefined;
    if (!pic?.url) return { ok: false, error: "no cover returned" };
    return { ok: true, data: pic };
  } catch (error) {
    console.warn(
      "[plugins] matchCover failed",
      runtime.manifest.id,
      args.source,
      error instanceof Error ? error.message : String(error),
    );
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};
