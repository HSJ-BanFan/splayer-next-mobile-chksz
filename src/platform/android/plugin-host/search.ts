/**
 * 插件音源搜索
 *
 * 把脚本返回的候选列表规整为渲染层可播放的 Track，语义对齐 `electron/main/plugins/search.ts`
 */

import { PluginErrorCodes } from "@shared/defaults/plugin-api";
import type {
  MusicSearchCandidate,
  PluginSearchArgs,
  PluginSearchResult,
} from "@shared/types/plugin";
import type { Track } from "@shared/types/player";
import { supportsSearch } from "@/utils/pluginCapability";
import { pluginError } from "./errors";
import { callOn, type PluginRuntime } from "./runtime";

/** 单个候选序列化后的体积上限 */
const MAX_CANDIDATE_BYTES = 8192;

/** 单次搜索最多检查的原始候选条数 */
const MAX_CANDIDATE_SCAN = 500;

/** 脚本返回的原始候选 */
interface RawCandidate {
  id?: unknown;
  name?: unknown;
  singer?: unknown;
  album?: unknown;
  durationMs?: unknown;
  cover?: unknown;
  extra?: unknown;
}

/**
 * 校验候选字段
 * @param raw - 原始候选
 * @returns 合法候选，不合法时为 null
 */
const parseCandidate = (raw: RawCandidate): MusicSearchCandidate | null => {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!id || id.length > 512) return null;
  if (!name || name.length > 512) return null;
  if (typeof raw.singer === "string" && raw.singer.length > 1024) return null;
  if (typeof raw.album === "string" && raw.album.length > 1024) return null;
  if (raw.cover !== undefined && typeof raw.cover === "string" && raw.cover.length > 2048) {
    return null;
  }
  return {
    id,
    name,
    singer: typeof raw.singer === "string" ? raw.singer : undefined,
    album: typeof raw.album === "string" ? raw.album : undefined,
    durationMs: Number.isFinite(Number(raw.durationMs)) ? Number(raw.durationMs) : undefined,
    cover: typeof raw.cover === "string" ? raw.cover : undefined,
    ...(raw.extra && typeof raw.extra === "object" ? { extra: raw.extra } : {}),
  };
};

/**
 * 组装可播放曲目
 * @param pluginId - 插件 id
 * @param source - 音源标识
 * @param candidate - 已校验的候选
 * @returns 渲染层曲目
 */
const toTrack = (pluginId: string, source: string, candidate: MusicSearchCandidate): Track => {
  const singer = candidate.singer ?? "";
  return {
    id: `plugin:${[pluginId, source, candidate.id].map(encodeURIComponent).join(":")}`,
    source: "plugin",
    plugin: { pluginId, source, musicInfo: candidate },
    title: candidate.name,
    artists: singer
      ? singer
          .split("/")
          .filter(Boolean)
          .map((name) => ({ name }))
      : [],
    album: candidate.album ? { name: candidate.album } : undefined,
    duration: Number(candidate.durationMs ?? 0),
    cover: candidate.cover,
  };
};

/**
 * 调用插件音源搜索
 * @param runtime - 插件运行时
 * @param args - 搜索参数
 * @returns 搜索结果
 */
export const searchPluginSource = async (
  runtime: PluginRuntime,
  args: PluginSearchArgs,
): Promise<PluginSearchResult> => {
  const pluginId = runtime.manifest.id;
  const keyword = String(args.keyword ?? "").trim();
  if (!keyword || keyword.length > 200) {
    throw pluginError(PluginErrorCodes.UNKNOWN, "invalid search keyword");
  }

  const source = String(args.source ?? "");
  const capability = runtime.status.state === "ready" ? runtime.status.sources[source] : undefined;
  if (!capability) {
    throw pluginError(PluginErrorCodes.NOT_READY, "Plugin source is not ready");
  }
  if (!supportsSearch(capability)) {
    throw pluginError(PluginErrorCodes.ACTION_UNSUPPORTED, "Plugin source does not support search");
  }

  const page = Math.min(Math.max(Number(args.page ?? 1) || 1, 1), 1000);
  const limit = Math.min(Math.max(Number(args.limit ?? 20) || 20, 1), 50);

  const result = (await callOn(runtime, "musicSearch", {
    source,
    keyword,
    page,
    limit,
  })) as { list?: unknown; total?: unknown; hasMore?: unknown } | undefined;

  if (!result || !Array.isArray(result.list)) {
    throw pluginError(PluginErrorCodes.HANDLER_ERROR, "Invalid plugin search result");
  }

  const items: Track[] = [];
  const seen = new Set<string>();
  const scanLength = Math.min(result.list.length, MAX_CANDIDATE_SCAN);
  let capped = result.list.length > scanLength;
  for (let index = 0; index < scanLength; index += 1) {
    if (items.length >= limit) {
      capped = true;
      break;
    }
    const entry = result.list[index];
    if (!entry || typeof entry !== "object") continue;
    if (JSON.stringify(entry).length > MAX_CANDIDATE_BYTES) continue;
    const candidate = parseCandidate(entry as RawCandidate);
    if (!candidate) continue;
    const id = String(candidate.id);
    if (seen.has(id)) continue;
    seen.add(id);
    items.push(toTrack(pluginId, source, candidate));
  }

  const reportedTotal = Number.isFinite(Number(result.total)) ? Number(result.total) : undefined;
  const total = Math.max(items.length, reportedTotal ?? (page - 1) * limit + items.length);
  const reportedHasMore =
    typeof result.hasMore === "boolean"
      ? result.hasMore
      : reportedTotal !== undefined
        ? page * limit < total
        : result.list.length >= limit;

  return { items, total, hasMore: reportedHasMore || capped };
};
