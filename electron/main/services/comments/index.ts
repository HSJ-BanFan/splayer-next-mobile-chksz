import { callNetease } from "@main/apis/netease";
import { callQQMusic } from "@main/apis/qqmusic";
import { callKugou } from "@main/apis/kugou";
import type { KGSong } from "@shared/types/platform/kugou";
import { pickBestCandidate, type LyricCandidate } from "@main/apis/common/lyric/utils";
import { pluginRegistry, type PluginRuntime } from "@main/plugins/registry";
import { callMusicComment, callMusicSearch } from "@main/plugins/router";
import { pluginLog } from "@main/utils/logger";
import type {
  CommentSource,
  MusicCommentPage,
  MusicCommentQuery,
  MusicCommentRepliesPage,
  MusicCommentRepliesQuery,
} from "@shared/types/comment";
import type { MusicSearchCandidate } from "@shared/types/plugin";
import type { Track } from "@shared/types/player";
import { resolveCommentTrackPlatform } from "@shared/utils/comment";
import {
  buildCommentSources,
  normalizeNeteaseCommentPage,
  normalizeNeteaseCommentReplies,
  normalizeKugouCommentPage,
  normalizeQQMusicCommentPage,
  type KugouCommentBody,
  type QQMusicCommentBody,
} from "./data";

const NETEASE_SOURCE_ID = "builtin:netease";
const QQMUSIC_SOURCE_ID = "builtin:qqmusic";
const KUGOU_SOURCE_ID = "builtin:kugou";
const NETEASE_RESOURCE_TYPE = "R_SO_4_";

const PLATFORM_TO_PLUGIN_SOURCE: Record<string, string> = {
  netease: "wy",
  qqmusic: "tx",
  kugou: "kg",
};

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

interface ParsedPluginSource {
  pluginId: string;
  source: string;
}

/**
 * 拆分评论源中的插件和音源标识
 * @param sourceId - 评论来源标识
 * @returns 有效插件来源，无效时为 null
 */
const parsePluginSource = (sourceId: string): ParsedPluginSource | null => {
  if (!sourceId.startsWith("plugin:")) return null;
  const rest = sourceId.slice("plugin:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  return {
    pluginId: rest.slice(0, sep),
    source: rest.slice(sep + 1),
  };
};

/**
 * 组合歌曲与歌手用于同曲匹配
 * @param track - 当前曲目
 * @returns 搜索关键词
 */
const toKeyword = (track: Track): string =>
  `${track.title} ${track.artists.map((artist) => artist.name).join(" ")}`.trim();

/**
 * 把同平台曲目转成插件请求候选
 * @param track - 当前曲目
 * @returns 插件可接收的歌曲信息
 */
const toPluginCandidate = (track: Track): MusicSearchCandidate => ({
  id: track.id,
  name: track.title,
  singer: track.artists.map((artist) => artist.name).join("/"),
  album: track.album?.name,
  durationMs: track.duration,
});

/**
 * 在插件音源中匹配同一曲目
 * @param rt - 可用插件运行时
 * @param source - 插件音源键
 * @param track - 当前曲目
 * @returns 匹配的候选，无法确认时为 null
 */
const findPluginMatch = async (
  rt: PluginRuntime,
  source: string,
  track: Track,
): Promise<MusicSearchCandidate | null> => {
  if (PLATFORM_TO_PLUGIN_SOURCE[track.source] === source && track.id)
    return toPluginCandidate(track);
  const keyword = toKeyword(track);
  if (!keyword) return null;
  const res = await callMusicSearch(rt, { source, keyword, limit: 20 });
  const list = res?.list ?? [];
  const candidates: LyricCandidate<MusicSearchCandidate>[] = list.map((item) => ({
    name: item.name,
    artist: item.singer ?? "",
    album: item.album,
    duration: item.durationMs,
    extra: item,
  }));
  return pickBestCandidate(candidates, track)?.extra ?? null;
};

/**
 * 读取网易云曲目 ID 或沿用未知来源的同曲搜索
 * @param track - 当前曲目
 * @returns 匹配的网易云 ID
 */
const findNeteaseId = async (track: Track): Promise<string | null> => {
  if (track.source === "netease" && track.id) return track.id;
  const keyword = toKeyword(track);
  if (!keyword) return null;
  const { status, body } = await callNetease("search", {
    keywords: keyword,
    type: 1,
    limit: 20,
  });
  if (status !== 200) return null;
  const songs = body.result?.songs ?? [];
  const candidates: LyricCandidate<{ id: string }>[] = songs.map(
    (song: {
      id: string | number;
      name?: string;
      artists?: { name: string }[];
      album?: { name?: string };
      duration?: number;
    }) => ({
      name: song.name ?? "",
      artist: (song.artists ?? []).map((artist) => artist.name).join(" / "),
      album: song.album?.name,
      duration: song.duration,
      extra: { id: String(song.id) },
    }),
  );
  return pickBestCandidate(candidates, track)?.extra.id ?? null;
};

