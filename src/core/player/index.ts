import type {
  IpcResponse,
  LoadResult,
  PlayerEvent,
  PlaybackFailure,
  PlaybackContext,
  PlayerState,
  RepeatMode,
  ShuffleMode,
  Track,
  TrackDetail,
} from "@shared/types/player";
import { AUTOMIX_LOOKAHEAD_MS, TRANSITION_LOOKAHEAD_MS } from "@shared/constants/playback";
import type { PlaybackTransitionMode } from "@shared/types/automix";
import type { TagEditRequest, TagWriteOutcome } from "@shared/types/tagEditor";
import type { PersonalFmOptions } from "@shared/types/platform/netease";
import { resolveTrackCover } from "@shared/utils/track";
import { handleEvent } from "./events";
import { settleTrackEnd } from "./settlement";
import {
  getPendingExpiredStopGeneration,
  hasPendingExpiredStop,
  isCurrentPendingExpiredStop,
} from "./autoClosePending";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import { useUserStore } from "@/stores/user";
import { useStreamingStore } from "@/stores/streaming";
import { usePluginsStore } from "@/stores/plugins";
import { useHistoryStore } from "@/stores/history";
import { useLibraryStore } from "@/stores/library";
import * as queue from "@/stores/queue";
import * as fm from "./fm";
import * as heartMode from "./heartMode";
import * as playback from "@/services/playback";
import * as lyricLoader from "@/services/lyric/loader";
import * as coverLoader from "@/services/coverLoader";
import * as abLoop from "@/services/abLoop";
import * as autoClose from "@/services/autoClose";
import * as cacheScheduler from "@/services/cacheScheduler";
import { getDeviceVolume, setDeviceVolume } from "@/services/deviceVolume";
import { resolveTrackSource, type ResolvedTrackSource } from "@/services/audioSource";
import {
  consumePreloadedTrack,
  disposeNextTrackPreload,
  invalidateNextTrackPreload,
  installNextTrackPreloadWatchers,
  beginPreparedTransition,
  peekPreparedTrack,
  finishPreparedTransition,
  scheduleNextTrackPreload,
} from "@/services/nextTrackPreloader";
import { getNextTrackCandidate } from "./candidate";
import { nextPlayMode, resolvePlayMode } from "./playMode";
import { platform } from "@/platform/capabilities";
import { disposePlayStats, installPlayStats, onTrackEnded } from "./stats";
import { useFavorite } from "@/composables/useFavorite";
import { extractColorFromUrl } from "@/utils/color";
import { trackIdentity } from "@/utils/track/identity";
import { handleError, isSkippableError, shouldExplainError } from "@/utils/errors";
import { ErrorCode } from "@shared/types/errors";
import { shouldSkipKeywordTrack } from "@/utils/preset/skipKeywords";
import { toast } from "@/composables/useToast";
import i18n from "@/i18n";
import { beginPreviewOwnership, endPreviewOwnership, invalidatePlaybackPreview } from "./preview";
export { onPlaybackPreviewInvalidated } from "./preview";

/** 加载运行时选项 */
interface LoadRuntimeOptions {
  /** 是否由用户明确点播，自动恢复与重播不授权接管焦点 */
  userInitiated?: boolean;
  /** 待消费的原生预载槽位标识，仅用于首次加载尝试 */
  preparedId?: string;
  /** 是否抑制错误提示 */
  suppressErrorToast?: boolean;
  /** 本次播放的来源上下文 */
  context?: PlaybackContext;
  /** 原生交叉过渡已经完成时直接应用其元数据 */
  transitionResult?: IpcResponse<LoadResult>;
  /** 解码起点和短期地址有效期由本次解析结果决定 */
  startPosition?: number;
  resolved?: ResolvedTrackSource;
  preservePlayback?: boolean;
}

/** 等待原生交接时暂存曲尾，由交接结果确认归属 */
interface ActiveTransition {
  id: string;
  token: number;
  ended?: Extract<PlayerEvent, { type: "ended" }>;
}

/** 单次音源兜底过程的重试状态 */
interface SourceRetryState {
  /** 已下载文件加载失败后不再重复命中 */
  skipDownloaded: boolean;
  skipCache: boolean;
  /** 是否已放弃官方在线接口，后续仅尝试插件 */
  skipOfficialOnline: boolean;
  /** 已尝试且需跳过的插件 ID */
  skippedPluginIds: Set<string>;
}

/** 取址失败时仍可能保留旧音频，加载失败时引擎已被替换 */
type LoadSourceResult =
  | { status: "loaded"; source: ResolvedTrackSource }
  | { status: "unresolved" | "failed"; error?: string }
  | { status: "cancelled" };

/** 引擎 load 竞态 token */
let loadToken = 0;
/** loadTrack 竞态 token */
let trackToken = 0;
/** 每次播放或暂停请求推进一次，迟到的命令结果不能覆盖新操作 */
let intentRevision = 0;

/**
 * 为语音建立当前歌曲与播放意图的临时暂停归属
 * @param token - 语音预览代次
 * @returns 是否建立有效归属
 */
export const beginPlaybackPreview = (token: string): Promise<boolean> =>
  beginPreviewOwnership(token, { track: trackToken, revision: intentRevision });

/**
 * 结束语音预览，仅恢复仍属于原歌曲与意图的输出
 * @param token - 结束的预览代次
 * @param resume - 是否请求恢复原音乐
 */
export const endPlaybackPreview = (token: string, resume: boolean): Promise<void> =>
  endPreviewOwnership(token, resume, { track: trackToken, revision: intentRevision });
/** 异步播放请求代次，FM / 心动等 await 返回后据此丢弃过期响应 */
let asyncPlaybackGeneration = 0;
/** 用户播放意图独立于引擎自然结束或故障时发出的状态 */
let playRequested: boolean | undefined;
let stoppedByUser = false;
/** 渲染层发起的暂停命令尚未落盘（含淡出窗口）时的并发计数，避免迟到的 playing 状态反写意图 */
let pauseInFlight = 0;
/** 原生预置自动切歌后尚未真正推进过进度，若此时刷新直链失败应像初次切歌失败一样自动跳过 */
let adoptedPendingStart = false;
/** 仅在等待原生加载响应期间暂存故障，由响应中的代次确认归属 */
let pendingLoad: { failure?: PlaybackFailure; ended?: number } | undefined;
/** 仅为当前媒体加载完成保留一次明确 Play，取消或首次加载失败后作废 */
let pendingManualPlay: { revision: number; trackToken: number; loadToken?: number } | undefined;
let activeSourceProvider: ResolvedTrackSource["provider"] | undefined;
/** 当前正在使用的歌曲缓存键，用于播放期故障时精确淘汰 */
let activeSourceCacheKey: string | undefined;
let activeTransition: ActiveTransition | undefined;
let lastLoggedTransitionId: string | null = null;
/** 连续播放失败计数，实际播放推进后重置 */
let consecutiveFailures = 0;
/** 本轮失败链里已经解释过的错误码，避免整队受限歌曲逐条弹同一条提示 */
let explainedError: string | undefined;
/** 连续失败硬上限 */
const MAX_CONSECUTIVE_FAILURES = 5;
/** 失败后跳下一首的节流延迟（毫秒） */
const SKIP_ON_ERROR_DELAY_MS = 1000;
/** FM 模式连续跳过关键词曲目的最大步数，避免池子持续命中时无限拉取 */
const MAX_KEYWORD_SKIP_FM_STEPS = 20;

/**
 * 推进异步播放请求代次，作废在途的 FM / 心动等请求
 * @returns 本次请求代次，供 await 返回后核验是否仍是最新用户操作
 */
const beginAsyncPlaybackRequest = (): number => ++asyncPlaybackGeneration;

/** 正在执行的到期立即停清理，供并发播放请求合流 */
let pendingExpiredStopTask: Promise<void> | null = null;

/**
 * 处理已到期的定时关闭停播请求
 *
 * 冷启动恢复与运行中到期停播共用：确认 pause 成功才清理定时状态，失败保留到期事实供重试
 * @param activePlayback - 是否已知引擎正在播放，此时 pause 失败必须保留事实以便重试
 * @returns 是否因到期立即停而拦截了本次播放
 */
export const stopForExpiredAutoClose = async (activePlayback: boolean): Promise<boolean> => {
  if (!hasPendingExpiredStop()) return false;
  if (!pendingExpiredStopTask) {
    const pendingGeneration = getPendingExpiredStopGeneration();
    pendingExpiredStopTask = (async () => {
      const status = useStatusStore();
      const previousState = status.state;
      const wasPlaying = activePlayback || previousState === "playing";
      invalidatePlaybackOperation();
      invalidateNextTrackPreload();
      clearNetworkRecoveryRetry();
      playRequested = false;
      adoptedPendingStart = false;
      status.trackLoading = false;
      status.state = "paused";
      playback.setPlaying(false);
      let stopped = false;
      try {
        const result = await window.api.player.pause();
        stopped = result?.success !== false;
      } catch {
        stopped = false;
      }
      if (stopped || !wasPlaying) {
        // 只有仍属同一次到期操作才清理，避免旧 pause 成功误清用户新设定的定时关闭
        if (isCurrentPendingExpiredStop(pendingGeneration)) autoClose.cancel();
        return;
      }
      // 引擎仍在播：恢复展示状态并保留到期事实，下一次播放入口继续拦截
      status.state = previousState;
      playback.setPlaying(previousState === "playing");
      playRequested = true;
    })().finally(() => {
      pendingExpiredStopTask = null;
    });
  }
  await pendingExpiredStopTask;
  return true;
};

/**
 * 单曲级失败兜底
 * 达到连续失败上限 / 队列长度则交 onQueueEnded 停下
 * @param myToken - 调用方进入失败路径时的 token 快照
 * @param autoPlay - 跳曲后是否自动播放
 * @param error - 本次失败的错误码，用于在连续失败链开头告知用户原因
 */
const skipOnFailure = async (myToken: number, autoPlay = true, error?: string): Promise<void> => {
  consecutiveFailures++;
  // 会员/版权限制属于客观原因，同一失败链里每种原因只提示一次，避免整张受限歌单逐条刷屏
  const explainable = !!error && shouldExplainError(error);
  const explained = explainable && error !== explainedError;
  if (explained && error) {
    handleError(error);
    explainedError = error;
  }
  if (
    consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ||
    (!useStatusStore().fmMode && consecutiveFailures >= queue.queueLength.value)
  ) {
    const reachedMax = consecutiveFailures >= MAX_CONSECUTIVE_FAILURES;
    consecutiveFailures = 0;
    explainedError = undefined;
    await onQueueEnded();
    // 已说明本次原因时不再追加笼统的播放失败提示
    if (reachedMax) {
      handleError(ErrorCode.MAX_CONSECUTIVE_FAILURES);
    } else if (!explained && !explainable) {
      handleError(ErrorCode.PLAYBACK_FAILED);
    }
    return;
  }
  setTimeout(() => {
    if (myToken === trackToken) nextTrack(playRequested ?? autoPlay, false);
  }, SKIP_ON_ERROR_DELAY_MS);
};

/** load() 的结果；失败时附带错误码，跳曲决策交给调用方 */
export type LoadOutcome =
  | { ok: true; track: Track | null }
  | { ok: false; error?: string; httpStatus?: number; position?: number };

/**
 * 切歌通用前置
 * @param duration - 新歌时长（毫秒），未知时传 0
 * @param anchor - 已经播放的新曲锚点，交接时保持源时间连续
 */
const resetForLoad = (duration: number, anchor?: LoadResult["playback"]): void => {
  const status = useStatusStore();
  status.trackLoading = true;
  status.transitioning = false;
  const position = anchor
    ? anchor.position +
      (anchor.state === "playing" ? Math.max(0, Date.now() - anchor.timestamp) * anchor.speed : 0)
    : 0;
  status.position = Math.min(position, duration > 0 ? duration : Infinity);
  status.duration = duration;
  playback.setDuration(duration);
  if (anchor) playback.setSpeed(anchor.speed);
  playback.setPlaying(anchor?.state === "playing");
  playback.setCurrentTime(status.position, { force: true });
  // 上一首未达到缓存触发阈值的请求丢弃
  cacheScheduler.cancel();
};

/**
 * 加载音频源
 * @param source - 音频文件路径或网络地址
 * @param autoPlay - 是否自动播放
 * @param meta - 渲染层下发给主进程的权威 Track（用于 SMTC/托盘）
 * @param options - 加载时的内部控制项，可携带待消费的预载槽位标识
 * @returns 加载成功时返回更新后的歌曲，失败时返回错误信息
 */
