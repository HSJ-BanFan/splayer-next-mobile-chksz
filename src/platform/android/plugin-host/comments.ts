/**
 * Android 插件评论来源与查询
 *
 * 仅当插件已启用、已就绪且具体音源登记了 musicComment 动作时才可被选中
 */

import { PluginErrorCodes } from "@shared/defaults/plugin-api";
import type {
  CommentSource,
  MusicCommentItem,
  MusicCommentPage,
  MusicCommentQuery,
} from "@shared/types/comment";
import { ALL_PLATFORMS, type Platform } from "@shared/types/platform";
import type {
  MusicCommentReq,
  MusicSearchCandidate,
  PluginAction,
  SourceCapability,
} from "@shared/types/plugin";
import type { Track } from "@shared/types/player";
import { pluginError } from "./errors";
import { getPluginRuntime, listPlugins } from "./registry";
import { callOn, type PluginRuntime } from "./runtime";
import { searchPluginSource } from "./search";

/** 插件音源键与平台的对应关系，与在线插件音源命名保持一致 */
const PLATFORM_SOURCE_ALIASES: Readonly<Record<Platform, readonly string[]>> = {
  netease: ["netease", "wy", "163"],
  qqmusic: ["qqmusic", "qq", "tx"],
  kugou: ["kugou", "kg"],
  kuwo: ["kuwo", "kw"],
  migu: ["migu", "mg"],
};

const MAX_COMMENT_ITEMS = 50;
const MAX_REPLY_ITEMS = 20;
const MAX_COMMENT_TEXT = 4000;
const MAX_COMMENT_DEPTH = 2;

/**
 * 把插件音源键映射为平台
 * @param source - 插件声明的音源键
 * @returns 匹配的平台，未知时为 null
 */
export const platformForPluginSource = (source: string): Platform | null => {
  const key = source.trim().toLowerCase();
  return ALL_PLATFORMS.find((platform) => PLATFORM_SOURCE_ALIASES[platform].includes(key)) ?? null;
};

const supportsAction = (capability: SourceCapability | undefined, action: PluginAction): boolean =>
  Boolean(capability?.actions.includes(action));

/**
 * 汇总实时可用的插件评论来源
 * @returns 已启用且就绪的插件所声明的评论源
 */
export const getPluginCommentSources = (): CommentSource[] => {
  const sources: CommentSource[] = [];
  for (const info of listPlugins()) {
    if (!info.enabled || info.status.state !== "ready") continue;
    const runtime = getPluginRuntime(info.manifest.id);
    if (!runtime || !runtime.enabled || runtime.status.state !== "ready") continue;
    for (const [pluginSource, capability] of Object.entries(runtime.status.sources)) {
      const platform = platformForPluginSource(pluginSource);
      if (!platform || !supportsAction(capability, "musicComment")) continue;
      const name = typeof capability.name === "string" ? capability.name.trim() : "";
      sources.push({
        id: `plugin:${runtime.manifest.id}:${pluginSource}`,
        name: name || pluginSource,
        kind: "plugin",
        sorts: ["hot", "new"],
        platform,
        pluginId: runtime.manifest.id,
        pluginSource,
      });
    }
  }
  return sources;
};

/**
 * 判断曲目所属的在线平台
 * @param track - 当前评论曲目
 * @returns 在线平台，本地或未知插件源为 null
 */
export const resolveCommentPlatform = (track: Track | null | undefined): Platform | null => {
  if (!track) return null;
  const source = String(track.source ?? "");
  const platform = ALL_PLATFORMS.find((item) => item === source);
  if (platform) return platform;
  if (source === "plugin") return platformForPluginSource(String(track.plugin?.source ?? ""));
  return null;
};

const normalizeText = (value: unknown): string =>
  typeof value === "string"
    ? value.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, "").trim()
    : "";

/** 去掉标题尾部的版本说明，保留曲名主体用于同曲匹配 */
const baseTitle = (value: unknown): string =>
  normalizeText(value).replace(
    /\s*[（(【[][^）)】\]]*(?:伴奏|live|现场|版|remix|instrumental|feat\.?|ft\.?)[^）)】\]]*[）)】\]]\s*$/iu,
    "",
  );

const artistTokens = (value: unknown): string[] =>
  (typeof value === "string" ? value : "")
    .split(/[/、,，&;；]+/)
    .map(normalizeText)
    .filter(Boolean);

