/**
 * Android 评论适配器
 *
 * 按曲目所属平台筛选内置源与插件实时声明的评论源，不再把 QQ 音乐、酷狗等平台的曲目转搜网易云
 */

import type {
  CommentSource,
  CommentsApi,
  MusicCommentPage,
  MusicCommentQuery,
  MusicCommentResponse,
  MusicCommentRepliesResponse,
} from "@shared/types/comment";
import type { Track } from "@shared/types/player";
import { ALL_PLATFORMS, PLATFORM_SHORT_NAME, type Platform } from "@shared/types/platform";
import i18n from "@/i18n";
import {
  fetchPluginComments,
  getPluginCommentSources,
  resolveCommentPlatform,
} from "../plugin-host/comments";
import { fetchNeteaseComments, fetchNeteaseCommentReplies } from "./netease";
import { NETEASE_COMMENT_SOURCE_ID, planCommentQuery } from "./query";

/** 插件评论宿主桥接，插件通道尚未迁移时不提供任何来源 */
export interface CommentPluginBridge {
  /** 实时列出已启用插件的可执行评论源 */
  getPluginCommentSources?: () => CommentSource[];
  /** 交给插件执行器抓取评论分页 */
  fetchPluginComments?: (
    query: MusicCommentQuery,
    source: CommentSource,
  ) => Promise<MusicCommentPage>;
  /** 解析曲目所属评论平台 */
  resolveCommentPlatform?: (track: Track) => Platform | null;
}

/** 插件音源标识到评论平台的别名 */
const SOURCE_PLATFORM_ALIASES: Readonly<Record<Platform, readonly string[]>> = {
  netease: ["netease", "wy", "163"],
  qqmusic: ["qqmusic", "qq", "tx"],
  kugou: ["kugou", "kg"],
  kuwo: ["kuwo", "kw"],
  migu: ["migu", "mg"],
};

/** 网易云内置源，其它平台仅在存在可真实执行的插件源时提供评论 */
const BUILTIN_SOURCES: readonly CommentSource[] = [
  {
    id: NETEASE_COMMENT_SOURCE_ID,
    name: PLATFORM_SHORT_NAME.netease,
    kind: "builtin",
    platform: "netease",
    sorts: ["recommended", "hot", "new"],
  },
];

/**
 * 推导曲目所属评论平台
 * @param track - 当前曲目
 * @returns 平台标识，未知来源时为 null
 */
const resolveTrackPlatform = (track: Track): Platform | null => {
  const direct = ALL_PLATFORMS.find((platform) => platform === track.source);
  if (direct) return direct;
  if (track.source !== "plugin") return null;
  const pluginSource = String(track.plugin?.source ?? "").toLowerCase();
  return (
    ALL_PLATFORMS.find((platform) => SOURCE_PLATFORM_ALIASES[platform].includes(pluginSource)) ??
    null
  );
};

/** 默认插件评论宿主桥接，接入已启用的 Android 插件评论执行器 */
const defaultPluginBridge: CommentPluginBridge = {
  getPluginCommentSources,
  fetchPluginComments,
  resolveCommentPlatform,
};

/**
 * 实时列出当前可用的评论源
 * @param bridge - 可选的插件评论宿主桥接，默认接入插件宿主
 * @returns 内置源与已启用插件的可执行评论源
 */
export const listCommentSources = (
  bridge: CommentPluginBridge = defaultPluginBridge,
): CommentSource[] => [...BUILTIN_SOURCES, ...(bridge.getPluginCommentSources?.() ?? [])];

/**
 * 创建评论适配器
 * @param bridge - 可选的插件评论宿主桥接，默认接入插件宿主
 * @returns 评论 API
 */
export const createCommentsApi = (
  bridge: CommentPluginBridge = defaultPluginBridge,
): CommentsApi => ({
  sources: async () => listCommentSources(bridge),
  get: async (query: MusicCommentQuery): Promise<MusicCommentResponse> => {
    const source = listCommentSources(bridge).find((item) => item.id === query.sourceId);
    if (!source) return { ok: false, error: i18n.global.t("comments.unsupported") };
    if (!source.sorts.includes(query.sort))
      return { ok: false, error: i18n.global.t("comments.unsupported") };
    const trackPlatform = (bridge.resolveCommentPlatform ?? resolveTrackPlatform)(query.track);
    if (trackPlatform && source.platform !== trackPlatform) {
      return { ok: false, error: i18n.global.t("comments.unsupported") };
    }
    try {
      if (source.kind === "plugin") {
        if (!bridge.fetchPluginComments) {
          return { ok: false, error: i18n.global.t("comments.unsupported") };
        }
        const data = await bridge.fetchPluginComments(query, source);
        if (!listCommentSources(bridge).some((item) => item.id === source.id)) {
          return { ok: false, error: i18n.global.t("comments.unsupported") };
        }
        return { ok: true, data };
      }
      if (source.id !== NETEASE_COMMENT_SOURCE_ID) {
        return { ok: false, error: i18n.global.t("comments.unsupported") };
      }
      return { ok: true, data: await fetchNeteaseComments(query.track, planCommentQuery(query)) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  replies: async (query): Promise<MusicCommentRepliesResponse> => {
    const source = listCommentSources(bridge).find((item) => item.id === query.sourceId);
    const trackPlatform = (bridge.resolveCommentPlatform ?? resolveTrackPlatform)(query.track);
    if (
      source?.id !== NETEASE_COMMENT_SOURCE_ID ||
      (trackPlatform && source.platform !== trackPlatform)
    ) {
      return { ok: false, error: i18n.global.t("comments.unsupportedReplies") };
    }
    try {
      return { ok: true, data: await fetchNeteaseCommentReplies(query) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
});