export const load = async (
  source: string,
  autoPlay = true,
  meta?: Track,
  options: LoadRuntimeOptions = {},
): Promise<LoadOutcome> => {
  const status = useStatusStore();
  const token = ++loadToken;
  const ownerTrackToken = trackToken;
  const revision = intentRevision;
  if (
    pendingManualPlay?.trackToken === ownerTrackToken &&
    pendingManualPlay.revision === revision &&
    pendingManualPlay.loadToken === undefined
  ) {
    pendingManualPlay.loadToken = token;
  }
  const pending: NonNullable<typeof pendingLoad> = {};
  pendingLoad = pending;
  // 切歌即清空 AB 循环（per-song 状态）
  if (!options.preservePlayback) abLoop.reset();
  // 清除上一次 seek 残留
  seekTarget = null;
  playback.setSeeking(false);
  resetForLoad(meta?.duration ?? 0, options.transitionResult?.data?.playback);
  // 非本地并行歌词与取色
  const isOnline = meta?.source !== "local";
  if (isOnline && !options.preservePlayback) {
    void lyricLoader.loadForTrack(null);
    extractColorFromUrl(resolveTrackCover(meta) ?? null);
    if (meta) void coverLoader.loadCoverForTrack(meta);
  }
  try {
    const result =
      options.transitionResult ??
      (await window.api.player.load(source, {
        autoPlay,
        userInitiated: options.userInitiated === true,
        meta,
        context: options.context,
        preparedId: options.preparedId,
        ...(options.resolved?.refreshAt != null ? { refreshAt: options.resolved.refreshAt } : {}),
        ...(options.startPosition != null ? { startPosition: options.startPosition } : {}),
        ...(options.preservePlayback ? { preservePlayback: true } : {}),
      }));
    // 竞态保护
    if (token !== loadToken) return { ok: false };
    if (pending.failure && pending.failure.generation === result.data?.generation) {
      const failure = pending.failure;
      lastFailureGeneration = failure.generation;
      status.state = "stopped";
      return {
        ok: false,
        error: failure.error,
        httpStatus: failure.httpStatus,
        position: failure.position,
      };
    }
    if (result.success && result.data) {
      const { detail, mediaInfo } = result.data;
      const media = useMediaStore();
      // 把引擎提取的 mediaInfo 与已有 Track 合并；身份字段保留
      media.enrichTrack(mediaInfo, detail);
      const enriched = media.track;
      // 更新队列中的 Track 元数据
      if (enriched) {
        queue.updateQueueTracks([enriched]);
      }
      // 避免重复请求
      if (!isOnline) {
        lyricLoader.loadForTrack(detail);
        extractColorFromUrl(resolveTrackCover(enriched) ?? null);
        if (enriched) void coverLoader.loadCoverForTrack(enriched);
      }
      const dur = enriched?.duration ?? mediaInfo.duration;
      status.duration = dur;
      status.state = result.data.playback?.state ?? (autoPlay ? "playing" : "paused");
      status.currentSource = source;
      activeSourceProvider = options.resolved?.provider;
      activeSourceCacheKey =
        options.resolved?.provider === "cache" ? options.resolved.cacheKey : undefined;
      playback.setDuration(dur);
      playback.setPlaying(status.state === "playing");
      if (result.data.playback) {
        status.speed = result.data.playback.speed;
        status.position = options.transitionResult
          ? playback.getCurrentTime()
          : playback.setCurrentTime(result.data.playback.position, { force: true });
        media.updateLyricIndex(status.position + status.lyricOffsetMs);
      } else if (options.startPosition != null) {
        status.position = playback.setCurrentTime(options.startPosition, { force: true });
      }
      const userInitiated =
        pendingManualPlay?.revision === intentRevision &&
        pendingManualPlay.trackToken === ownerTrackToken &&
        pendingManualPlay.loadToken === token;
      if (revision !== intentRevision || userInitiated) {
        status.trackLoading = false;
        if (playRequested && status.state === "paused") {
          pendingManualPlay = undefined;
          await play(userInitiated);
        } else if (playRequested === false && status.state === "playing") await pause();
      }
      if (
        pending.ended !== undefined &&
        pending.ended === result.data.generation &&
        token === loadToken
      ) {
        status.trackLoading = false;
        void handleEvent({ type: "ended", generation: pending.ended });
      }
      return { ok: true, track: enriched };
    }
    status.state = "idle";
    lyricLoader.loadForTrack(null);
    if (result.error && !options.suppressErrorToast) handleError(result.error);
    return { ok: false, error: result.error, httpStatus: result.httpStatus };
  } finally {
    if (pendingManualPlay?.loadToken === token) pendingManualPlay = undefined;
    if (pendingLoad === pending) pendingLoad = undefined;
    if (token === loadToken) status.trackLoading = false;
  }
};

/**
 * 插件音源在网络层失败时仍值得换下一个插件
 * 插件返回的地址常常已经失效，失败发生在取址之后，因此按可换源处理
 */
const PLUGIN_FALLBACK_ERRORS = new Set<string>([
  ErrorCode.NETWORK_ERROR,
  ErrorCode.NETWORK_TIMEOUT,
  ErrorCode.PLAYBACK_FAILED,
]);

/** 本地缓存文件已无法可靠播放的错误集合 */
const CACHE_EVICTION_ERRORS = new Set<string>([
  ErrorCode.FILE_NOT_FOUND,
  ErrorCode.FILE_NO_AUDIO_STREAM,
  ErrorCode.FILE_DECODE_ERROR,
  ErrorCode.PLAYBACK_FAILED,
]);

/**
 * 淘汰一条损坏的歌曲缓存
 * @param cacheKey - 当前音源对应的缓存键
 */
const evictCachedTrackSource = async (cacheKey: string | undefined): Promise<void> => {
  if (!cacheKey) return;
  try {
    await window.api.cache?.song?.evict?.(cacheKey);
  } catch (error) {
    console.warn("[player] 淘汰歌曲缓存失败", cacheKey, error);
  }
};

/**
 * 判断本次失败是否允许继续尝试后续音源
 * 非插件来源保持原有可跳曲错误集合，避免把网络抖动放大成换源
 * @param resolved - 本次加载使用的音源
 * @param error - 本次加载的错误码
 * @returns 是否可继续换源
 */
const canFallbackSource = (resolved: ResolvedTrackSource, error: string | undefined): boolean => {
  if (!error) return false;
  if (resolved.provider === "cache") {
    return error === ErrorCode.PLAYBACK_FAILED || isSkippableError(error);
  }
  if (resolved.provider === "plugin") {
    return isSkippableError(error) || PLUGIN_FALLBACK_ERRORS.has(error);
  }
  return isSkippableError(error);
};

/**
 * 记录可继续兜底的音源失败
 * @param resolved - 本次加载使用的音源
 * @param retry - 当前重试状态
 * @returns 是否还有可尝试的后续音源
 */
const markRetryableSourceFailure = (
  resolved: ResolvedTrackSource,
  retry: SourceRetryState,
): boolean => {
  if (resolved.provider === "download" && !retry.skipDownloaded) {
    retry.skipDownloaded = true;
    return true;
  }
  if (resolved.provider === "cache" && !retry.skipCache) {
    retry.skipCache = true;
    return true;
  }
  if (resolved.provider === "official" && !retry.skipOfficialOnline) {
    retry.skipOfficialOnline = true;
    return true;
  }
  if (resolved.provider === "plugin" && resolved.pluginId) {
    retry.skippedPluginIds.add(resolved.pluginId);
    return true;
  }
  return false;
};

/**
 * 判断媒体地址被拒绝后是否可以重新取址，流媒体服务器仅在认证失效时刷新会话
 * @param track - 正在播放的歌曲
 * @param failure - 播放失败或媒体响应状态
 * @returns 是否允许为当前来源刷新地址
 */
const canRefreshUrl = (track: Track, failure: { error?: string; httpStatus?: number }): boolean => {
  if (track.source === "local") return false;
  if (track.source === "streaming") return failure.httpStatus === 401;
  return (
    failure.error === ErrorCode.MEDIA_URL_EXPIRED ||
    failure.httpStatus === 401 ||
    failure.httpStatus === 403 ||
    failure.httpStatus === 410
  );
};

/** 播放途中发生网络断流、超时或直链被拒时允许原地重取地址续播 */
const MID_PLAYBACK_RECOVERABLE_ERRORS = new Set<string>([
  ErrorCode.NETWORK_ERROR,
  ErrorCode.NETWORK_TIMEOUT,
  ErrorCode.PLAYBACK_FAILED,
  ErrorCode.MEDIA_URL_REJECTED,
]);

/**
 * 判断播放进行中收到的原生输入故障是否适合重新取址并从断流位置续播
 *
 * 与首次加载时的 `canRefreshUrl` 区分：首次加载遇到网络故障不应放大成重复请求或自动换源，
 * 但已经在播的在线/流媒体曲目遇到切网、超时、CDN 断连时，重取地址并定位到断流点续播
 * 能避免无声停播；仍受 `sourceRecovery` 单位置单次恢复上限约束，不会无限循环
 * @param track - 正在播放的歌曲
 * @param failure - 原生播放故障
 * @returns 是否允许原地重连续播
 */
const canRecoverMidPlayback = (
  track: Track,
  failure: { error?: string; httpStatus?: number; generation?: number },
): boolean => {
  if (track.source === "local" || failure.generation === undefined) return false;
  if (failure.error && MID_PLAYBACK_RECOVERABLE_ERRORS.has(failure.error)) return true;
  if (track.source !== "streaming" && (failure.httpStatus === 404 || failure.httpStatus === 410)) {
    return true;
  }
  return false;
};

/**
 * 在当前播放请求内依次尝试可用的歌曲来源
 * @param track - 待播放的歌曲
 * @param options - 本次加载的上下文、起点和已尝试来源
 * @returns 加载结果或被新操作取代的状态
 */
const loadTrackSourceWithFallback = async (
  track: Track,
  options: LoadRuntimeOptions & {
    failedProvider?: ResolvedTrackSource["provider"];
    refreshing?: boolean;
  } = {},
): Promise<LoadSourceResult> => {
  const token = trackToken;
  const retry: SourceRetryState = {
    skipDownloaded: options.failedProvider === "download",
    skipCache: options.failedProvider === "cache",
    skipOfficialOnline: false,
    skippedPluginIds: new Set(),
  };
  let initial = options.resolved;
  let refreshed = options.refreshing ?? false;
  let startPosition = options.startPosition;
  let lastFailure: LoadSourceResult | undefined;
  let userInitiated = options.userInitiated === true;
  while (true) {
    useStatusStore().trackLoading = true;
    let resolutionError: string | undefined;
    const preparedId = initial ? options.preparedId : undefined;
    const transitionResult = initial ? options.transitionResult : undefined;
    const resolved =
      initial ??
      (await resolveTrackSource(track, {
        silent: true,
        onError: (error) => {
          resolutionError = error;
        },
        skipDownloaded: retry.skipDownloaded,
        skipCache: retry.skipCache,
        skipOfficialOnline: retry.skipOfficialOnline,
        skipPluginIds: [...retry.skippedPluginIds],
      }));
    initial = undefined;
    if (token !== trackToken) return { status: "cancelled" };
    if (!resolved) return lastFailure ?? { status: "unresolved", error: resolutionError };
    const result = await load(resolved.source, playRequested ?? true, track, {
      ...options,
      userInitiated,
      resolved,
      preparedId,
      transitionResult,
      startPosition,
      suppressErrorToast: true,
    });
    userInitiated = false;
    if (token !== trackToken) return { status: "cancelled" };
    if (result.ok) return { status: "loaded", source: resolved };
    lastFailure = {
      status: "failed",
      error:
        result.error === ErrorCode.MEDIA_URL_EXPIRED ? ErrorCode.PLAYBACK_FAILED : result.error,
    };
    if (
      resolved.provider === "cache" &&
      resolved.cacheKey &&
      result.error &&
      CACHE_EVICTION_ERRORS.has(result.error)
    ) {
      await evictCachedTrackSource(resolved.cacheKey);
    }
    // 流媒体首次加载的认证刷新由主进程负责
    if (
      !refreshed &&
      (track.source !== "streaming" || result.position !== undefined) &&
      canRefreshUrl(track, result)
    ) {
      refreshed = true;
      startPosition = result.position ?? startPosition;
      sourceRecovery = { token, position: startPosition ?? 0, succeeded: true };
      continue;
    }
    if (!canFallbackSource(resolved, result.error) || !markRetryableSourceFailure(resolved, retry))
      return lastFailure;
  }
};

/** 跳过关键词曲目后得到的目标与来源上下文 */
interface KeywordSkipResult {
  /** 可播放目标曲目 */
  track: Track;
  /** 目标曲目在队列中对应的播放上下文 */
  context?: PlaybackContext;
  /** 目标曲目沿用的自动播放意图 */
  autoPlay: boolean;
}

/**
 * 跳过关键词曲目并用有界迭代推进到下一首可播放目标
 * @param myToken - 本次加载操作令牌，被新操作取代时立即停止推进
 * @param autoPlay - 本轮跳过沿用的自动播放意图
 * @returns 目标曲目与上下文；全部命中、被取消或预算用尽时返回 null
 */