/**
 * 从插件搜索候选中匹配当前曲目，避免把别首歌的评论挂过来
 * @param track - 当前曲目
 * @param candidates - 插件搜索返回的候选
 * @returns 匹配度最高的候选，无法确认时为 null
 */
const matchCandidate = (
  track: Track,
  candidates: MusicSearchCandidate[],
): MusicSearchCandidate | null => {
  const title = normalizeText(track.title);
  const shortTitle = baseTitle(track.title);
  const trackArtists = (track.artists ?? []).flatMap((artist) => artistTokens(artist.name));
  let best: MusicSearchCandidate | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const candidateTitle = normalizeText(candidate.name);
    const titleScore =
      candidateTitle === title
        ? 100
        : shortTitle && baseTitle(candidate.name) === shortTitle
          ? 70
          : 0;
    if (!titleScore) continue;

    const candidateArtists = artistTokens(candidate.singer);
    const artistMatched = trackArtists.some((artist) =>
      candidateArtists.some(
        (item) => item === artist || item.includes(artist) || artist.includes(item),
      ),
    );
    if (trackArtists.length > 0 && candidateArtists.length > 0 && !artistMatched) continue;

    const diff = Math.abs((candidate.durationMs ?? 0) - (track.duration ?? 0));
    if (candidate.durationMs && track.duration && diff > 15000) continue;
    const score =
      titleScore + (artistMatched ? 25 : 0) + (diff <= 2000 ? 15 : diff <= 8000 ? 5 : 0);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
};

/** 将标准 Track 转为插件 musicComment 可接收的候选 */
const candidateFromTrack = (track: Track): MusicSearchCandidate => {
  const singer = (track.artists ?? [])
    .map((artist) => artist.name)
    .filter(Boolean)
    .join(" / ");
  return {
    id: track.id,
    name: track.title,
    singer: singer || undefined,
    album: track.album?.name,
    durationMs: track.duration > 0 ? track.duration : undefined,
    cover: track.cover,
    songmid: track.id,
    mid: track.id,
    albumId: track.album?.id,
    hash: track.mediaId ?? track.extId,
  };
};

/** 解析并校验当前仍生效的插件音源 */
const activePluginSource = (
  pluginId: string,
  pluginSource: string,
): { runtime: PluginRuntime; capability: SourceCapability; platform: Platform } => {
  const runtime = getPluginRuntime(pluginId);
  const platform = platformForPluginSource(pluginSource);
  const capability =
    runtime?.status.state === "ready" ? runtime.status.sources[pluginSource] : undefined;
  if (!runtime || !runtime.enabled || runtime.status.state !== "ready" || !capability) {
    throw pluginError(PluginErrorCodes.NOT_READY, "评论插件源尚未就绪");
  }
  if (!platform || !supportsAction(capability, "musicComment")) {
    throw pluginError(PluginErrorCodes.ACTION_UNSUPPORTED, "插件音源未实现评论功能");
  }
  return { runtime, capability, platform };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const boundedText = (value: unknown, maxLength: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? text.slice(0, maxLength) : undefined;
};

const boundedId = (value: unknown): string | undefined => {
  if (typeof value === "string") return boundedText(value, 256);
  if (typeof value === "number" && Number.isFinite(value)) return String(value).slice(0, 256);
  return undefined;
};

const boundedCount = (value: unknown): number | undefined => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return undefined;
  return Math.min(Math.floor(number), Number.MAX_SAFE_INTEGER);
};

const boundedList = (
  value: unknown,
  limit: number,
  map: (item: unknown) => string | null,
): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const list = value
    .slice(0, limit)
    .map(map)
    .filter((item): item is string => Boolean(item));
  return list.length ? list : undefined;
};

/**
 * 规整插件评论及富媒体元数据并限制体积与深度
 * @param raw - 插件返回的原始条目
 * @param depth - 当前嵌套深度
 * @returns 有效评论，缺少 ID 或内容时为 null
 */
