import type { Track, TrackSource } from "@shared/types/player";
import type { Platform } from "@shared/types/platform";
import { isPlatform } from "@shared/types/platform";
import type { QualityLevel } from "@/utils/quality";
import { streamingSourceForTrack } from "@shared/utils/streamingSource";
import { useSettingsStore } from "@/stores/settings";
import { usePluginsStore } from "@/stores/plugins";
import { useUserStore } from "@/stores/user";
import { resolveNeteaseUrl, type NeteasePlayUrlResult } from "@/apis/song/netease";
import { resolveQQMusicUrl } from "@/apis/song/qqmusic";
import { resolveKugouUrl } from "@/apis/song/kugou";
import { resolveKuwoUrl } from "@/apis/song/kuwo";
import { ErrorCode } from "@shared/types/errors";
import { handleError } from "@/utils/errors";
import { buildPluginMusicInfo } from "@/services/pluginMusicInfo";

/** 在线平台 source → 插件 source key，键名沿用 LX 生态的约定 */
const PLATFORM_TO_PLUGIN_SOURCE: Record<Platform, string> = {
  netease: "wy",
  qqmusic: "tx",
  kugou: "kg",
  kuwo: "kw",
  migu: "mg",
};

/** 记录每个平台上一个成功取到地址的插件，键为曲目来源平台 */
const LAST_PLUGIN_KEY = "splayer:last-plugin-by-source";

/** 读取本地记住的插件偏好，损坏时当作空表 */
const readLastPlugins = (): Partial<Record<TrackSource, string>> => {
  try {
    const raw = localStorage.getItem(LAST_PLUGIN_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Partial<Record<TrackSource, string>>)
      : {};
  } catch {
    return {};
  }
};

const lastPlugins = readLastPlugins();

/**
 * 记住某个平台这次成功取址的插件，下次解析优先用它
 * @param source - 曲目来源平台
 * @param pluginId - 取址成功的插件标识
 */
const rememberPlugin = (source: TrackSource, pluginId: string): void => {
  if (lastPlugins[source] === pluginId) return;
  lastPlugins[source] = pluginId;
  try {
    localStorage.setItem(LAST_PLUGIN_KEY, JSON.stringify(lastPlugins));
  } catch {
    // 隐私模式下写不进去不影响播放
  }
};

/**
 * 把上次成功的插件排到候选队首，其余插件保持原顺序作为兜底
 * @param candidates - 全部候选插件
 * @param preferredId - 上次成功的插件标识
 * @returns 调整后的候选顺序
 */
const orderByPreference = <T extends { manifest: { id: string } }>(
  candidates: readonly T[],
  preferredId?: string,
): T[] => {
  if (!preferredId) return [...candidates];
  const preferred = candidates.filter((item) => item.manifest.id === preferredId);
  if (!preferred.length) return [...candidates];
  return [...preferred, ...candidates.filter((item) => item.manifest.id !== preferredId)];
};

/** 解析选项 */
export interface ResolveTrackSourceOptions {
  /** 当前磁盘缓存已读失败，恢复时直接选择其他源 */
  skipCache?: boolean;
  /** 已下载文件加载失败时跳过，继续解析缓存或在线音源 */
  skipDownloaded?: boolean;
  /** 将解析失败原因交给播放流程，供提示和跳曲决策使用 */
  onError?: (error: string) => void;
  /** 要跳过的插件 ID 列表 */
  skipPluginIds?: readonly string[];
  /** 是否跳过官方在线接口，直接进入插件兜底 */
  skipOfficialOnline?: boolean;
  /** 是否静默解析 */
  silent?: boolean;
}

/**
 * 检查给定 source 是否为在线平台
 * @param source - 要检查的 source
 * @returns 是否为 Platform 之一
 */
const isOnlinePlatform = (source: TrackSource): source is Platform => isPlatform(source);

/**
 * 派生缓存键
 * netease / qqmusic 把音质档位并入键，使不同音质的同一首歌互不覆盖
 * @param track - 要解析的 track
 * @param songLevel - 在线歌曲音质档位
 * @returns 派生缓存键，如果该 track 不参与歌曲缓存则返回 null
 */