const resolveAfterSkippedKeywordTrack = async (
  myToken: number,
  autoPlay: boolean,
): Promise<KeywordSkipResult | null> => {
  const status = useStatusStore();
  const revision = intentRevision;
  const generation = asyncPlaybackGeneration;
  const maxSteps = status.fmMode ? MAX_KEYWORD_SKIP_FM_STEPS : Math.max(1, queue.queueLength.value);
  const isStale = (): boolean =>
    myToken !== trackToken || revision !== intentRevision || generation !== asyncPlaybackGeneration;
  for (let step = 0; step < maxSteps; step++) {
    if (isStale()) return null;
    const settings = useSettingsStore();
    if (status.fmMode) {
      const next = await fm.next();
      if (isStale()) return null;
      if (!next) return null;
      if (
        settings.preset.skipKeywordsSongs &&
        shouldSkipKeywordTrack(next, settings.preset.skipTrackKeywords)
      )
        continue;
      return { track: next, context: undefined, autoPlay };
    }
    if (queue.queueLength.value === 0) return null;
    // 与 nextTrack 的队列推进规则保持一致：末尾按随机/循环模式回绕
    if (status.playIndex >= queue.queueLength.value - 1) {
      if (status.shuffleMode === "on" && queue.queueLength.value > 1) {
        queue.shuffleQueue(status.playIndex);
        status.playIndex = 1;
      } else {
        status.playIndex = 0;
      }
    } else {
      status.playIndex++;
    }
    const candidate = status.currentTrack;
    if (!candidate) return null;
    if (
      settings.preset.skipKeywordsSongs &&
      shouldSkipKeywordTrack(candidate, settings.preset.skipTrackKeywords)
    ) {
      if (status.heartMode) heartMode.onTrackSelected(candidate);
      continue;
    }
    return { track: candidate, context: status.currentPlaybackContext, autoPlay };
  }
  // 整队或 FM 连续命中：停止等待用户处理，避免无界自动切歌
  await onQueueEnded();
  return null;
};

/**
 * 加载指定 Track 到播放器
 * 乐观选中即记录心动访问，快速切歌时只有最后一次音频加载生效
 * @param track - 要播放的 Track，为 null 时忽略
 * @param context - 本次播放的来源上下文
 * @param autoPlay - 是否自动播放，暂停态恢复（如源失效跳曲）时传 false，全程不发声
 * @param options - 可选的预载交接、重播标记和播放起点
 */
const loadTrack = async (
  track: Track | null,
  context?: PlaybackContext,
  autoPlay = true,
  options: LoadRuntimeOptions & { restart?: boolean } = {},
): Promise<void> => {
  if (!track) return;
  const status = useStatusStore();
  // 先抢占令牌：跳过关键词的异步推进期间也必须能被新操作取消
  const myToken = invalidatePlaybackOperation();
  // 任何新的加载都会作废在途的 FM / 心动异步请求
  beginAsyncPlaybackRequest();
  clearNetworkRecoveryRetry();
  playRequested = autoPlay;
  if (autoPlay && hasPendingExpiredStop()) {
    if (await stopForExpiredAutoClose(status.isPlaying)) {
      // 目标曲目尚未装载：清掉旧来源引用，用户下一次播放时按当前队列曲目重新加载
      status.currentSource = null;
      return;
    }
    // 等待停播清理期间用户已切换或停止
    if (myToken !== trackToken) return;
  }
  let target = track;
  let targetContext = context;
  let targetAutoPlay = autoPlay;
  let targetOptions = options;
  // 跳过指定关键词歌曲
  const settings = useSettingsStore();
  if (
    settings.preset.skipKeywordsSongs &&
    shouldSkipKeywordTrack(track, settings.preset.skipTrackKeywords)
  ) {
    if (status.heartMode) heartMode.onTrackSelected(track);
    const resolved = await resolveAfterSkippedKeywordTrack(myToken, autoPlay);
    if (!resolved || myToken !== trackToken) return;
    target = resolved.track;
    targetContext = resolved.context;
    targetAutoPlay = resolved.autoPlay;
    targetOptions = {};
  }
  const { transitionResult, restart } = targetOptions;
  // 等待异步推进期间用户可能已手动暂停，不能用旧的自动播放意图覆盖
  playRequested = playRequested === false ? false : targetAutoPlay;
  stoppedByUser = false;
  adoptedPendingStart = false;
  activeSourceProvider = undefined;
  activeSourceCacheKey = undefined;
  lastFailureGeneration = undefined;
  // 消费预载结果
  const preloaded = transitionResult ? null : consumePreloadedTrack(target);
  // 乐观更新
  const media = useMediaStore();
  media.setTrack(target);
  media.setPlaybackContext(targetContext);
  if (status.heartMode) heartMode.onTrackSelected(target);
  lyricLoader.beginLoad();
  resetForLoad(target.duration ?? 0, transitionResult?.data?.playback);
  // Android prepare 直接替换媒体项，提前 stop 会放弃自动换曲仍持有的焦点
  if (platform !== "android" && !transitionResult && !preloaded?.preparedId) {
    void window.api.player.stop();
  }
  try {
    const loaded = await loadTrackSourceWithFallback(target, {
      ...targetOptions,
      context: targetContext,
      resolved: targetOptions.resolved ?? preloaded?.source ?? undefined,
      preparedId: preloaded?.preparedId,
    });
    if (loaded.status === "cancelled" || myToken !== trackToken) return;
    if (loaded.status === "loaded") {
      // 装载成功不等于真正发声：连续失败预算留到进度真正推进时再清零（见 confirmPlaybackProgress），
      // 否则「装上了但一直不出声」的坏源会无限跳曲
      void useHistoryStore().record(target);
      if (loaded.source.cacheRequest) {
        cacheScheduler.schedule(target.id, loaded.source.cacheRequest);
      }
      scheduleNextTrackPreload();
      return;
    }
    if (loaded.status === "unresolved") {
      status.currentSource = null;
      status.state = "idle";
      void window.api.player.stop();
      useMediaStore().setLyric(null, null);
    }
    if (loaded.error && !restart && isSkippableError(loaded.error)) {
      await skipOnFailure(myToken, targetAutoPlay, loaded.error);
    } else if (loaded.error) {
      handleError(loaded.error);
      if (
        targetAutoPlay &&
        !stoppedByUser &&
        playRequested !== false &&
        target.source !== "local" &&
        (loaded.error === ErrorCode.NETWORK_ERROR || loaded.error === ErrorCode.NETWORK_TIMEOUT)
      ) {
        // 切歌当下刚好撞上瞬时断网或加载超时：提示一次错误并挂起退避与联网自动续播，恢复联网后自动起播
        scheduleNetworkRecoveryRetry(
          target,
          targetOptions.startPosition ?? 0,
          loaded.error,
          undefined,
          Boolean(restart),
          undefined,
          true,
        );
      }
    }
  } finally {
    if (myToken === trackToken) status.trackLoading = false;
  }
};

/**
 * 热替换当前播放
 * 切换在线音质、或在线 URL 过期时调用：重新解析 URL 并从当前进度续播
 * @param forcePlay - 指定重载后的播放意图
 * @param position - 换源后恢复的展示位置
 * @param failedProvider - 应跳过的损坏磁盘音源类型
 * @param restart - 是否为新一轮单曲重播
 * @returns 是否成功加载或由新的播放操作接管
 */
export const reloadCurrentTrack = async (
  forcePlay?: boolean,
  position = Math.round(playback.getCurrentTime()),
  failedProvider?: ResolvedTrackSource["provider"],
  restart = false,
  options: { silentError?: boolean; fallbackSourceUrl?: string } = {},
): Promise<boolean> => {
  const media = useMediaStore();
  const track = media.track;
  if (!track || track.source === "local") return false;
  const status = useStatusStore();
  // 切音质或换源会发起新的播放操作，在途 FM / 心动响应回来后必须失效
  beginAsyncPlaybackRequest();
  const wantsPlay = forcePlay ?? (status.trackLoading ? playRequested : status.isPlaying) ?? false;
  if (wantsPlay && hasPendingExpiredStop() && (await stopForExpiredAutoClose(status.isPlaying)))
    return false;
  playRequested = wantsPlay;
  // 抢占加载令牌，与 loadTrack 互相取消
  const myToken = invalidatePlaybackOperation();
  invalidateNextTrackPreload();
  // resolveTrackSource 联网解析较慢，先置加载态，让播放键立即给出反馈
  status.trackLoading = true;
  const loaded = await loadTrackSourceWithFallback(track, {
    context: media.playbackContext,
    startPosition: position,
    failedProvider,
    preservePlayback: !restart,
    refreshing: true,
  });
  // 被更新的加载接管：由它负责结果，不算本次失败
  if (loaded.status === "cancelled") return true;
  if (loaded.status !== "loaded") {
    // 联网恢复瞬间若取址接口或第三方插件仍在故障冷却，但断流前正在播的直链未报 403/410，
    // 直接按原直链从断点重连一次，避免明明网络已恢复却被插件冷却锁死 120 秒
    if (
      loaded.status === "unresolved" &&
      options.fallbackSourceUrl &&
      myToken === trackToken &&
      !stoppedByUser &&
      playRequested !== false
    ) {
      const reused = await load(options.fallbackSourceUrl, playRequested ?? true, track, {
        context: media.playbackContext,
        startPosition: position,
        preservePlayback: !restart,
        suppressErrorToast: true,
      });
      if (myToken !== trackToken) return true;
      if (reused.ok) {
        scheduleNextTrackPreload();
        return true;
      }
    }
    status.trackLoading = false;
    if (loaded.error === ErrorCode.LOAD_SUPERSEDED) return false;
    // 单纯取址失败时旧流可能仍在播放
    if (loaded.status === "failed") {
      status.state = "paused";
      playback.setPlaying(false);
      status.position = playback.setCurrentTime(position, { force: true });
    }
    if (!options.silentError) handleError(loaded.error ?? ErrorCode.PLAYBACK_FAILED);
    return false;
  }
  if (loaded.source.cacheRequest) cacheScheduler.schedule(track.id, loaded.source.cacheRequest);
  scheduleNextTrackPreload();
  return true;
};

/** 播放在途断网后的退避重试节奏（毫秒），覆盖切网、电梯与弱网抖动 */
const NETWORK_RECOVERY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000] as const;

/** 断网后等待系统联网事件自动续播的最长窗口（10 分钟） */
const NETWORK_RECOVERY_ONLINE_WAIT_MS = 10 * 60 * 1000;

/** 正在等待网络恢复续播的状态 */
interface NetworkRecoverySession {
  trackId: string;
  position: number;
  error: string;
  brokenDiskSource?: ResolvedTrackSource["provider"];
  fallbackSourceUrl?: string;
  restart: boolean;
  attempt: number;
  inFlight: boolean;
  retryOnOnline: boolean;
  notified: boolean;
  timer?: ReturnType<typeof setTimeout>;
  expireTimer?: ReturnType<typeof setTimeout>;
  onOnline?: () => void;
}

let networkRecovery: NetworkRecoverySession | null = null;

/** 取消在途的断网退避重试与联网监听，用户主动暂停、停止、播放或切歌时调用 */
const clearNetworkRecoveryRetry = (): void => {
  const session = networkRecovery;
  if (!session) return;
  networkRecovery = null;
  if (session.timer !== undefined) clearTimeout(session.timer);
  if (session.expireTimer !== undefined) clearTimeout(session.expireTimer);
  if (session.onOnline && typeof window !== "undefined") {
    window.removeEventListener("online", session.onOnline);
  }
};

/**
 * 执行一次断网续播尝试；成功即清会话，失败则按退避或联网事件继续等待
 * @param session - 当前断网续播会话
 * @param fromOnlineEvent - 是否由系统联网事件触发
 */
const runNetworkRecoveryAttempt = async (
  session: NetworkRecoverySession,
  fromOnlineEvent: boolean,
): Promise<void> => {
  if (networkRecovery !== session) return;
  if (session.timer !== undefined) {
    clearTimeout(session.timer);
    session.timer = undefined;
  }
  const track = useMediaStore().track;
  const status = useStatusStore();
  if (!track || track.id !== session.trackId || stoppedByUser || playRequested === false) {
    clearNetworkRecoveryRetry();
    return;
  }
  if (session.inFlight || status.trackLoading) {
    if (fromOnlineEvent) session.retryOnOnline = true;
    return;
  }
  session.inFlight = true;
  session.retryOnOnline = false;
  const ok = await reloadCurrentTrack(
    true,
    session.position,
    session.brokenDiskSource,
    session.restart,
    {
      silentError: true,
      fallbackSourceUrl: fromOnlineEvent ? session.fallbackSourceUrl : undefined,
    },
  );
  session.inFlight = false;
  if (networkRecovery !== session) return;
  if (ok) {
    sourceRecovery = { token: trackToken, position: session.position, succeeded: true };
    clearNetworkRecoveryRetry();
    return;
  }
  sourceRecovery = { token: trackToken, position: session.position, succeeded: false };
  if (session.retryOnOnline) {
    session.retryOnOnline = false;
    void runNetworkRecoveryAttempt(session, true);
    return;
  }
  if (!fromOnlineEvent) session.attempt += 1;
  const nextDelay = NETWORK_RECOVERY_DELAYS_MS[session.attempt];
  if (nextDelay !== undefined) {
    session.timer = setTimeout(() => {
      void runNetworkRecoveryAttempt(session, false);
    }, nextDelay);
    return;
  }
  // 定时退避耗尽后提示一次错误，但保留联网事件监听：走出电梯/地铁连上网时仍可自动续播
  if (!session.notified) {
    session.notified = true;
    handleError(session.error);
  }
};

/**
 * 为播放在途遇到的瞬时网络故障建立退避与联网自动续播会话
 * @param track - 当前播放曲目
 * @param position - 断流位置（毫秒）
 * @param error - 归类后的网络错误码
 * @param brokenDiskSource - 需要跳过的损坏本地缓存源
 * @param restart - 是否为单曲重播
 */