/**
 * 将评论业务失败保留为错误
 * @param body - 平台业务响应
 */
const checkCommentResponse = (body: { code: number; message?: string; msg?: string }): void => {
  if (body.code !== 200) {
    throw new Error(body.message || body.msg || `NCM 评论请求失败 (${body.code})`);
  }
};

/**
 * 按排序及服务端游标读取网易云评论
 * @param args - 评论查询
 * @returns 歌曲评论分页
 */
const getNeteaseComments = async (args: MusicCommentQuery): Promise<MusicCommentPage> => {
  const id = await findNeteaseId(args.track);
  if (!id) return { list: [], total: 0, page: args.page, limit: args.limit, hasMore: false };

  const { body } = await callNetease("comment_music", {
    id,
    type: NETEASE_RESOURCE_TYPE,
    sortType: args.sort === "new" ? 3 : args.sort === "hot" ? 2 : 99,
    pageNo: args.page,
    pageSize: args.limit,
    cursor: args.cursor || "-1",
  });
  checkCommentResponse(body);
  return normalizeNeteaseCommentPage(body, `${NETEASE_RESOURCE_TYPE}${id}`, args.page, args.limit);
};

/**
 * 优先读取评论实际线程下的楼层
 * @param args - 父评论、线程与游标
 * @returns 楼层回复分页
 */
const getNeteaseCommentReplies = async (
  args: MusicCommentRepliesQuery,
): Promise<MusicCommentRepliesPage> => {
  const id = /^R_SO_4_(\d+)$/.exec(args.threadId ?? "")?.[1] ?? (await findNeteaseId(args.track));
  if (!id || !args.commentId) return { list: [], total: 0, hasMore: false };

  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(args.limit) || DEFAULT_LIMIT)));
  const cursorNum = Number(args.cursor);
  const { body } = await callNetease("comment_floor", {
    id,
    type: NETEASE_RESOURCE_TYPE,
    parentCommentId: args.commentId,
    time: Number.isFinite(cursorNum) && cursorNum > 0 ? cursorNum : -1,
    limit,
  });
  checkCommentResponse(body);
  return normalizeNeteaseCommentReplies(body);
};

/**
 * 读取 QQ 曲目 ID 或匹配未知来源曲目
 * @param track - 当前曲目
 * @returns 匹配的 QQ 曲目 ID
 */
const findQQMusicId = async (track: Track): Promise<string | null> => {
  if (track.source === "qqmusic") {
    return track.extId || (/^\d+$/.test(track.id) ? track.id : null);
  }
  const keyword = toKeyword(track);
  if (!keyword) return null;
  const body = await callQQMusic("search", { keywords: keyword, type: 0, page: 1, limit: 20 });
  const candidates: LyricCandidate<{ id: string }>[] = (body.songs ?? []).map(
    (song: { id?: string; name?: string; artist?: string; album?: string; duration?: number }) => ({
      name: song.name ?? "",
      artist: song.artist ?? "",
      album: song.album,
      duration: song.duration,
      extra: { id: song.id ?? "" },
    }),
  );
  return pickBestCandidate(candidates, track)?.extra.id || null;
};

/**
 * 映射热门或最新排序到 QQ 评论接口
 * @param args - 评论查询
 * @returns QQ 评论分页
 */
const getQQMusicComments = async (args: MusicCommentQuery): Promise<MusicCommentPage> => {
  const id = await findQQMusicId(args.track);
  if (!id) return { list: [], total: 0, page: args.page, limit: args.limit, hasMore: false };
  const body = await callQQMusic("comment", {
    id,
    type: args.sort === "new" ? "new" : "hot",
    page: args.page,
    limit: args.limit,
    cursor: args.cursor,
  });
  return normalizeQQMusicCommentPage(body as QQMusicCommentBody, args.page, args.limit);
};

/**
 * 读取酷狗资源 ID 或匹配未知来源曲目
 * @param track - 当前曲目
 * @returns 匹配的酷狗资源 ID
 */