const cacheKeyForTrack = (track: Track, songLevel: QualityLevel): string | null => {
  if (track.source === "streaming" && track.serverId && track.originalId) {
    return `s:${track.serverId}:${track.originalId}:${track.serverRevision ? `r${track.serverRevision}` : ""}`;
  }
  if (track.source === "kugou" && track.id) {
    return `o:kugou:${track.id}:${track.extId ?? ""}:${songLevel}`;
  }
  if (isOnlinePlatform(track.source) && track.id) {
    return `o:${track.source}:${track.id}:${songLevel}`;
  }
  return null;
};

/** 在线 URL 解析结果 */
export type OnlineResolveResult =
  | {
      ok: true;
      url: string;
      isTrial: boolean;
      refreshAt?: number;
      provider: "official" | "plugin" | "trial";
      pluginId?: string;
      /** 官方实际返回的音质档位，用于展示降档提示 */
      quality?: string;
      /** 官方返回的音质是否低于请求档位 */
      isFallback?: boolean;
    }
  | { ok: false; errorCode: ErrorCode };

/**
 * 并发向候选插件取址，取最先给出可用地址的结果
 * 未胜出的请求不主动中断，但结果被丢弃，迟到的成功不会覆盖已选中的地址
 * @param pluginIds - 参与竞速的候选插件标识
 * @param request - 单个插件的取址实现
 * @param onFailure - 单个插件失败时的回调，用于汇总失败原因
 * @returns 首个可用地址及其插件，全部候选都失败时返回 null
 */
const racePluginUrl = async (
  pluginIds: readonly string[],
  request: (pluginId: string) => Promise<string | undefined>,
  onFailure: (pluginId: string, error: unknown) => void,
): Promise<{ pluginId: string; url: string } | null> => {
  const attempts = pluginIds.map((pluginId) =>
    request(pluginId)
      .then((url) => {
        if (!url) throw new Error("未返回可用地址");
        return { pluginId, url };
      })
      .catch((error: unknown) => {
        onFailure(pluginId, error);
        throw error;
      }),
  );
  try {
    return await Promise.any(attempts);
  } catch {
    return null;
  }
};

/**
 * 通过插件解析曲目音频地址，独立来源直接调用所属插件
 * @param track - 待播放曲目
 * @param quality - 请求的音质档位，默认 hq
 * @param skipPluginIds - 本轮音源恢复中已失败的插件标识
 * @returns 音频地址或解析失败原因
 */
export const resolveByPlugin = async (
  track: Track,
  quality: QualityLevel = "hq",
  skipPluginIds: readonly string[] = [],
): Promise<OnlineResolveResult> => {
  const fail = (errorCode: ErrorCode): OnlineResolveResult => ({ ok: false, errorCode });
  const plugins = usePluginsStore();
  if (track.source === "plugin") {
    const origin = track.plugin;
    if (!origin || skipPluginIds.includes(origin.pluginId)) {
      return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
    }
    const plugin = plugins.list.find((info) => info.manifest.id === origin.pluginId);
    if (
      !plugin?.enabled ||
      plugin.status.state !== "ready" ||
      !plugin.status.sources[origin.source]?.actions.includes("musicUrl")
    ) {
      return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
    }
    try {
      const res = await window.api.plugins.resolveUrl({
        pluginId: origin.pluginId,
        source: origin.source,
        quality,
        musicInfo: buildPluginMusicInfo(track, origin.source, quality, origin.musicInfo),
      });
      const current = plugins.list.find((info) => info.manifest.id === origin.pluginId);
      if (
        !current?.enabled ||
        current.status.state !== "ready" ||
        !current.status.sources[origin.source]?.actions.includes("musicUrl")
      ) {
        return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
      }
      return res?.url
        ? { ok: true, url: res.url, isTrial: false, provider: "plugin", pluginId: origin.pluginId }
        : fail(ErrorCode.URL_RESOLVE_FAILED);
    } catch (err) {
      console.warn("[plugin] resolveUrl failed", origin.pluginId, err);
      return fail(ErrorCode.URL_RESOLVE_FAILED);
    }
  }
  if (!isOnlinePlatform(track.source)) return fail(ErrorCode.URL_RESOLVE_FAILED);
  const pluginSource = PLATFORM_TO_PLUGIN_SOURCE[track.source];
  if (!pluginSource) return fail(ErrorCode.URL_RESOLVE_FAILED);
  const skip = new Set(skipPluginIds);
  const candidates = plugins.list.filter(
    (info) =>
      !skip.has(info.manifest.id) &&
      info.enabled &&
      info.status.state === "ready" &&
      info.status.sources[pluginSource]?.actions.includes("musicUrl"),
  );
  if (candidates.length === 0) {
    console.warn("[audio-source] 没有声明该平台取址能力的插件", pluginSource);
    return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
  }
  // 按 lx 脚本的读法补齐 songmid / strMediaMid / hash / albumAudioId 等标识
  const musicInfo = buildPluginMusicInfo(track, pluginSource, quality);
  const failureReasons = new Map<string, string>();
  const ordered = orderByPreference(candidates, lastPlugins[track.source]);
  const picked = await racePluginUrl(
    ordered.map((plugin) => plugin.manifest.id),
    async (pluginId) => {
      const res = await window.api.plugins.resolveUrl({
        pluginId,
        source: pluginSource,
        quality,
        musicInfo,
      });
      return res?.url;
    },
    (pluginId, error) => {
      console.warn("[plugin] resolveUrl failed", pluginId, error);
      failureReasons.set(pluginId, error instanceof Error ? error.message : String(error));
    },
  );
  if (picked) {
    rememberPlugin(track.source, picked.pluginId);
    return {
      ok: true,
      url: picked.url,
      isTrial: false,
      provider: "plugin",
      pluginId: picked.pluginId,
    };
  }
  const summary = ordered
    .map(
      (plugin) => `${plugin.manifest.id}: ${failureReasons.get(plugin.manifest.id) ?? "取址失败"}`,
    )
    .join("；");
  console.warn(`[plugin] 所有后端均失败（共 ${ordered.length} 个）：${summary}`);
  return fail(ErrorCode.URL_RESOLVE_FAILED);
};