const scheduleNetworkRecoveryRetry = (
  track: Track,
  position: number,
  error: string,
  brokenDiskSource: ResolvedTrackSource["provider"] | undefined,
  restart: boolean,
  fallbackSourceUrl?: string,
  alreadyNotified = false,
): void => {
  clearNetworkRecoveryRetry();
  const session: NetworkRecoverySession = {
    trackId: track.id,
    position,
    error,
    brokenDiskSource,
    fallbackSourceUrl,
    restart,
    attempt: 0,
    inFlight: false,
    retryOnOnline: false,
    notified: alreadyNotified,
  };
  networkRecovery = session;
  session.timer = setTimeout(() => {
    void runNetworkRecoveryAttempt(session, false);
  }, NETWORK_RECOVERY_DELAYS_MS[0]);
  if (typeof window !== "undefined") {
    const onOnline = (): void => {
      void runNetworkRecoveryAttempt(session, true);
    };
    session.onOnline = onOnline;
    window.addEventListener("online", onOnline);
  }
  session.expireTimer = setTimeout(() => {
    if (networkRecovery === session) clearNetworkRecoveryRetry();
  }, NETWORK_RECOVERY_ONLINE_WAIT_MS);
};

/** 同一次故障只恢复一次，直到新音源实际推进 */
let sourceRecovery: { token: number; position: number; succeeded?: boolean } | null = null;
let lastFailureGeneration: number | undefined;

/**
 * 确认音频输出实际推进后重置连续失败预算
 * @param position - 引擎当前的播放位置
 * @param previousPosition - 上次应用的播放位置
 */
export const confirmPlaybackProgress = (position: number, previousPosition: number): void => {
  if (position > previousPosition) {
    consecutiveFailures = 0;
    explainedError = undefined;
    if (position > 500) adoptedPendingStart = false;
  }
  if (
    sourceRecovery?.token === trackToken &&
    sourceRecovery.succeeded &&
    position > sourceRecovery.position
  ) {
    sourceRecovery = null;
  }
};

/**
 * 将引擎侧主动进入播放态同步回用户播放意图
 *
 * 通知栏、锁屏控件、蓝牙耳机键会直接调用原生 `ExoPlayer.play()` 绕过渲染层 `play()`；
 * 若不把 `playRequested` 同步回 true，后续曲尾结束会被拒播、源错误刷新也会误用 `autoPlay: false`
 * @param state - 引擎推送的最新播放状态
 */
export const syncPlaybackIntent = (state: PlayerState): void => {
  if (state === "playing") {
    if (pauseInFlight > 0) return;
    playRequested = true;
    stoppedByUser = false;
  }
};

/**
 * 暂存先于加载或交接响应到达的曲尾，由所属操作结算
 * @param generation - 发出曲尾事件的原生代次
 */
export const deferTrackEnd = (generation?: number): void => {
  if (activeTransition?.token === trackToken)
    activeTransition.ended = { type: "ended", generation };
  else if (pendingLoad) pendingLoad.ended = generation;
};

/** 是否还有意图进入自然结束后的下一次播放 */
export const shouldContinuePlayback = (): boolean => playRequested !== false;

/**
 * 按真实的输入故障恢复本曲或执行队列的单曲失败策略
 * @param failure - 原生失败分类、位置与代次
 * @param restart - 此故障是否由本曲重播命令触发
 * @returns 是否已恢复同一播放请求
 */
export const recoverFromSourceFailure = async (
  failure: Omit<PlaybackFailure, "generation"> & { generation?: number },
  restart = false,
): Promise<boolean> => {
  const track = useMediaStore().track;
  const status = useStatusStore();
  if (!track || stoppedByUser) return false;
  if (status.trackLoading) {
    if (pendingLoad && failure.generation !== undefined)
      pendingLoad.failure = { ...failure, generation: failure.generation };
    return false;
  }
  if (failure.generation !== undefined) {
    if (failure.generation === lastFailureGeneration) return false;
    lastFailureGeneration = failure.generation;
  }
  const wasPlaying = playRequested ?? (restart || status.isPlaying);
  if (failure.generation !== undefined) {
    status.state = "paused";
    playback.setPlaying(false);
    status.position = playback.setCurrentTime(failure.position, { force: true });
  }
  const error = failure.error;
  const brokenDiskSource =
    (activeSourceProvider === "cache" || activeSourceProvider === "download") &&
    isSkippableError(error)
      ? activeSourceProvider
      : undefined;
  const canReload =
    brokenDiskSource || canRefreshUrl(track, failure) || canRecoverMidPlayback(track, failure);
  const position = failure.position;
  const progressed =
    failure.generation !== undefined &&
    sourceRecovery?.succeeded &&
    position > sourceRecovery.position;
  const isRetryableNetworkFailure =
    wasPlaying &&
    failure.generation !== undefined &&
    track.source !== "local" &&
    (error === ErrorCode.NETWORK_ERROR || error === ErrorCode.NETWORK_TIMEOUT);
  if (canReload && (sourceRecovery?.token !== trackToken || progressed)) {
    if (brokenDiskSource === "cache") await evictCachedTrackSource(activeSourceCacheKey);
    const pending = reloadCurrentTrack(wasPlaying, position, brokenDiskSource, restart, {
      silentError: isRetryableNetworkFailure,
    });
    const recovery: NonNullable<typeof sourceRecovery> = { token: trackToken, position };
    sourceRecovery = recovery;
    recovery.succeeded = await pending;
    if (recovery.succeeded && recovery.token === trackToken) {
      clearNetworkRecoveryRetry();
      return true;
    }
    if (
      isRetryableNetworkFailure &&
      !stoppedByUser &&
      playRequested !== false &&
      useMediaStore().track?.id === track.id
    ) {
      // 首次原地重取刚好撞上断网/切网：挂起有限退避与联网监听，网络恢复后自动从断流点续播
      const fallbackUrl =
        failure.httpStatus === undefined && status.currentSource ? status.currentSource : undefined;
      scheduleNetworkRecoveryRetry(track, position, error, brokenDiskSource, restart, fallbackUrl);
      return false;
    }
    if (
      adoptedPendingStart &&
      position <= 1000 &&
      failure.generation !== undefined &&
      wasPlaying &&
      status.repeatMode !== "one" &&
      !restart &&
      !stoppedByUser &&
      playRequested !== false &&
      useMediaStore().track?.id === track.id &&
      isSkippableError(error)
    ) {
      // 原生预置自动切到新歌后尚未真正出声就失效，且重取直链依然失败：按初次切歌失败跳过到再下一首
      adoptedPendingStart = false;
      await skipOnFailure(trackToken, true, error);
    }
    return false;
  }
  if (
    failure.generation !== undefined &&
    status.repeatMode !== "one" &&
    wasPlaying &&
    isSkippableError(error)
  ) {
    await skipOnFailure(trackToken, true, error);
  } else {
    handleError(error === ErrorCode.MEDIA_URL_EXPIRED ? ErrorCode.PLAYBACK_FAILED : error);
  }
  return false;
};

/**
 * 恢复播放，自动恢复保留系统焦点门禁
 * @param userInitiated - 是否由用户明确要求播放
 */
export const play = async (userInitiated = true): Promise<void> => {
  invalidatePlaybackPreview();
  clearNetworkRecoveryRetry();
  const status = useStatusStore();
  // 恢复的到期立即停尚未落地时，首次手动播放也必须先完成停播并保持暂停
  if (hasPendingExpiredStop() && (await stopForExpiredAutoClose(status.isPlaying))) return;
  // 新的播放意图作废在途的 FM / 心动异步请求
  beginAsyncPlaybackRequest();
  const revision = ++intentRevision;
  playRequested = true;
  stoppedByUser = false;
  if (status.trackLoading) {
    pendingManualPlay = userInitiated
      ? { revision, trackToken, loadToken: pendingLoad ? loadToken : undefined }
      : undefined;
    return;
  }
  const recoveryFailed = sourceRecovery?.token === trackToken && sourceRecovery.succeeded === false;
  if (
    (status.state === "stopped" ||
      status.state === "idle" ||
      recoveryFailed ||
      !status.currentSource) &&
    status.currentTrack
  ) {
    const position = status.position < status.duration ? status.position : 0;
    await loadTrack(status.currentTrack, status.currentPlaybackContext, true, {
      startPosition: position || undefined,
      userInitiated,
    });
    return;
  }
  const token = trackToken;
  const prev = status.state;
  status.state = "playing";
  playback.setPlaying(true);
  const result = await window.api.player.play({ userInitiated });
  if (token !== trackToken || revision !== intentRevision) return;
  if (result.success && result.data) {
    status.state = result.data.state;
    playback.setPlaying(result.data.state === "playing");
  }
  if (!result.success) {
    status.state = prev;
    playback.setPlaying(prev === "playing");
    await recoverFromSourceFailure({
      error: result.error ?? ErrorCode.UNKNOWN,
      httpStatus: result.httpStatus,
      position: status.position,
    });
  }
};

/** 自然结束后重播当前歌曲，流媒体重新取址并建立独立会话 */
export const restartCurrentTrack = async (): Promise<void> => {
  const media = useMediaStore();
  const track = media.track;
  if (!track || !shouldContinuePlayback()) return;
  if (track.source === "streaming") {
    await loadTrack(track, media.playbackContext, true, { restart: true });
    return;
  }
  const seeking = seek(0, true);
  const token = trackToken;
  if (!(await seeking) || token !== trackToken || !shouldContinuePlayback()) return;
  const result = await window.api.player.play({ userInitiated: false });
  if (token !== trackToken || !shouldContinuePlayback()) return;
  if (result.success) {
    const state = result.data?.state ?? "playing";
    useStatusStore().state = state;
    playback.setPlaying(state === "playing");
  } else {
    await recoverFromSourceFailure(
      { error: result.error ?? ErrorCode.UNKNOWN, httpStatus: result.httpStatus, position: 0 },
      true,
    );
  }
};

/** 切换播放/暂停 */
export const togglePlay = (): void => {
  const status = useStatusStore();
  if (status.trackLoading ? playRequested : status.isPlaying) {
    pause();
  } else {
    play();
  }
};

/** 暂停播放 */
export const pause = async (): Promise<void> => {
  invalidatePlaybackPreview();
  pendingManualPlay = undefined;
  clearNetworkRecoveryRetry();
  beginAsyncPlaybackRequest();
  const intent = playRequested;
  playRequested = false;
  adoptedPendingStart = false;
  const revision = ++intentRevision;
  const token = trackToken;
  const status = useStatusStore();
  const prev = status.state;
  status.state = "paused";
  playback.setPlaying(false);
  pauseInFlight += 1;
  try {
    const result = await window.api.player.pause();
    if (result.success && hasPendingExpiredStop()) autoClose.cancel();
    if (!result.success && token === trackToken && revision === intentRevision) {
      playRequested = intent;
      status.state = prev;
      playback.setPlaying(prev === "playing");
    }
  } finally {
    pauseInFlight = Math.max(0, pauseInFlight - 1);
  }
};

/** 作废在途加载和交接，防止迟到响应覆盖用户的新操作。 */
export const invalidatePlaybackOperation = (): number => {
  invalidatePlaybackPreview();
  pendingManualPlay = undefined;
  loadToken++;
  pendingLoad = undefined;
  useStatusStore().transitioning = false;
  return ++trackToken;
};

/** 停止播放并重置进度 */
export const stop = async (): Promise<void> => {
  clearNetworkRecoveryRetry();
  beginAsyncPlaybackRequest();
  playRequested = false;
  stoppedByUser = true;
  adoptedPendingStart = false;
  activeSourceProvider = undefined;
  activeSourceCacheKey = undefined;
  const token = invalidatePlaybackOperation();
  invalidateNextTrackPreload();
  const status = useStatusStore();
  status.trackLoading = false;
  const result = await window.api.player.stop();
  if (token !== trackToken) return;
  if (result.success) {
    if (hasPendingExpiredStop()) autoClose.cancel();
    status.state = "stopped";
    status.position = 0;
    playback.reset();
  }
};

/**
 * seek 目标位置（毫秒），非 null 表示正在 seek，
 * 后端推送的 position 必须接近此值才会被接受
 */
let seekTarget: number | null = null;

/**
 * 判断后端推送的 position 是否已到达 seek 目标附近
 * @param position - 后端推送的播放位置（毫秒）
 * @returns 是否已到达 seek 目标
 */
export const hasReachedSeekTarget = (position: number): boolean => {
  if (seekTarget === null) return true;
  // 容差：后端推送的位置在 seek 目标 ±1s 内视为已到达
  if (Math.abs(position - seekTarget) < 1000) {
    seekTarget = null;
    playback.setSeeking(false);
    return true;
  }
  return false;
};

/** 当前是否正在 seek */
export const isSeeking = (): boolean => seekTarget !== null;

/**
 * 跳转到指定播放位置
 * @param posMs - 目标位置（毫秒）
 * @param restartRound - 是否为单曲循环开启新的统计轮次
 * @returns 当前请求是否已直接定位或换源定位成功
 */