const normalizeComment = (raw: unknown, depth: number): MusicCommentItem | null => {
  if (!isRecord(raw)) return null;
  const id = boundedId(raw.id ?? raw.commentId ?? raw.comment_id);
  const rawVoice = isRecord(raw.voice) ? raw.voice : undefined;
  const voiceUrl = boundedText(rawVoice?.url, 2048);
  const text =
    boundedText(raw.text ?? raw.content, MAX_COMMENT_TEXT) ?? (voiceUrl ? "" : undefined);
  if (!id || text === undefined) return null;
  const user = isRecord(raw.user) ? raw.user : undefined;
  const userName =
    boundedText(raw.userName ?? raw.nickname ?? raw.nick ?? user?.nickname, 256) ?? "未知用户";
  const avatar = boundedText(raw.avatar ?? raw.avatarUrl ?? user?.avatar, 2048);
  const images = boundedList(
    raw.images,
    9,
    (item) => boundedText(isRecord(item) ? item.url : item, 2048) ?? null,
  );
  const result: MusicCommentItem = { id, userName, text };
  if (voiceUrl) {
    result.voice = { url: voiceUrl };
    const transcript = boundedText(rawVoice?.transcript, MAX_COMMENT_TEXT);
    const tag = boundedText(rawVoice?.tag, 256);
    const duration = boundedCount(rawVoice?.duration);
    if (transcript) result.voice.transcript = transcript;
    if (tag) result.voice.tag = tag;
    if (duration) result.voice.duration = duration;
  }
  const threadId = boundedId(raw.threadId);
  if (threadId) result.threadId = threadId;
  if (raw.isCreator === true) result.isCreator = true;
  const badges = boundedList(raw.badges, 5, (value) => boundedText(value, 256) ?? null);
  if (badges) result.badges = badges;
  if (avatar) result.avatar = avatar;
  const userId = boundedId(raw.userId ?? user?.userId ?? user?.id);
  if (userId) result.userId = userId;
  const time = boundedCount(raw.time ?? raw.timestamp);
  if (time !== undefined) result.time = time;
  const location = boundedText(raw.location, 256);
  if (location) result.location = location;
  const likedCount = boundedCount(raw.likedCount ?? raw.likeCount ?? raw.liked);
  if (likedCount !== undefined) result.likedCount = likedCount;
  if (images) result.images = images;
  const replyTotal = boundedCount(raw.replyTotal ?? raw.replyCount);
  if (replyTotal !== undefined) result.replyTotal = replyTotal;

  if (depth < MAX_COMMENT_DEPTH) {
    const rawReplies = raw.reply ?? raw.replies ?? raw.replyList;
    if (Array.isArray(rawReplies)) {
      const replies = rawReplies
        .slice(0, MAX_REPLY_ITEMS)
        .map((item) => normalizeComment(item, depth + 1))
        .filter((item): item is MusicCommentItem => Boolean(item));
      if (replies.length) result.reply = replies;
      if (rawReplies.length > MAX_REPLY_ITEMS) result.hasMoreReply = true;
    }
  }
  if (typeof raw.hasMoreReply === "boolean") result.hasMoreReply = raw.hasMoreReply;
  return result;
};

/**
 * 提取插件列表、总数与分页状态，兼容历史包装
 * @param raw - 插件原始响应
 * @returns 评论列表和分页字段
 */
const extractPluginPage = (
  raw: unknown,
): { list: unknown[]; total?: unknown; nextCursor?: unknown; hasMore?: unknown } => {
  if (Array.isArray(raw)) return { list: raw };
  if (!isRecord(raw)) throw pluginError(PluginErrorCodes.HANDLER_ERROR, "插件返回了无效的评论数据");
  let payload = raw;
  if (!Array.isArray(raw.list) && !Array.isArray(raw.comments) && isRecord(raw.data)) {
    payload = raw.data;
  }
  const list = Array.isArray(payload.list)
    ? payload.list
    : Array.isArray(payload.comments)
      ? payload.comments
      : null;
  if (!list) throw pluginError(PluginErrorCodes.HANDLER_ERROR, "插件评论结果缺少列表");
  return {
    list,
    total: payload.total ?? raw.total,
    nextCursor: payload.nextCursor ?? raw.nextCursor,
    hasMore: payload.hasMore ?? raw.hasMore,
  };
};

/**
 * 把插件返回的标准评论结果规整为宿主分页结构
 * @param raw - 插件 musicComment 原始返回值
 * @param page - 已校验的页码
 * @param limit - 已校验的每页条数
 * @returns 有界且字段合法的评论分页
 */