/**
 * 解析网易云官方播放地址
 * 把登录失效的确认与重试交给官方接口层，网络异常统一折算成 NETWORK_ERROR
 * @param track - 待播放的 track
 * @param songLevel - 在线歌曲音质档位
 * @returns 可播地址、仅试听的地址，或会员/无版权等不可播原因
 */
const resolveNeteaseOfficial = async (
  track: Track,
  songLevel: QualityLevel,
): Promise<NeteasePlayUrlResult> => {
  const user = useUserStore();
  try {
    return await resolveNeteaseUrl(track, songLevel, {
      authenticated: user.isLoggedIn,
      validate: () => user.fetchStatus(),
    });
  } catch (err) {
    console.warn("[audio-source] official URL resolve failed:", err);
    return { available: false, errorCode: ErrorCode.NETWORK_ERROR };
  }
};

/**
 * 解析在线音频源 URL
 * @param track - 要解析的 track
 * @param songLevel - 在线歌曲音质档位（仅内置官方接口生效）
 */
const resolveOnlineUrl = async (
  track: Track,
  songLevel: QualityLevel,
  options: ResolveTrackSourceOptions = {},
): Promise<OnlineResolveResult> => {
  const settings = useSettingsStore();
  let trial: {
    url: string;
    refreshAt?: number;
    quality?: string;
    isFallback?: boolean;
  } | null = null;
  let officialErrorCode: ErrorCode | null = null;
  if (track.source === "netease" && !options.skipOfficialOnline) {
    const resolved = await resolveNeteaseOfficial(track, songLevel);
    if (!resolved.available) {
      officialErrorCode = resolved.errorCode;
    } else if (!resolved.isTrial) {
      return {
        ok: true,
        url: resolved.url,
        refreshAt: resolved.refreshAt,
        isTrial: false,
        provider: "official",
      };
    } else {
      trial = resolved;
    }
  }
  if (track.source === "qqmusic" && !options.skipOfficialOnline) {
    try {
      const resolved = await resolveQQMusicUrl(track, songLevel);
      if (resolved.available) {
        return {
          ok: true,
          url: resolved.url,
          isTrial: false,
          provider: "official",
          ...(resolved.quality ? { quality: resolved.quality } : {}),
          ...(resolved.isFallback !== undefined ? { isFallback: resolved.isFallback } : {}),
        };
      }
      officialErrorCode = resolved.errorCode;
    } catch (err) {
      console.warn("[audio-source] official QQMusic URL resolve failed:", err);
      officialErrorCode = ErrorCode.NETWORK_ERROR;
    }
  }
  if (track.source === "kugou" && !options.skipOfficialOnline) {
    try {
      const resolved = await resolveKugouUrl(track, songLevel);
      if (!resolved.available) {
        officialErrorCode = resolved.errorCode;
      } else if (!resolved.isTrial) {
        return {
          ok: true,
          url: resolved.url,
          isTrial: false,
          provider: "official",
          ...(resolved.quality ? { quality: resolved.quality } : {}),
          ...(resolved.isFallback !== undefined ? { isFallback: resolved.isFallback } : {}),
        };
      } else {
        trial = resolved;
      }
    } catch (err) {
      console.warn("[audio-source] official Kugou URL resolve failed:", err);
      officialErrorCode = ErrorCode.NETWORK_ERROR;
    }
  }
  if (track.source === "kuwo" && !options.skipOfficialOnline) {
    try {
      const resolved = await resolveKuwoUrl(track);
      if (resolved.available) {
        return { ok: true, url: resolved.url, isTrial: false, provider: "official" };
      }
      officialErrorCode = resolved.errorCode;
    } catch (err) {
      console.warn("[audio-source] official Kuwo URL resolve failed:", err);
      officialErrorCode = ErrorCode.NETWORK_ERROR;
    }
  }
  // 咪咕官方取址接口被服务端拒绝（businessCode 200002），只能交给插件音源，
  // 因此这里不设置 officialErrorCode，避免插件失败时误报成官方错误
  // 会员曲目仍交给插件尝试：插件可能自带会员凭证，只有插件也失败时才回落到官方结论
  const pluginResolved = await resolveByPlugin(track, songLevel, options.skipPluginIds ?? []);
  if (pluginResolved.ok) return pluginResolved;
  if (trial && settings.player.allowTrialPlay) {
    return {
      ok: true,
      url: trial.url,
      refreshAt: trial.refreshAt,
      isTrial: true,
      provider: "trial",
      ...(trial.quality ? { quality: trial.quality } : {}),
      ...(trial.isFallback !== undefined ? { isFallback: trial.isFallback } : {}),
    };
  }
  if (trial) return { ok: false, errorCode: ErrorCode.NETEASE_TRIAL_DISABLED };
  // 插件已经尝试过却全部失败时报插件侧原因，否则会把「换源失败」误说成会员限制
  if (!pluginResolved.ok && pluginResolved.errorCode === ErrorCode.URL_RESOLVE_FAILED) {
    return pluginResolved;
  }
  if (officialErrorCode) return { ok: false, errorCode: officialErrorCode };
  return pluginResolved;
};