export const seek = async (posMs: number, restartRound = false): Promise<boolean> => {
  const status = useStatusStore();
  // 歌曲加载中 seek 无意义：引擎此刻没有可 seek 的解码线程，
  // 且 seekTarget 残留会让加载完成后的 position 推送被持续丢弃
  if (status.trackLoading) return false;
  // 用户操作当前曲目进度，作废在途的 FM / 心动异步请求
  beginAsyncPlaybackRequest();
  const token = invalidatePlaybackOperation();
  const previousPosition = status.position;
  // 先冻结插值，再写入位置
  playback.setSeeking(true);
  status.position = posMs;
  playback.setCurrentTime(posMs);

  // 设置 seek 目标，屏蔽旧 position 推送
  seekTarget = posMs;

  const result = await (restartRound
    ? window.api.player.seek(posMs, true)
    : window.api.player.seek(posMs));
  if (token !== trackToken) return false;
  if (result.success) {
    status.position = posMs;
    playback.setCurrentTime(posMs);
    return true;
  }
  seekTarget = null;
  playback.setSeeking(false);
  status.position = playback.setCurrentTime(previousPosition, { force: true });
  if (result.error !== ErrorCode.LOAD_SUPERSEDED) {
    return recoverFromSourceFailure(
      { error: result.error ?? ErrorCode.UNKNOWN, position: posMs, httpStatus: result.httpStatus },
      restartRound,
    );
  }
  return false;
};

/**
 * 获取当前活跃音频输出设备的 ID
 * 若用户锁定了特定设备，返回该设备 ID；若跟随系统默认，返回当前默认设备的 ID
 */
export const getActiveDeviceId = (): string | null => {
  const settings = useSettingsStore();
  if (settings.player.outputDevice) {
    return settings.player.outputDevice;
  }
  const defaultDevice = useStatusStore().outputDevices.find((device) => device.isDefault);
  return defaultDevice?.id ?? null;
};

/**
 * 为当前活跃设备恢复已保存的音量
 * 若开启了独立记忆且该设备有记录，恢复并下发；若为新设备，则将当前音量保存为初始记忆
 */
export const applySavedVolumeForActiveDevice = async (): Promise<void> => {
  const settings = useSettingsStore();
  if (!settings.player.rememberDeviceVolume) return;
  const activeId = getActiveDeviceId();
  if (!activeId) return;

  const savedVolume = getDeviceVolume(activeId);
  const status = useStatusStore();
  if (savedVolume !== null) {
    if (Math.abs(savedVolume - status.volume) > 0.001) {
      await setVolume(savedVolume);
    }
  } else {
    setDeviceVolume(activeId, status.volume);
  }
};

/**
 * 设置音量
 * @param vol - 音量值（0.0 ~ 1.0）
 */
export const setVolume = async (vol: number): Promise<void> => {
  const result = await window.api.player.setVolume(vol);
  if (result.success) {
    useStatusStore().volume = vol;
    const settings = useSettingsStore();
    if (settings.player.rememberDeviceVolume) {
      const activeId = getActiveDeviceId();
      if (activeId) setDeviceVolume(activeId, vol);
    }
  }
};

/**
 * 设置播放速度
 * @param v - 速度（0.5 ~ 2.0）
 */
export const setSpeed = async (v: number): Promise<void> => {
  const safe = Number.isFinite(v) ? Math.max(0.5, Math.min(2.0, v)) : 1.0;
  const result = await window.api.player.setSpeed(safe);
  if (result.success) {
    useStatusStore().speed = safe;
    // 同步给 playback 时间源，让墙钟插值正确换算到源时间
    playback.setSpeed(safe);
  }
};

/**
 * 设置音调偏移（半音 -12 ~ 12）
 */
export const setPitch = async (n: number): Promise<void> => {
  const safe = Number.isFinite(n) ? Math.max(-12, Math.min(12, Math.round(n))) : 0;
  const result = await window.api.player.setPitch(safe);
  if (result.success) useStatusStore().pitch = safe;
};

/**
 * 设置"音调同步"开关
 * @param on - true = 变速保音调，false = 变速变调
 */
export const setPitchSync = async (on: boolean): Promise<void> => {
  const result = await window.api.player.setPitchSync(on);
  if (result.success) useStatusStore().pitchSync = on;
};

/** 刷新音频输出设备列表 */
export const refreshDevices = async (): Promise<void> => {
  const result = await window.api.player.getOutputDevices();
  if (result.success && result.data) useStatusStore().outputDevices = result.data;
};

/**
 * 切换音频输出设备
 * @param deviceId - 设备 ID，传 null 跟随系统默认
 */
export const switchDevice = async (deviceId: string | null): Promise<void> => {
  const settings = useSettingsStore();
  const pauseBeforeSwitch =
    settings.player.pauseOnDeviceSwitch && useStatusStore().state === "playing";
  const result = await window.api.player.setOutputDevice(deviceId, pauseBeforeSwitch);
  if (result.success) {
    settings.player.outputDevice = deviceId;
    if (settings.player.rememberDeviceVolume) {
      await applySavedVolumeForActiveDevice();
    }
  }
};

/** 列表播放选项 */
export interface PlayFromOptions {
  /** 省略时顺序模式从首曲开始、随机模式随机选曲 */
  startIndex?: number;
  /** 队列中曲目共用的播放来源上下文 */
  context?: PlaybackContext;
}

/**
 * 当前已装载音频是否就是目标曲目
 *
 * 不能只比 id：跨源、账号修订或 CUE 分轨同 id 时，旧音频不能被当成目标曲目复用
 * @param track - 目标曲目
 * @returns 已装载且曲目身份一致时为 true
 */
const isCurrentLoadedTrack = (track: Track | null | undefined): boolean => {
  if (!track) return false;
  const status = useStatusStore();
  if (!status.currentSource || status.trackLoading) return false;
  if (status.state === "idle" || status.state === "stopped") return false;
  return trackIdentity(useMediaStore().track) === trackIdentity(track);
};

/**
 * 设置队列并开始播放，未指定起点时遵循随机模式
 * @param items - 歌曲列表
 * @param options - 起始位置和播放来源选项
 */
export const playFrom = async (
  items: readonly Track[],
  { startIndex, context }: PlayFromOptions = {},
): Promise<void> => {
  if (items.length === 0) return;
  // 用户重新选列表播放，作废在途的 FM / 心动异步请求
  beginAsyncPlaybackRequest();
  const status = useStatusStore();
  // 退出特殊模式
  status.heartMode = false;
  status.heartModeSeedId = null;
  heartMode.resetSession();
  queue.clearPreviousQueue();
  status.fmMode = false;
  const start =
    startIndex ?? (status.shuffleMode === "on" ? Math.floor(Math.random() * items.length) : 0);
  const idx = Math.max(0, Math.min(start, items.length - 1));
  const target = items[idx];
  const isSameTrack = isCurrentLoadedTrack(target);
  queue.setQueue(items, context);
  status.playIndex = idx;
  if (status.shuffleMode === "on") {
    queue.shuffleQueue(status.playIndex);
    status.playIndex = 0;
  }
  if (isSameTrack) {
    if (!status.isPlaying) play();
  } else {
    await loadTrack(status.currentTrack, status.currentPlaybackContext, true, {
      userInitiated: true,
    });
  }
};

/** 标签写入后恢复当前曲：暂停态加载 → seek 回原进度 → 视情况恢复播放 */
const resumeAfterTagWrite = async (
  track: Track,
  resumeMs: number,
  wasPlaying: boolean,
): Promise<void> => {
  if (!track.path) return;
  const myToken = invalidatePlaybackOperation();
  invalidateNextTrackPreload();
  useMediaStore().setTrack(track);
  lyricLoader.beginLoad();
  const result = await load(track.path, false, track);
  if (myToken !== trackToken || !result.ok) return;
  if (resumeMs > 0) await seek(resumeMs);
  if (wasPlaying) await play(false);
  scheduleNextTrackPreload();
};

/**
 * 写入本地文件标签并同步各处缓存
 * 目标包含当前播放曲时：记录进度 → 停止释放文件句柄 → 写入 → 重载并恢复进度
 * @param edits - 标签编辑请求（按文件路径）
 * @returns 逐项写入结果；IPC 层失败时返回 null
 */
export const saveTrackTags = async (edits: TagEditRequest[]): Promise<TagWriteOutcome[] | null> => {
  if (edits.length === 0) return [];
  const media = useMediaStore();
  const status = useStatusStore();
  const current = media.track;
  const currentPath = current?.source === "local" ? current.path : undefined;
  const touchesCurrent = !!currentPath && edits.some((edit) => edit.path === currentPath);

  let resumeMs = 0;
  let wasPlaying = false;
  if (touchesCurrent) {
    resumeMs = Math.round(playback.getCurrentTime());
    wasPlaying = status.isPlaying;
    // Windows 下引擎持有文件句柄，必须先停止才能写入
    await stop();
  }

  const result = await window.api.library.writeTags(edits);
  if (!result.success || !result.data) {
    if (result.error) handleError(result.error);
    // 写入失败也要恢复被停掉的当前曲
    if (touchesCurrent && current) await resumeAfterTagWrite(current, resumeMs, wasPlaying);
    return null;
  }

  const updated = result.data
    .filter((outcome) => outcome.success && outcome.track)
    .map((outcome) => outcome.track!);
  if (updated.length > 0) {
    useLibraryStore().applyTrackUpdates(updated);
    queue.updateQueueTracks(updated);
  }

  if (touchesCurrent && current) {
    const newTrack = updated.find((track) => track.path === currentPath) ?? current;
    await resumeAfterTagWrite(newTrack, resumeMs, wasPlaying);
  }
  return result.data;
};

/**
 * 进入心动模式：种子歌曲置顶，随后接智能推荐列表
 * @param tracks - NCM 智能推荐曲目
 * @param seedTrack - 进入时的种子歌曲
 * @param likedPlaylistId - 本轮「我喜欢的音乐」歌单 ID
 */
export const playHeartMode = async (
  tracks: readonly Track[],
  seedTrack?: Track | null,
  likedPlaylistId?: string | null,
): Promise<void> => {
  const seed = seedTrack ? { ...seedTrack } : null;
  if (seed) {
    // 种子歌曲是进入前的当前曲目，不继承上一轮心动列表里的 AI 标记
    delete seed.recommended;
    delete seed.algorithm;
    delete seed.moreRcmd;
  }
  const list = seed ? [seed, ...tracks.filter((track) => track.id !== seed.id)] : [...tracks];
  if (list.length === 0) return;
  // 心动列表已就绪，作废仍在等待的 FM 等异步请求
  beginAsyncPlaybackRequest();
  const status = useStatusStore();
  // 保存进入前的队列，退出心动模式时恢复
  if (!status.heartMode) queue.savePreviousQueue(status.playIndex);
  const playlistId = likedPlaylistId ?? useUserStore().likedPlaylistId;
  heartMode.resetSession();
  queue.setQueue(
    list,
    playlistId
      ? { provider: "netease", originType: "playlist", originId: playlistId, heartMode: true }
      : undefined,
  );
  status.heartModeSeedId = seed?.id ?? list[0].id;
  status.playIndex = 0;
  status.repeatMode = "list";
  status.shuffleMode = "off";
  status.heartMode = true;
  // 心动 / FM 互斥
  status.fmMode = false;
  syncPlayMode();
  await loadTrack(status.currentTrack, status.currentPlaybackContext, true, {
    userInitiated: true,
  });
};

/** 退出心动后的普通播放模式 */
export interface ExitHeartModeOptions {
  repeatMode?: RepeatMode;
  shuffleMode?: ShuffleMode;
}

/**
 * 恢复原队列并保留当前音频，按需应用普通循环或随机模式
 * @param options - 退出后的目标播放模式，缺省列表循环
 */
export const exitHeartMode = async (options: ExitHeartModeOptions = {}): Promise<void> => {
  const status = useStatusStore();
  if (!status.heartMode) return;
  status.heartMode = false;
  status.heartModeSeedId = null;
  heartMode.resetSession();
  const generation = queue.queueGeneration.value;
  const index = await queue.restorePreviousQueue();
  if (index === null && queue.queueGeneration.value !== generation) return;
  status.repeatMode = options.repeatMode ?? "list";
  status.shuffleMode = "off";
  const media = useMediaStore();
  const current = media.track;
  if (current) {
    const clean = { ...current };
    delete clean.recommended;
    delete clean.moreRcmd;
    delete clean.algorithm;
    const currentIndex = queue.findTrackIndex(current.id);
    if (currentIndex === -1) {
      status.playIndex = Math.min(index ?? 0, queue.queueLength.value);
      const context = media.playbackContext ? { ...media.playbackContext } : undefined;
      if (context) delete context.heartMode;
      queue.insertToQueue(clean, status.playIndex, context);
    } else {
      status.playIndex = currentIndex;
    }
    media.setTrack(clean);
    media.setPlaybackContext(status.currentPlaybackContext);
  } else {
    status.playIndex = Math.min(index ?? 0, Math.max(0, queue.queueLength.value - 1));
  }
  if (options.shuffleMode === "on" && queue.queueLength.value > 0) {
    queue.shuffleQueue(status.playIndex);
    status.playIndex = 0;
    status.shuffleMode = "on";
  }
  syncPlayMode();
  if (queue.queueLength.value === 0) {
    status.playIndex = -1;
    await stop();
    return;
  }
  if (!current) await loadTrack(status.currentTrack, status.currentPlaybackContext);
};