const findKugouId = async (track: Track): Promise<string | null> => {
  if (track.source === "kugou" && track.extId) return track.extId;
  const keyword = toKeyword(track);
  if (!keyword) return null;
  const body = await callKugou<{ songs?: KGSong[] }>("search", {
    keywords: keyword,
    type: 0,
    page: 1,
    limit: 20,
  });
  const candidates: LyricCandidate<{ id: string }>[] = (body.songs ?? []).map((song) => ({
    name: song.name,
    artist: song.artist,
    album: song.album,
    duration: song.duration,
    extra: { id: song.albumAudioId ? String(song.albumAudioId) : "" },
  }));
  return pickBestCandidate(candidates, track)?.extra.id || null;
};

/**
 * 读取酷狗实际支持的热门评论
 * @param args - 评论查询
 * @returns 酷狗评论分页
 */
const getKugouComments = async (args: MusicCommentQuery): Promise<MusicCommentPage> => {
  const id = await findKugouId(args.track);
  if (!id) return { list: [], total: 0, page: args.page, limit: args.limit, hasMore: false };
  const body = await callKugou<KugouCommentBody>("comment", {
    id,
    page: args.page,
    limit: args.limit,
  });
  return normalizeKugouCommentPage(body, args.page, args.limit);
};

/**
 * 映射旧插件协议并拒绝停用后的迟到结果
 * @param parsed - 插件和音源标识
 * @param args - 评论查询
 * @returns 插件评论分页
 */
const getPluginComments = async (
  parsed: ParsedPluginSource,
  args: MusicCommentQuery,
): Promise<MusicCommentPage> => {
  const rt = pluginRegistry.getRuntime(parsed.pluginId);
  if (!rt || !rt.enabled || rt.status.state !== "ready") throw new Error("评论插件源尚未就绪");
  try {
    const musicInfo = await findPluginMatch(rt, parsed.source, args.track);
    if (!musicInfo)
      return { list: [], total: 0, page: args.page, limit: args.limit, hasMore: false };
    const result = await callMusicComment(rt, {
      source: parsed.source,
      musicInfo,
      type: args.sort === "new" ? "new" : "hot",
      page: args.page,
      limit: args.limit,
    });
    if (
      !rt.enabled ||
      rt.status.state !== "ready" ||
      pluginRegistry.getRuntime(parsed.pluginId) !== rt ||
      !getCommentSources().some((source) => source.id === args.sourceId)
    ) {
      throw new Error("评论插件源已停用或更换");
    }
    return {
      ...result,
      hasMore: result.list.length >= args.limit && args.page * args.limit < result.total,
    };
  } catch (err) {
    pluginLog.warn(
      "matchComment failed",
      parsed.pluginId,
      parsed.source,
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }
};

/**
 * 将页码和条数限制在评论接口范围内
 * @param args - 原始查询
 * @returns 有效分页查询
 */
const normalizeQuery = (args: MusicCommentQuery): MusicCommentQuery => ({
  ...args,
  page: Math.max(1, Math.floor(Number(args.page) || 1)),
  limit: Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(args.limit) || DEFAULT_LIMIT))),
});

/** 获取当前可用评论源 */
export const getCommentSources = (): CommentSource[] =>
  buildCommentSources(pluginRegistry.listInfo());

/**
 * 校验实时来源、平台和排序后获取歌曲评论
 * @param args - 评论查询
 * @returns 歌曲评论分页
 */
export const getMusicComments = async (args: MusicCommentQuery): Promise<MusicCommentPage> => {
  const query = normalizeQuery(args);
  const source = getCommentSources().find((item) => item.id === query.sourceId);
  const platform = resolveCommentTrackPlatform(query.track);
  if (!source || !source.sorts.includes(query.sort) || (platform && source.platform !== platform))
    throw new Error("该评论源不支持当前曲目或排序");
  if (query.sourceId === NETEASE_SOURCE_ID) return getNeteaseComments(query);
  if (query.sourceId === QQMUSIC_SOURCE_ID) return getQQMusicComments(query);
  if (query.sourceId === KUGOU_SOURCE_ID) return getKugouComments(query);
  const parsed = parsePluginSource(query.sourceId);
  if (parsed) return getPluginComments(parsed, query);
  throw new Error(`unknown comment source: ${query.sourceId}`);
};

/**
 * 获取指定评论下的楼中楼回复
 * @param args - 评论源、曲目、父评论 ID 与分页游标
 * @returns 楼中楼回复分页结果
 */
export const getMusicCommentReplies = async (
  args: MusicCommentRepliesQuery,
): Promise<MusicCommentRepliesPage> => {
  const platform = resolveCommentTrackPlatform(args.track);
  if (args.sourceId === NETEASE_SOURCE_ID && (!platform || platform === "netease"))
    return getNeteaseCommentReplies(args);
  throw new Error("该评论源不支持楼中楼回复");
};