/**
 * 解析结果
 * - fromCache 为 true 时表示音源直接命中本地缓存
 * - cacheRequest 存在时表示尚未缓存，调用方应在合适时机（如播放达到阈值后）触发它
 */
export interface ResolvedTrackSource {
  source: string;
  /** 命中歌曲缓存时用于后续淘汰的缓存键 */
  cacheKey?: string;
  /** 下次打开网络音源前应当重新取址的时间戳，单位为毫秒 */
  refreshAt?: number;
  fromCache: boolean;
  provider: "local" | "download" | "cache" | "streaming" | "official" | "plugin" | "trial";
  pluginId?: string;
  /** 官方实际返回的音质档位 */
  quality?: string;
  /** 官方返回的音质是否低于请求档位 */
  isFallback?: boolean;
  /**
   * 下载音源并返回可供原生预载使用的缓存路径
   * @param preloadId - 可选的预载消费者标识，用于缓存租约和独立取消
   * @param signal - 在解析下载地址期间取消任务的信号
   * @returns 缓存路径，未完成下载或已取消时返回 null
   */
  cacheRequest?: (preloadId?: string, signal?: AbortSignal) => Promise<string | null>;
}

/**
 * 记录解析错误，支持静默模式抑制
 * @param err - 错误信息或错误码
 * @param options - 提示方式和错误接收回调
 */
const reportLoadError = (err: ErrorCode | string, options: ResolveTrackSourceOptions): void => {
  options.onError?.(err);
  if (!options.silent) handleError(err);
};

/**
 * 解析歌曲的可播放音源及缓存下载入口
 * @param track - 要解析的歌曲
 * @param options - 错误提示、流媒体会话及在线来源重试选项
 * @returns 本地路径或远端地址及缓存入口，无法解析时返回 null
 */