/**
 * 设置心动模式是否自动追加「更多推荐」
 * @param enabled - 是否自动续推
 */
export const setHeartModeWantMore = async (enabled: boolean): Promise<void> => {
  const status = useStatusStore();
  status.heartModeWantMore = enabled;
  if (enabled) return;
  const { index } = queue.removeMoreRcmdTracks(status.playIndex);
  status.playIndex = index;
  const media = useMediaStore();
  if (media.track?.moreRcmd && status.currentTrack?.id === media.track.id)
    media.setTrack({ ...media.track, moreRcmd: false });
  if (index === -1) {
    await stop();
    return;
  }
};

/**
 * 启动私人 FM 播放
 * @param options - 可选的 FM 模式与场景选项
 * @returns 是否成功进入并开始播放
 */
export const playPersonalFm = async (options?: PersonalFmOptions): Promise<boolean> => {
  const status = useStatusStore();
  const request = beginAsyncPlaybackRequest();
  const wasHeartMode = status.heartMode;
  const track = await fm.start(options);
  if (!track || request !== asyncPlaybackGeneration) return false;
  if (wasHeartMode) {
    status.heartMode = false;
    status.heartModeSeedId = null;
    heartMode.resetSession();
    const index = await queue.restorePreviousQueue();
    if (request !== asyncPlaybackGeneration) return false;
    if (index !== null) {
      status.playIndex = Math.min(index, Math.max(0, queue.queueLength.value - 1));
    }
    // 与原生一致：离开心动模式后固定回到列表循环
    status.repeatMode = "list";
    status.shuffleMode = "off";
    syncPlayMode();
  }
  status.fmMode = true;
  // 心动 / FM 互斥
  status.heartMode = false;
  await loadTrack(track, undefined, true, { userInitiated: true });
  return true;
};

/**
 * 标记当前私人 FM 曲目为不喜欢并切到下一首
 */
export const dislikeFmTrack = async (): Promise<void> => {
  const status = useStatusStore();
  if (!status.fmMode) return;
  const request = beginAsyncPlaybackRequest();
  const playedSec = Math.max(0, Math.round(playback.getCurrentTime() / 1000));
  const next = await fm.dislikeCurrent(playedSec);
  if (!next || request !== asyncPlaybackGeneration || !status.fmMode) return;
  await loadTrack(next, undefined, true, { userInitiated: true });
};

/**
 * 播放下一首
 * @param autoPlay - 是否自动播放
 * @param userInitiated - 是否由用户明确切歌，曲尾与错误跳曲传 false
 */
export const nextTrack = async (autoPlay = true, userInitiated = true): Promise<void> => {
  const status = useStatusStore();
  // 私人 FM
  if (status.fmMode) {
    const request = beginAsyncPlaybackRequest();
    const next = await fm.next();
    if (!next || request !== asyncPlaybackGeneration || !status.fmMode) return;
    await loadTrack(next, undefined, autoPlay, { userInitiated });
    return;
  }
  // 普通队列推进同样作废在途的 FM / 心动异步请求
  const request = beginAsyncPlaybackRequest();
  if (queue.queueLength.value === 0) return;
  // 心动模式：标记本轮已播放，整轮听完后按当前歌曲续推
  if (status.heartMode && status.heartModeWantMore && queue.allPlayedOnce.value) {
    const seed = status.currentTrack;
    const atEnd = status.playIndex >= queue.queueLength.value - 1;
    if (seed && atEnd) {
      const indexBefore = status.playIndex;
      const lengthBefore = queue.queueLength.value;
      const generationBefore = queue.queueGeneration.value;
      const added = await heartMode.extendQueue(seed);
      // 续推期间退出心动模式、发生新操作、播放位置变化或队列被替换，放弃本次续推
      if (
        request !== asyncPlaybackGeneration ||
        !status.heartMode ||
        status.playIndex !== indexBefore ||
        queue.queueGeneration.value !== generationBefore
      ) {
        return;
      }
      const lengthAfter = queue.queueLength.value;
      if (added > 0 || lengthAfter > lengthBefore) {
        status.playIndex = lengthBefore;
        await loadTrack(status.currentTrack, status.currentPlaybackContext, autoPlay, {
          userInitiated,
        });
        return;
      }
    }
  }
  // 到末尾了
  if (status.playIndex >= queue.queueLength.value - 1) {
    if (status.shuffleMode === "on" && queue.queueLength.value > 1) {
      // 重新洗牌产生新顺序，当前歌在 index 0，从 1 开始避免重复
      queue.shuffleQueue(status.playIndex);
      status.playIndex = 1;
    } else {
      status.playIndex = 0;
    }
  } else {
    status.playIndex++;
  }
  await loadTrack(status.currentTrack, status.currentPlaybackContext, autoPlay, { userInitiated });
};

/** 曲目路径是否指向本地文件，流媒体与在线地址都不带本地歌词 */
const isLocalPath = (path: string | undefined): boolean =>
  !!path && !/^(https?|streaming|data|blob):/i.test(path);

/**
 * 按曲目读取本地详情并重新拉一次歌词
 *
 * 只有本地曲目才有内嵌歌词与同名歌词文件，这些内容只能从 TrackDetail 里拿到
 * @param track - 目标曲目
 * @returns 详情真的读过为 true，读取期间已切歌为 false
 */
const reloadLyricWithDetail = async (track: Track): Promise<boolean> => {
  const media = useMediaStore();
  const detail: TrackDetail | null = (await window.api.player.readTrackDetail?.(track)) ?? null;
  // 读取期间用户已经切歌，这批详情与歌词都不再对应当前曲目；
  // 只比 id 不够：换服务器或换账号后同名歌曲的 id 可能完全相同
  if (trackIdentity(media.track) !== trackIdentity(track)) return false;
  if (detail) media.setTrack(track, detail);
  await lyricLoader.loadForTrack(detail);
  return true;
};

/**
 * 重建后按曲目补齐详情与歌词
 *
 * TrackDetail（内嵌歌词、同名歌词文件）不跨会话保存，接管时只对齐了 Track；
 * 这里按曲目重新读一次详情再拉歌词，否则界面与通知栏都会停在「暂无歌词」
 * @param track - 接管后的当前曲目
 * @param withDetail - 是否重新读取曲目详情；原生代跑切歌的高频路径传 false，先只走在线与预载缓存
 */
const reloadAdoptedLyric = async (track: Track, withDetail: boolean): Promise<void> => {
  const media = useMediaStore();
  const local = isLocalPath(track.path);
  let attemptedLocalRead = false;
  try {
    if (local && withDetail) {
      attemptedLocalRead = await reloadLyricWithDetail(track);
      if (!attemptedLocalRead) return;
    } else {
      await lyricLoader.loadForTrack(null);
      // 轻量路径没有详情，本地内嵌与同名歌词根本进不来，也只有在线一条来源；
      // 后台接管本地曲目时在线一旦没命中就没机会补，界面与通知栏会一直停在「暂无歌词」，
      // 所以歌词为空时才按需读一次详情，用与前台切歌相同的完整来源链再拉一次
      if (
        local &&
        trackIdentity(media.track) === trackIdentity(track) &&
        media.parsedLyric.length === 0 &&
        (await reloadLyricWithDetail(track))
      )
        attemptedLocalRead = true;
    }
  } catch (error) {
    console.warn("[player] 重建后补齐歌词失败", error);
  } finally {
    // 本地详情真读过、歌词却仍为空：原生还挂着渲染进程死亡前那行，清一次免得通知栏永远停在旧歌词
    // 远程曲目在拿到在线歌词前不发空串，否则用户会看到歌词闪一下消失
    if (
      attemptedLocalRead &&
      trackIdentity(media.track) === trackIdentity(track) &&
      media.parsedLyric.length === 0
    ) {
      void window.api.player.setNotificationLyric?.({ line: "", next: "" });
    }
  }
};

/**
 * 接管原生在曲尾自行前进的切歌
 *
 * 渲染层在后台会被系统挂起，曲尾由预置好的原生播放列表代跑一格
 * 这里只把状态对齐到那一首，绝不再发起装载，否则会切断正在播放的新曲目
 * 也可能让原生与渲染层各前进一格
 * @param mediaId - 原生当前曲目标识
 * @param repeat - 是否为单曲循环产生的重播
 * @param queueIndex - 原生回传的队列下标，重复曲目必须靠它区分
 * @param trackId - 原生回传的曲目 id，用于校验下标没有错位
 */
export const adoptNativeAdvance = async (
  mediaId: string,
  repeat = false,
  queueIndex?: number,
  trackId?: string,
): Promise<void> => {
  const status = useStatusStore();
  if (repeat) {
    // 原生单曲循环重播也走统一曲尾结算，避免绕过自动关闭
    const { stopByTimer } = settleTrackEnd(true);
    if (stopByTimer) return;
    status.position = playback.setCurrentTime(0);
    return;
  }
  const tracks = queue.queue.value;
  const hintedIndex =
    typeof queueIndex === "number" &&
    queueIndex >= 0 &&
    queueIndex < tracks.length &&
    (!trackId || tracks[queueIndex]?.id === trackId)
      ? queueIndex
      : -1;
  // 原生 occurrence 身份不是曲目 id，必须用下标定位；旧事件没有下标时退回按 id 查找
  const index = hintedIndex >= 0 ? hintedIndex : queue.findTrackIndex(mediaId);
  // 原生播放的不在队列里（例如已被移除）：只重排预载，不猜测该跳哪一首
  if (index < 0) {
    // 原生跑到了队列里没有的曲目，上一首的歌词不能继续挂在通知栏标题上
    settleTrackEnd(false);
    useMediaStore().resetLyricState();
    scheduleNextTrackPreload();
    return;
  }
  const track = queue.queue.value[index];
  if (!track) return;
  const media = useMediaStore();
  // 队列下标已对齐同一首（渲染层自己那次推进已完成装载）时不重复接管，
  // 但 track 身份没跟上的情况必须继续接管，否则歌词会一直停在上一首
  if (index === status.playIndex && trackIdentity(media.track) === trackIdentity(track)) {
    scheduleNextTrackPreload();
    return;
  }
  // 原生自动切歌开启了一首全新的曲目：作废上一首的加载代次、失败记录与断网重试，
  // 否则前曲留下的 sourceRecovery 会让新曲的直链失效/断流恢复被当成"同曲重复故障"直接跳过
  invalidatePlaybackOperation();
  clearNetworkRecoveryRetry();
  sourceRecovery = null;
  lastFailureGeneration = undefined;
  activeSourceProvider = undefined;
  activeSourceCacheKey = undefined;
  stoppedByUser = false;
  // 原生已推进到下一首，旧曲的统计与自动关闭在此统一结算
  const { stopByTimer } = settleTrackEnd(false);
  playRequested = !stopByTimer;
  adoptedPendingStart = !stopByTimer;
  status.currentSource = null;
  status.playIndex = index;
  status.trackLoading = false;
  status.state = stopByTimer ? "paused" : "playing";
  // 上一首的 seek 目标若还挂着，新曲的位置推送会被一律判成未到达，进度条就此冻住
  seekTarget = null;
  playback.setSeeking(false);
  if (track.duration > 0) {
    status.duration = track.duration;
    playback.setDuration(track.duration);
  }
  status.position = playback.setCurrentTime(0, { force: true });
  media.setTrack(track);
  if (status.heartMode) heartMode.onTrackSelected(track);
  // 原生已换曲，渲染层手里的歌词还属于上一首；先清空再重拉，否则通知栏标题会停在旧歌词行
  media.resetLyricState();
  // 原生已经开始播新曲，这里不能重新装载，但歌词必须按新曲重拉：
  // 切歌是高频路径，不重新提取元数据（会多开一次文件），只走在线与预载缓存
  void reloadAdoptedLyric(track, false);
  void useHistoryStore().record(track);
  scheduleNextTrackPreload();
};

/** 当前曲目是否已提交原生曲目交接 */
export const isSmartTransitionActive = (): boolean => activeTransition?.token === trackToken;

/** 请求原生撤回在途交接，已完成的交接仍按原生结果同步 */
export const cancelPendingTransition = (): void => {
  if (activeTransition?.token === trackToken) {
    void window.api.player.cancelPrepared(activeTransition.id).catch(console.warn);
  }
};

/**
 * 按普通播放、交叉过渡或对拍计划交接备用槽位
 * @param positionMs - 当前曲目的展示位置
 * @param preparedId - 后台通知对应的槽位，用于拒绝迟到通知
 * @param endPositionMs - 后台确认的当前曲目有效终点
 */