export const normalizePluginCommentPage = (
  raw: unknown,
  page: number,
  limit: number,
): MusicCommentPage => {
  const extracted = extractPluginPage(raw);
  const list = extracted.list
    .slice(0, MAX_COMMENT_ITEMS)
    .map((item) => normalizeComment(item, 0))
    .filter((item): item is MusicCommentItem => Boolean(item));
  if (extracted.list.length > 0 && list.length === 0) {
    throw pluginError(PluginErrorCodes.HANDLER_ERROR, "插件评论条目格式无效");
  }
  const reported = boundedCount(extracted.total);
  const minimumTotal = (page - 1) * limit + list.length;
  const result: MusicCommentPage = {
    list,
    total: Math.max(minimumTotal, reported ?? list.length),
    page,
    limit,
  };
  const nextCursor = boundedText(extracted.nextCursor, 2048);
  if (nextCursor) result.nextCursor = nextCursor;
  result.hasMore =
    list.length > 0 &&
    (typeof extracted.hasMore === "boolean"
      ? extracted.hasMore
      : list.length >= limit && minimumTotal < result.total);
  return result;
};

/**
 * 执行插件评论查询
 * @param query - 评论查询
 * @param source - 实时来源列表中的插件来源
 * @returns 规整后的评论分页
 */
export const fetchPluginComments = async (
  query: MusicCommentQuery,
  source: CommentSource,
): Promise<MusicCommentPage> => {
  const pluginId = source.pluginId ?? "";
  const pluginSource = source.pluginSource ?? "";
  if (!pluginId || !pluginSource) {
    throw pluginError(PluginErrorCodes.ACTION_UNSUPPORTED, "插件评论来源缺少必要声明");
  }
  const active = activePluginSource(pluginId, pluginSource);
  if (source.platform && source.platform !== active.platform) {
    throw pluginError(PluginErrorCodes.ACTION_UNSUPPORTED, "评论来源与所声明平台不一致");
  }
  const track = query.track;
  const trackPlatform = resolveCommentPlatform(track);
  if (trackPlatform && trackPlatform !== active.platform) {
    throw pluginError(PluginErrorCodes.ACTION_UNSUPPORTED, "该评论源不支持当前曲目平台");
  }
  const page = Math.min(
    Math.max(Number.isFinite(query.page) ? Math.trunc(query.page) : 1, 1),
    1000,
  );
  const limit = Math.min(
    Math.max(Number.isFinite(query.limit) ? Math.trunc(query.limit) : 20, 1),
    50,
  );
  if (query.sort === "recommended")
    throw pluginError(PluginErrorCodes.ACTION_UNSUPPORTED, "插件评论不支持推荐排序");
  const type = query.sort === "new" ? "new" : "hot";

  let musicInfo: MusicSearchCandidate;
  const samePluginSource =
    track.source === "plugin" &&
    track.plugin?.pluginId === pluginId &&
    track.plugin.source === pluginSource;
  if (samePluginSource && track.plugin?.musicInfo) {
    musicInfo = track.plugin.musicInfo;
  } else if (!track.plugin) {
    musicInfo = candidateFromTrack(track);
  } else {
    const keyword = [track.title, ...(track.artists ?? []).map((artist) => artist.name)]
      .filter(Boolean)
      .join(" ")
      .trim();
    const search = await searchPluginSource(active.runtime, {
      pluginId,
      source: pluginSource,
      keyword,
      page: 1,
      limit: 20,
    });
    const candidates = search.items
      .map((item) => item.plugin?.musicInfo)
      .filter((item): item is MusicSearchCandidate => Boolean(item));
    const matched = matchCandidate(track, candidates);
    if (!matched) {
      throw pluginError(PluginErrorCodes.HANDLER_ERROR, "插件评论源中未匹配到当前曲目");
    }
    musicInfo = matched;
  }

  const result = await callOn(active.runtime, "musicComment", {
    source: pluginSource,
    musicInfo,
    type,
    page,
    limit,
  } satisfies MusicCommentReq);
  if (activePluginSource(pluginId, pluginSource).runtime !== active.runtime) {
    throw pluginError(PluginErrorCodes.NOT_READY, "评论插件源已更换");
  }
  return normalizePluginCommentPage(result, page, limit);
};