export const resolveTrackSource = async (
  track: Track,
  options: ResolveTrackSourceOptions = {},
): Promise<ResolvedTrackSource | null> => {
  // 本地文件
  if (track.source === "local") {
    const localPath = track.cueAudioPath ?? track.path;
    if (!localPath) reportLoadError(ErrorCode.FILE_NOT_FOUND, options);
    return localPath ? { source: localPath, fromCache: false, provider: "local" } : null;
  }
  const settings = useSettingsStore();
  const songLevel = settings.player.songLevel;
  if (track.source === "plugin") {
    const resolved = await resolveByPlugin(track, songLevel, options.skipPluginIds);
    if (resolved.ok) {
      return {
        source: resolved.url,
        fromCache: false,
        provider: "plugin",
        pluginId: resolved.pluginId,
      };
    }
    // 插件直链普遍失效，网易云来源的曲目仍可由官方接口拿到地址或得到会员/试听结论
    if (track.plugin?.source === PLATFORM_TO_PLUGIN_SOURCE.netease && !options.skipOfficialOnline) {
      const official = await resolveNeteaseOfficial(track, songLevel);
      if (official.available && !official.isTrial) {
        return {
          source: official.url,
          refreshAt: official.refreshAt,
          fromCache: false,
          provider: "official",
        };
      }
      if (official.available) {
        if (!settings.player.allowTrialPlay) {
          reportLoadError(ErrorCode.NETEASE_TRIAL_DISABLED, options);
          return null;
        }
        return {
          source: official.url,
          refreshAt: official.refreshAt,
          fromCache: false,
          provider: "trial",
        };
      }
      reportLoadError(official.errorCode, options);
      return null;
    }
    reportLoadError(resolved.errorCode, options);
    return null;
  }
  if (!options.skipDownloaded) {
    try {
      const downloaded = await window.api.download.lookup({
        source: track.source,
        id: track.id,
        ...(track.source === "streaming"
          ? {
              serverId: track.serverId,
              originalId: track.originalId,
              serverRevision: track.serverRevision,
            }
          : {}),
      });
      if (downloaded) return { source: downloaded, fromCache: false, provider: "download" };
    } catch (err) {
      console.warn("[audio-source] download lookup failed:", err);
    }
  }
  const cacheKey = cacheKeyForTrack(track, songLevel);
  const cacheEnabled = settings.system.cache?.songCache?.enabled === true && cacheKey !== null;
  if (cacheEnabled && !options.skipCache) {
    const cached = await window.api.cache.song.lookup(cacheKey!);
    if (cached) return { source: cached, fromCache: true, provider: "cache", cacheKey: cacheKey! };
  }
  // 流媒体
  if (track.source === "streaming") {
    try {
      const source = streamingSourceForTrack(track);
      const result: ResolvedTrackSource = {
        source,
        fromCache: false,
        provider: "streaming",
      };
      if (cacheEnabled && settings.system.cache.songCache.cacheStreaming) {
        // 缓存下载用独立 PlaySessionId
        result.cacheRequest = async (preloadId, signal) => {
          try {
            if (signal?.aborted) return null;
            return await window.api.cache.song.fetch(cacheKey, "streaming", source, preloadId);
          } catch (err) {
            console.warn("[cache] 流媒体缓存失败", err);
            return null;
          }
        };
      }
      return result;
    } catch (err) {
      reportLoadError(err instanceof Error ? err.message : String(err), options);
      return null;
    }
  }
  // 在线源（netease / qqmusic / kugou）
  if (isOnlinePlatform(track.source)) {
    try {
      const resolved = await resolveOnlineUrl(track, songLevel, options);
      if (!resolved.ok) {
        reportLoadError(resolved.errorCode, options);
        return null;
      }
      const url = resolved.url;
      const result: ResolvedTrackSource = {
        source: url,
        refreshAt: resolved.refreshAt,
        fromCache: false,
        provider: resolved.provider,
        pluginId: resolved.pluginId,
        ...(resolved.quality ? { quality: resolved.quality } : {}),
        ...(resolved.isFallback !== undefined ? { isFallback: resolved.isFallback } : {}),
      };
      if (cacheEnabled && !resolved.isTrial) {
        result.cacheRequest = async (preloadId, signal) => {
          if (signal?.aborted) return null;
          if (resolved.refreshAt != null && resolved.refreshAt <= Date.now()) return null;
          return window.api.cache.song.fetch(cacheKey, track.source, url, preloadId);
        };
      }
      return result;
    } catch (err) {
      reportLoadError(err instanceof Error ? err.message : String(err), options);
      return null;
    }
  }
  return null;
};