export const trySmartTransition = async (
  positionMs: number,
  preparedId?: string,
  endPositionMs?: number,
): Promise<void> => {
  // Android 没有原生 PCM 备用槽位与交叉淡入，提前交接只会生硬切断当前曲目，曲尾交给正常切歌
  if (platform === "android") return;
  const settings = useSettingsStore();
  const status = useStatusStore();
  if (
    activeTransition ||
    !status.isPlaying ||
    status.trackLoading ||
    status.fmMode ||
    status.repeatMode === "one" ||
    status.abLoop.enable ||
    autoClose.shouldStopAfterCurrentTrack()
  ) {
    return;
  }
  const gapless = settings.player.transitionMode === "none";
  const remainingMs = (gapless ? status.duration : (endPositionMs ?? status.duration)) - positionMs;
  const remainingWallMs = remainingMs / Math.max(status.speed, 0.1);
  if (
    !Number.isFinite(remainingWallMs) ||
    remainingWallMs >
      (settings.player.transitionMode === "automix"
        ? AUTOMIX_LOOKAHEAD_MS
        : TRANSITION_LOOKAHEAD_MS[gapless ? "standard" : settings.player.transitionPreference]) ||
    remainingWallMs <= 0 ||
    (!gapless && remainingWallMs < 1000)
  )
    return;
  const candidate = getNextTrackCandidate({
    playIndex: status.playIndex,
    queue: queue.queue.value,
    fmMode: status.fmMode,
    heartMode: status.heartMode,
    heartModeWantMore: status.heartModeWantMore,
    playedOnce: status.heartMode
      ? queue.queueEntries.value.map((item) => Boolean(item.playedOnce))
      : [],
    skipKeywordsSongs: settings.preset.skipKeywordsSongs,
    skipTrackKeywords: settings.preset.skipTrackKeywords,
    shuffleMode: status.shuffleMode,
  });
  if (!candidate) return;
  const slot = peekPreparedTrack(candidate.track);
  const autoMix = settings.player.transitionMode === "automix" && slot?.autoMixStartMs != null;
  const transitionModeArg: PlaybackTransitionMode | undefined = autoMix
    ? "automix"
    : gapless
      ? "gapless"
      : undefined;
  // 不适合 AutoMix 的曲目对按设置改用交叉过渡，关闭时交给曲尾正常切歌
  if (
    (!autoMix &&
      settings.player.transitionMode === "automix" &&
      !settings.player.automixCrossfadeFallback) ||
    (autoMix && (Math.abs(status.speed - 1) >= 0.0001 || status.pitch !== 0)) ||
    (!autoMix &&
      !gapless &&
      remainingWallMs > TRANSITION_LOOKAHEAD_MS[settings.player.transitionPreference])
  )
    return;
  const prepared = beginPreparedTransition(candidate.track, preparedId, positionMs);
  if (!prepared?.preparedId || !prepared.source) return;
  const shouldLog = lastLoggedTransitionId !== prepared.preparedId;
  if (shouldLog) lastLoggedTransitionId = prepared.preparedId;
  const oldIndex = status.playIndex;
  const oldTrackId = status.currentTrack?.id;
  const token = trackToken;
  const transition: ActiveTransition = { id: prepared.preparedId, token };
  activeTransition = transition;
  let committed: LoadResult | undefined;
  try {
    const result = await window.api.player.transitionPrepared(
      prepared.preparedId,
      prepared.source.source,
      remainingMs / Math.max(status.speed, 0.1),
      gapless ? "standard" : settings.player.transitionPreference,
      {
        meta: candidate.track,
        context: status.currentPlaybackContext,
        autoPlay: true,
      },
      ...(transitionModeArg ? [transitionModeArg] : []),
    );
    if (token !== trackToken) return;
    if (!result.success || !result.data) {
      if (shouldLog) {
        console.warn(
          "[player:transition] 未能完成曲目交接，等待正常切歌",
          result.error ?? "备用槽位未命中或播放器状态已变化",
        );
      }
      if (result.error) await nextTrack(true, false);
      return;
    }
    if (
      status.playIndex !== oldIndex ||
      status.currentTrack?.id !== oldTrackId ||
      queue.queue.value[candidate.index]?.id !== candidate.track.id
    ) {
      console.warn("[player:transition] 队列或预载槽位已变化，重新加载下一曲");
      await nextTrack(true, false);
      return;
    }
    onTrackEnded(false);
    status.playIndex = candidate.index;
    const loading = loadTrack(candidate.track, status.currentPlaybackContext, true, {
      transitionResult: result,
      resolved: prepared.source,
    });
    committed = result.data;
    transition.token = trackToken;
    await loading;
  } finally {
    activeTransition = undefined;
    if (committed || token !== trackToken) finishPreparedTransition(prepared.preparedId);
    else finishPreparedTransition(prepared.preparedId, prepared);
    const ended = transition.ended;
    if (
      ended &&
      transition.token === trackToken &&
      (!committed || (ended.generation != null && ended.generation === committed.generation))
    ) {
      await handleEvent(ended);
    }
  }
};

/**
 * 跳到队列指定位置并播放
 * 同一首则不重新加载，仅在暂停时恢复播放
 * @param index - 队列位置
 */
export const playAtIndex = async (index: number): Promise<void> => {
  const status = useStatusStore();
  if (index < 0 || index >= queue.queueLength.value) return;
  beginAsyncPlaybackRequest();
  if (index === status.playIndex) {
    if (!status.isPlaying && useMediaStore().track) play();
    return;
  }
  // 退出 FM
  status.fmMode = false;
  status.playIndex = index;
  await loadTrack(status.currentTrack, status.currentPlaybackContext, true, {
    userInitiated: true,
  });
};

/** 播放上一首，首位时回绕到末尾 */
export const prevTrack = async (): Promise<void> => {
  const status = useStatusStore();
  if (status.fmMode) return;
  if (queue.queueLength.value === 0) return;
  beginAsyncPlaybackRequest();
  status.playIndex = status.playIndex > 0 ? status.playIndex - 1 : queue.queueLength.value - 1;
  await loadTrack(status.currentTrack, status.currentPlaybackContext, true, {
    userInitiated: true,
  });
};

/** 队列播放结束，通知主进程停止并更新状态 */
const onQueueEnded = async (): Promise<void> => {
  // 队列自然结束也作废在途的 FM / 心动请求，避免旧响应重新起播
  beginAsyncPlaybackRequest();
  const token = invalidatePlaybackOperation();
  invalidateNextTrackPreload();
  const status = useStatusStore();
  status.trackLoading = false;
  playback.setPlaying(false);
  playback.reset();
  // 通知主进程停止音频引擎
  await window.api.player.stop();
  if (token !== trackToken) return;
  status.state = "stopped";
  status.position = status.duration;
};

/**
 * 同步播放模式到主进程，特殊模式下回推实际生效的模式
 * 私人 FM 与心动模式固定列表循环且不随机
 */
export const syncPlayMode = (): void => {
  const status = useStatusStore();
  const shuffleLocked = status.heartMode || status.fmMode;
  if (status.heartMode) status.repeatMode = "list";
  window.api.player.syncPlayMode(
    shuffleLocked ? "list" : status.repeatMode,
    shuffleLocked ? "off" : status.shuffleMode,
  );
};

/**
 * 设置循环模式，心动无缝退出后提示目标模式，私人 FM 保持固定模式
 * @param mode - list（列表循环）、one（单曲循环）
 */
export const setRepeatMode = async (mode: RepeatMode): Promise<void> => {
  const status = useStatusStore();
  // 私人 FM 无循环，忽略切换并回推真实模式纠正系统媒体控件
  if (status.fmMode) {
    syncPlayMode();
    return;
  }
  if (status.heartMode) {
    await exitHeartMode({ repeatMode: mode });
    if (!status.heartMode) toast.info(i18n.global.t(`player.repeatMode.${mode}`), { icon: false });
    return;
  }
  const changed = status.repeatMode !== mode;
  status.repeatMode = mode;
  if (changed && mode === "one") cancelPendingTransition();
  // 无变化时也回推：系统媒体控件可能请求了应用不支持的模式，需要把真实模式纠正回去
  syncPlayMode();
  if (changed) toast.info(i18n.global.t(`player.repeatMode.${mode}`), { icon: false });
};

/** 循环切换循环模式，心动模式下切入普通单曲循环 */
export const cycleRepeatMode = async (): Promise<void> => {
  const status = useStatusStore();
  const cycle: RepeatMode[] = ["list", "one"];
  const nextIndex = (cycle.indexOf(status.repeatMode) + 1) % cycle.length;
  await setRepeatMode(cycle[nextIndex]);
};

/** 切换随机模式 */
export const toggleShuffleMode = (): void => {
  const status = useStatusStore();
  void setShuffleMode(status.shuffleMode === "on" ? "off" : "on");
};

/**
 * 设置随机模式，心动开启随机时无缝恢复原队列并提示模式
 * @param mode - off（顺序）、on（随机）
 */
export const setShuffleMode = async (mode: ShuffleMode): Promise<void> => {
  const status = useStatusStore();
  if (status.heartMode && mode === "on") {
    await exitHeartMode({ shuffleMode: mode });
    if (!status.heartMode) toast.info(i18n.global.t(`player.shuffleMode.${mode}`), { icon: false });
    return;
  }
  // 私人 FM 保持固定模式，心动模式关闭随机不改变会话
  if (status.heartMode || status.fmMode || status.shuffleMode === mode) {
    syncPlayMode();
    return;
  }
  status.shuffleMode = mode;
  if (mode === "on") {
    // 洗牌，当前歌置顶
    queue.shuffleQueue(status.playIndex);
    status.playIndex = 0;
  } else {
    // 恢复原始顺序，定位到当前歌在原始队列中的位置
    const track = status.currentTrack;
    if (track) {
      status.playIndex = queue.unshuffleQueue(track.id, status.playIndex);
    } else {
      queue.unshuffleQueue("");
    }
  }
  syncPlayMode();
  toast.info(i18n.global.t(`player.shuffleMode.${mode}`), { icon: false });
};

/**
 * 循环切换合并后的播放模式：列表循环 → 单曲循环 → 随机播放 → 列表循环
 * 随机态由 shuffleMode 表达并保持列表循环，洗牌与还原顺序都交给 setShuffleMode
 */
export const cyclePlayMode = (): void => {
  const status = useStatusStore();
  const current = resolvePlayMode(status.repeatMode, status.shuffleMode);
  const next = nextPlayMode(current);
  // 先关随机让队列回到原序，再改循环，最后进随机重新洗牌
  if (current === "shuffle") setShuffleMode("off");
  setRepeatMode(next === "one" ? "one" : "list");
  if (next === "shuffle") setShuffleMode("on");
};

/**
 * 从队列移除指定位置的歌曲，自动调整 playIndex
 * @param index - 要移除的队列位置
 */
export const removeFromQueue = async (index: number): Promise<void> => {
  const status = useStatusStore();
  if (index < 0 || index >= queue.queueLength.value) return;
  const isCurrentPlaying = index === status.playIndex;
  if (status.heartMode) heartMode.rememberRemovedTrack(queue.queue.value[index].id);
  queue.removeFromQueue(index);
  if (index < status.playIndex) {
    // 移除的在当前歌之前，索引前移
    status.playIndex--;
  } else if (isCurrentPlaying) {
    // 移除的就是当前歌
    if (queue.queueLength.value === 0) {
      status.playIndex = -1;
      await onQueueEnded();
      return;
    }
    // 索引越界则回到首位
    if (status.playIndex >= queue.queueLength.value) status.playIndex = 0;
    await loadTrack(status.currentTrack, status.currentPlaybackContext);
  }
  if (status.heartMode && status.currentTrack) heartMode.onTrackSelected(status.currentTrack);
};

/**
 * 文件删除后同步队列：移除被删曲目，当前播放曲被删则切下一首（队列空则停止）
 * @param ids - 被删除的 Track id 列表
 */
export const purgeDeletedTracks = async (ids: readonly string[]): Promise<void> => {
  if (ids.length === 0) return;
  const status = useStatusStore();
  const playing = useMediaStore().track;
  const removedIds = new Set(ids);
  const isPlayingAt = (index: number): boolean => {
    const track = queue.queue.value[index];
    return (
      !!playing && index === status.playIndex && trackIdentity(track) === trackIdentity(playing)
    );
  };
  // 先移除非当前曲：若先删当前曲，自动切到的下一首可能也在删除列表里，造成连环重载
  while (queue.queueLength.value > 0) {
    const index = queue.queue.value.findIndex(
      (track, i) => removedIds.has(track.id) && !isPlayingAt(i),
    );
    if (index === -1) break;
    await removeFromQueue(index);
  }
  // 当前曲最后删除：重复出现的同曲已先移除，这里按 occurrence 下标只删正在播的那一项
  const current = queue.getTrack(status.playIndex);
  if (
    current &&
    playing &&
    removedIds.has(current.id) &&
    trackIdentity(current) === trackIdentity(playing)
  ) {
    await removeFromQueue(status.playIndex);
  }
};

/**
 * 插入歌曲到队列指定位置，自动调整 playIndex
 * 队列中已有同 ID 歌曲时移动到目标位置
 * @param item - 要插入的歌曲
 * @param afterIndex - 插入到此索引之后，默认为当前播放位置之后
 * @param context - 播放来源上下文
 * @returns 歌曲在队列中的实际索引
 */
export const insertToQueue = (
  item: Track,
  afterIndex?: number,
  context?: PlaybackContext,
): number => {
  const status = useStatusStore();
  const len = queue.queue.value.length;
  const raw = afterIndex ?? status.playIndex + 1;
  const identity = trackIdentity(item);
  const exactIdx = queue.findTrackOccurrenceIndex(item, context);
  const sameIdentity: number[] = [];
  if (exactIdx === -1) {
    queue.queue.value.forEach((track, index) => {
      if (trackIdentity(track) === identity) sameIdentity.push(index);
    });
  }
  // 优先同身份同上下文的唯一 occurrence；同身份只有一项时保持原有替换上下文语义
  const existingIdx = exactIdx !== -1 ? exactIdx : sameIdentity.length === 1 ? sameIdentity[0] : -1;
  if (existingIdx !== -1) {
    queue.updateQueueItem(existingIdx, item, context);
    // 移动：目标需 clamp 到 length-1
    const safeAt = Math.max(0, Math.min(raw, len - 1));
    if (existingIdx === safeAt) return existingIdx;
    moveInQueue(existingIdx, safeAt);
    return safeAt;
  }
  // 插入：可以追加到末尾，clamp 到 length
  const safeAt = Math.max(0, Math.min(raw, len));
  queue.insertToQueue(item, safeAt, context);
  if (safeAt <= status.playIndex) status.playIndex++;
  return safeAt;
};

/**
 * 批量插入曲目，一次性切片落盘，避免逐首插入的卡顿
 * 跳过队列中已存在的（含当前播放曲目）与传入列表内部的重复
 * @param items - 要插入的曲目
 * @param position - 插入到当前曲目之后或队列末尾
 * @param context - 播放来源上下文
 * @returns 实际插入的数量
 */
export const insertManyToQueue = (
  items: readonly Track[],
  position: "next" | "end" = "next",
  context?: PlaybackContext,
): number => {
  if (items.length === 0) return 0;
  const status = useStatusStore();
  const seen = new Set(queue.queue.value.map((track) => trackIdentity(track)));
  const fresh: Track[] = [];
  for (const item of items) {
    const identity = trackIdentity(item);
    if (seen.has(identity)) continue;
    seen.add(identity);
    fresh.push(item);
  }
  if (fresh.length === 0) return 0;
  const insertAt = position === "end" ? queue.queue.value.length : status.playIndex + 1;
  queue.insertManyToQueue(fresh, insertAt, context);
  return fresh.length;
};

/**
 * 插入歌曲到当前位置之后并立即播放
 * 如果是当前正在播放的歌曲则继续播放，不重新加载
 */
export const playNow = async (item: Track, context?: PlaybackContext): Promise<void> => {
  const status = useStatusStore();
  // 用户点播任意曲目都作废在途的 FM / 心动异步请求，即使点的正是当前曲
  beginAsyncPlaybackRequest();
  // 同一首歌且已成功加载：必须整曲身份一致，跨源同 id 或 CUE 分轨不能沿用旧音频
  if (isCurrentLoadedTrack(item)) {
    if (!status.isPlaying) play();
    return;
  }
  // 退出 FM
  status.fmMode = false;
  // 用户亲手点了某一首，连续失败预算从这里重新计算
  consecutiveFailures = 0;
  explainedError = undefined;
  status.playIndex = insertToQueue(item, undefined, context);
  await loadTrack(item, context, true, { userInitiated: true });
};

/**
 * 将本地音频文件路径转为轻量 Track 对象
 * @param filePath - 本地音频绝对路径
 */
export const createLocalTrack = (filePath: string): Track => {
  const fileName = filePath.split(/[/\\]/).pop() || filePath;
  const title = fileName.replace(/\.[^/.]+$/, "");
  return {
    id: `local:${filePath}`,
    title,
    artists: [],
    source: "local",
    path: filePath,
    duration: 0,
  };
};

/**
 * 直接播放一个本地音频文件
 * @param filePath - 本地音频绝对路径
 */
export const playFile = async (filePath: string): Promise<void> => {
  const item = createLocalTrack(filePath);
  await playNow(item, {
    originId: "local-file",
    originType: "track",
    originName: "本地文件",
  });
};

/**
 * 批量播放多个本地音频文件
 * @param filePaths - 本地音频绝对路径列表
 */
export const playFiles = async (filePaths: string[]): Promise<void> => {
  if (filePaths.length === 0) return;
  const tracks = filePaths.map(createLocalTrack);
  await playFrom(tracks, {
    context: {
      originId: "local-files",
      originType: "track",
      originName: "本地文件",
    },
  });
};

/**
 * 移动队列中的歌曲位置，自动调整 playIndex
 * @param fromIndex - 原位置
 * @param toIndex - 目标位置
 */
export const moveInQueue = (fromIndex: number, toIndex: number): void => {
  const status = useStatusStore();
  queue.moveInQueue(fromIndex, toIndex);
  // 根据移动方向调整 playIndex
  if (status.playIndex === fromIndex) {
    status.playIndex = toIndex;
  } else if (fromIndex < status.playIndex && toIndex >= status.playIndex) {
    status.playIndex--;
  } else if (fromIndex > status.playIndex && toIndex <= status.playIndex) {
    status.playIndex++;
  }
};

let unsubscribe: (() => void) | null = null;
let stopQueueIndexSync: (() => void) | null = null;
let stopPlayModeSync: (() => void) | null = null;
let stopFavoriteWatch: (() => void) | null = null;
let unsubscribeLyricOffset: (() => void) | null = null;
let initialized = false;

/** 初始化播放器 */
export const initPlayer = async (): Promise<void> => {
  if (initialized) return;
  initialized = true;
  console.log("[player] init");
  // 先从主进程同步后端配置，确保 system 设置可用
  const settings = useSettingsStore();
  await settings.syncSystem();
  // 流媒体 store 必须在恢复队列前就绪，否则队列里的 streaming track 拿不到 cfg
  await useStreamingStore().init();
  await queue.restoreQueue();
  const status = useStatusStore();
  // 上次关闭了自动续推时，启动即清理已经追加的「更多推荐」曲目
  if (status.heartMode && !status.heartModeWantMore) {
    status.playIndex = queue.removeMoreRcmdTracks(status.playIndex).index;
  }
  stopQueueIndexSync = watch(
    () => status.currentIndex,
    (index) => window.api.player.syncQueueIndex(index),
    { immediate: true },
  );
  // 进入或退出心动 / 私人 FM 时生效的随机、循环模式随之变化
  stopPlayModeSync = watch([() => status.heartMode, () => status.fmMode], () => syncPlayMode());
  // 独立来源曲目恢复前等待所属插件，其余插件继续在后台启动。
  await usePluginsStore().load(
    status.currentTrack?.source === "plugin" ? status.currentTrack.plugin?.pluginId : undefined,
  );
  // 兼容移除“不循环”前持久化的旧状态
  if ((status.repeatMode as string) === "off") status.repeatMode = "list";
  // 恢复上次的音量和播放模式到主进程
  await window.api.player.setVolume(status.volume);
  syncPlayMode();
  // 应用渐入渐出配置
  const { fadeEnabled, fadeDuration, loudnessNormalization, equalizer } = settings.system.player;
  await window.api.player.setFadeDuration(fadeEnabled ? fadeDuration : 0);
  // 应用音量均衡配置
  await window.api.player.setNormalizationEnabled(loudnessNormalization ?? false);
  // 应用均衡器配置
  if (equalizer) {
    await window.api.player.setEqualizerBands([...equalizer.bands]);
    await window.api.player.setPreampGain(equalizer.preamp);
    await window.api.player.setEqualizerEnabled(equalizer.enabled);
  }
  // 刷新设备列表并恢复上次选择的输出设备
  await refreshDevices();
  await window.api.player.setPauseOnDeviceSwitch(settings.player.pauseOnDeviceSwitch);
  if (settings.player.outputDevice) {
    // 1.0.0 及更早版本存的是显示名，就地换成稳定 ID；设备当前不在线时保留原值等下次启动
    const legacy = useStatusStore().outputDevices.find(
      (device) => device.name === settings.player.outputDevice,
    );
    if (legacy) settings.player.outputDevice = legacy.id;
    await window.api.player.setOutputDevice(settings.player.outputDevice);
  }
  // 若启用独立设备音量记忆，恢复当前活跃设备的记忆音量
  if (settings.player.rememberDeviceVolume) {
    await applySavedVolumeForActiveDevice();
  }
  // 先订阅事件，确保 load 触发播放后 position 事件能被接收
  if (unsubscribe) unsubscribe();
  unsubscribe = window.api.player.onEvent(handleEvent);
  // 安装播放统计累加器
  disposePlayStats();
  installPlayStats();
  // 订阅主进程下发的歌词偏移变化
  const media = useMediaStore();
  // 当前歌曲喜欢状态变化时同步到托盘菜单
  const fav = useFavorite();
  stopFavoriteWatch?.();
  stopFavoriteWatch = watch(
    () => fav.isLiked(media.track),
    (liked) => window.api.player.syncLikeState(liked),
    { immediate: true },
  );
  unsubscribeLyricOffset?.();
  unsubscribeLyricOffset = window.api.nowPlaying.onLyricOffsetChange(({ offsetMs }) => {
    status.lyricOffsetMs = offsetMs;
    media.updateLyricIndex(playback.getCurrentTime() + offsetMs);
  });
  // 获取歌曲偏移
  try {
    const snap = await window.api.nowPlaying.requestSnapshot();
    status.lyricOffsetMs = snap.lyricOffsetMs;
  } catch (error) {
    console.error("[player] requestSnapshot failed", error);
  }
  // 下一首预载的监听器
  installNextTrackPreloadWatchers();
  scheduleNextTrackPreload();
  // 恢复持久化的定时关闭倒计时
  autoClose.restore();
};

/**
 * 恢复上次播放状态
 *
 * 页面重建时原生播放服务仍在运行且可能正在发声，所以先尝试接管会话；
 * 只有原生确实没有媒体项时才走冷启动装载
 */
export const restoreLastTrack = async (): Promise<void> => {
  const status = useStatusStore();
  const settings = useSettingsStore();
  const media = useMediaStore();
  // 接管不依赖队列恢复成功：队列为空时原生照样可能在播
  const adopted = (await window.api.player.adoptNativeSession?.()) ?? null;
  if (adopted) {
    const current = status.currentTrack ?? media.track;
    playRequested = adopted.state === "playing";
    status.state = adopted.state;
    status.position = playback.setCurrentTime(adopted.position, { force: true });
    status.duration = adopted.duration > 0 ? adopted.duration : (current?.duration ?? 0);
    playback.setDuration(status.duration);
    playback.setPlaying(adopted.state === "playing");
    playback.setSeeking(false);
    seekTarget = null;
    status.trackLoading = false;
    if (current) {
      // 原生可能已推进到队列里的另一首，接管事件已把当前曲目换好，这里只补齐媒体信息
      media.setTrack(current);
      media.setPlaybackContext(status.currentPlaybackContext);
      // 界面的 TrackDetail 与歌词随渲染进程一起丢了，这里补读一次详情再重新拉歌词
      void reloadAdoptedLyric(current, true);
    }
    if (adopted.state === "playing") {
      // 原生仍在发声：到期立即停在这里落到引擎，失败则保留事实等待下一次停播入口
      await stopForExpiredAutoClose(true);
      if (hasPendingExpiredStop()) playRequested = true;
    }
    return;
  }
  const lastTrack = status.currentTrack ?? media.track;
  if (!lastTrack) {
    status.state = "idle";
    return;
  }
  if (
    settings.system.player.autoPlay &&
    hasPendingExpiredStop() &&
    (await stopForExpiredAutoClose(false))
  ) {
    // 自动播放撞上到期定时关闭：不装载也不发声，保留暂停展示，待用户下次显式播放
    status.state = "paused";
    return;
  }
  const token = invalidatePlaybackOperation();
  playRequested = settings.system.player.autoPlay;
  const lastPosition = status.position;
  status.trackLoading = true;
  media.setTrack(lastTrack);
  media.setPlaybackContext(status.currentPlaybackContext);
  lyricLoader.beginLoad();
  try {
    const loaded = await loadTrackSourceWithFallback(lastTrack, {
      context: status.currentPlaybackContext,
      startPosition:
        settings.system.player.rememberLastTrack && lastPosition > 0 ? lastPosition : undefined,
    });
    if (loaded.status === "cancelled") return;
    if (loaded.status === "loaded") {
      if (token === trackToken && status.heartMode) heartMode.onTrackSelected(lastTrack);
      if (loaded.source.cacheRequest)
        cacheScheduler.schedule(lastTrack.id, loaded.source.cacheRequest);
    } else {
      status.state = "idle";
      status.position = playback.setCurrentTime(lastPosition, { force: true });
    }
  } finally {
    if (token === trackToken) status.trackLoading = false;
  }
};

/** 清理事件订阅 */
export const disposePlayer = (): void => {
  invalidatePlaybackPreview();
  disposeNextTrackPreload();
  disposePlayStats();
  stopFavoriteWatch?.();
  stopFavoriteWatch = null;
  unsubscribeLyricOffset?.();
  unsubscribeLyricOffset = null;
  // 仅暂停倒计时并保留持久化设置，页面重建后由 autoClose.restore 接续
  autoClose.suspend();
  stopQueueIndexSync?.();
  stopQueueIndexSync = null;
  stopPlayModeSync?.();
  stopPlayModeSync = null;
  window.api.player.syncQueueIndex(-1);
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  initialized = false;
};
