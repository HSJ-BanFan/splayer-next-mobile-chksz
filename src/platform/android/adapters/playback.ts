import { Capacitor } from "@capacitor/core";
import type { AutoMixApi, AutoMixComponentStatus } from "@shared/types/automix";
import { ErrorCode } from "@shared/types/errors";
import type {
  NowPlayingApi,
  NowPlayingLyricOffsetSync,
  NowPlayingSnapshot,
  NowPlayingUpdatePayload,
} from "@shared/types/nowPlaying";
import type {
  AudioDevice,
  AudioQuality,
  AudioStreamInfo,
  FftData,
  IpcResponse,
  LoadOptions,
  LoadResult,
  MediaInfo,
  PlaybackFailure,
  PlayerApi,
  PlayerEvent,
  PlayerState,
  PlayerStatus,
  PreparedTrackResult,
  RepeatMode,
  ShuffleMode,
  Track,
  TrackDetail,
} from "@shared/types/player";
import { queue, queueLength } from "@/stores/queue";
import { useLibraryStore } from "@/stores/library";
import { useStatusStore } from "@/stores/status";
import { httpPlugin } from "../plugins/http";
import type {
  NativeEqualizerSettings,
  NativeLoadOptions,
  NativeLoadResult,
  NativePlaybackState,
  NativePlayerStatus,
  NativeTrackMeta,
} from "../plugins/player";
import { onPlayerEvent, playerPlugin } from "../plugins/player";
import type { MotionCoverApi } from "../types";
import { findSidecarLyricFiles } from "../lyrics/local";
import { libraryPlugin } from "../plugins/library";
import { installNativeNextItemWatchers } from "./nativeNextItem";
import { reportStreamingPlayback, resolveStreamingPlaybackSource } from "./streaming";
import { stubApi } from "./stub";

/** 十段均衡器的频段数量 */
const EQ_BAND_COUNT = 10;

/** Android 只有系统音频路由，输出设备固定为单设备 */
const SYSTEM_DEVICE: AudioDevice = { id: "android-default", name: "系统输出", isDefault: true };

/** 歌词偏移持久化键，桌面存在主进程配置，Android 落在渲染层 localStorage */
const LYRIC_OFFSET_KEY = "splayer:lyric-offsets";

/** 歌词偏移缓存上限，超出后淘汰最早的条目 */
const LYRIC_OFFSET_LIMIT = 200;

/** 原生状态到渲染层播放状态的映射 */
const STATE_MAP: Record<NativePlaybackState, PlayerState> = {
  idle: "idle",
  buffering: "loading",
  playing: "playing",
  paused: "paused",
  stopped: "stopped",
};

/** 通知栏与蓝牙耳机命令到渲染层事件的映射 */
const COMMAND_EVENTS: Record<string, () => PlayerEvent> = {
  play: () => ({ type: "play" }),
  pause: () => ({ type: "pause" }),
  stop: () => ({ type: "stop" }),
  next: () => ({ type: "next" }),
  prev: () => ({ type: "prev" }),
  toggleLike: () => ({ type: "toggleLike" }),
};

/** 渲染层 LoadOptions 的流媒体扩展，鉴权请求头由流媒体分区透传 */
type LoadOptionsWithHeaders = LoadOptions & { headers?: Record<string, string> };

/**
 * 构造一条全零的均衡器频段
 * @returns 长度为 10 的全零数组
 */
const createFlatBands = (): number[] => Array.from({ length: EQ_BAND_COUNT }, () => 0);

/**
 * 把本地绝对路径转成 WebView 可读取的 URL
 * @param filePath - 本地路径
 * @returns WebView 可访问的 URL
 */
const toWebUrl = (filePath: string): string => Capacitor.convertFileSrc(filePath);

let generation = 0;
let activeToken = "";
let currentState: PlayerState = "idle";
let currentSpeed = 1;
let currentVolume = 1;
let lastPosition = 0;
let lastDuration = 0;
let currentSource: string | null = null;
let currentMeta: Track | null = null;
let currentCoverPath: string | null = null;
let currentTrackMeta: NativeTrackMeta | null = null;
let currentLoadResult: NativeLoadResult | null = null;
let equalizer: NativeEqualizerSettings = {
  enabled: false,
  bands: createFlatBands(),
  preamp: 0,
};
let normalizationEnabled = false;
let fadeDurationMs = 0;
/** 淡入淡出同步失败只记一次日志，避免设置页每次失焦都刷屏 */
let fadeDurationWarned = false;
let queueIndex = -1;
let liked = false;
let lastFft: FftData = { ldata: [], rdata: [] };
let pendingPrepared: { id: string; source: string } | null = null;
let eventsBound = false;
/** 已派发过的原生错误指纹，防止回前台对账把同一报错重复投递给恢复流程 */
let lastReportedErrorKey = "";
/**
 * 播放/暂停后等待原生收尾再回读的余量
 *
 * 原生暂停要等淡出动画按帧走完才真正 pause，动画期间状态快照仍是 playing
 */
const STATE_CONFIRM_MARGIN_MS = 250;
/** 待执行的状态核对，新一次操作会取代上一次 */
let stateConfirmTimer: ReturnType<typeof setTimeout> | null = null;

/** 进行中的流媒体播放会话，停止或切歌时需要上报 */
interface StreamingSession {
  /** `streaming://` 占位地址 */
  source: string;
  /** 本次播放的独立会话 ID */
  sessionId: string;
  /** 服务端媒体源 ID */
  mediaSourceId?: string;
}

/** 进度上报间隔，服务器按 TimeUpdate 记录续听位置 */
const STREAMING_PROGRESS_INTERVAL_MS = 15_000;

let activeStreaming: StreamingSession | null = null;
let streamingProgressTimer: number | null = null;

/** 播放事件订阅者，Android 没有 IPC，事件直接由适配器分发给渲染层 */
const listeners = new Set<(event: PlayerEvent) => void>();

/** 现在播放适配器注册的通知刷新钩子，播放侧状态变化时复用 */
let refreshNowPlaying: (() => void) | null = null;

/** 页面可见性监听是否已挂载，回到前台时用原生状态校正渲染层 */
let visibilityBound = false;

/**
 * 把未知异常整理成可匹配的错误文本
 * @param error - 任意抛出物
 * @returns 错误描述文本
 */
const describeError = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as { message?: unknown; error?: unknown };
    if (typeof record.message === "string") return record.message;
    if (typeof record.error === "string") return record.error;
  }
  return "";
};

/** 原生错误文本里的媒体状态码前缀，与桌面端 Rust 的 `[HttpStatus:N]` 约定一致 */
const HTTP_STATUS_IN_MESSAGE = /\[HttpStatus:(\d{3})\]/;

/**
 * 把原生错误文本归类成渲染层错误码
 * @param message - 原生错误描述
 * @param httpStatus - 原生记录的媒体请求状态码
 * @returns ErrorCode 取值
 */
const classifyNativeError = (message: string, httpStatus?: number): string => {
  const text = message.toLowerCase();
  const rejectedStatus = httpStatus ?? Number(HTTP_STATUS_IN_MESSAGE.exec(message)?.[1]);
  // 401/403/410 表示服务端拒绝取流或直链失效，需要刷新地址或换源而不是当成普通网络抖动
  if (rejectedStatus === 401 || rejectedStatus === 403 || rejectedStatus === 410) {
    return ErrorCode.MEDIA_URL_REJECTED;
  }
  if (text.includes("timeout") || text.includes("timed out") || text.includes("超时")) {
    return ErrorCode.NETWORK_TIMEOUT;
  }
  if (rejectedStatus === 404 || text.includes("404") || text.includes("not found")) {
    return ErrorCode.FILE_NOT_FOUND;
  }
  if (text.includes("decode") || text.includes("codec") || text.includes("unsupported")) {
    return ErrorCode.FILE_DECODE_ERROR;
  }
  if (
    httpStatus !== undefined ||
    Number.isFinite(rejectedStatus) ||
    text.includes("http") ||
    text.includes("network") ||
    text.includes("io_unspecified") ||
    text.includes("socket") ||
    text.includes("eof") ||
    text.includes("connection") ||
    text.includes("reset")
  ) {
    return ErrorCode.NETWORK_ERROR;
  }
  if (text.includes("permission") || text.includes("denied")) return ErrorCode.PERMISSION_DENIED;
  return ErrorCode.PLAYBACK_FAILED;
};

/**
 * 判断音源是否为本地文件，本地源才做元数据提取与内嵌封面读取
 *
 * `streaming://` 占位地址由流媒体分区解析，远程音源不做整段探测
 * @param source - 渲染层传入的原始音源
 * @returns 是否本地音源
 */
const isLocalSource = (source: string): boolean => !/^(https?|streaming|data|blob):/i.test(source);

/**
 * 把本地路径转成 WebView 与原生都能消费的地址
 * @param source - 渲染层传入的路径或地址
 * @returns 可直接喂给原生播放器的地址
 */
const toPlayableUrl = (source: string): string => {
  if (/^(https?|content|file|blob|data):/i.test(source)) return source;
  if (source.startsWith("streaming://")) return source;
  return toWebUrl(source);
};

/**
 * 把原生 token 还原成数值代次
 * @param token - 原生回传的令牌
 * @returns 代次，无法解析时使用当前代次
 */
const toGeneration = (token?: string): number => {
  const parsed = Number.parseInt(token ?? "", 10);
  return Number.isFinite(parsed) ? parsed : generation;
};

/**
 * 判断原生事件是否属于已过期的载入代次
 * @param token - 原生回传的令牌
 * @returns 是否应丢弃
 */
const isStale = (token?: string): boolean => token !== activeToken;

/**
 * 向渲染层广播播放事件
 * @param event - 事件负载
 */
const emit = (event: PlayerEvent): void => {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (error) {
      console.error("[android:player] 播放事件处理失败", error);
    }
  }
};

/**
 * 向当前流媒体会话上报播放事件，失败只告警不影响本地播放
 * @param event - 会话事件
 * @param paused - 上报时刻是否暂停
 * @param reason - 服务端要求的事件原因
 */
const reportActiveStreaming = (
  event: "start" | "progress" | "stop" | "scrobble",
  paused: boolean,
  reason?: "TimeUpdate" | "Pause" | "Unpause",
): void => {
  const session = activeStreaming;
  if (!session) return;
  void reportStreamingPlayback(session.source, {
    event,
    sessionId: session.sessionId,
    ...(session.mediaSourceId ? { mediaSourceId: session.mediaSourceId } : {}),
    positionMs: lastPosition,
    paused,
    ...(reason ? { reason } : {}),
  }).catch((error: unknown) => {
    console.warn("[android:player] 流媒体播放上报失败", error);
  });
};

/**
 * 启动进度心跳，播放中每 15 秒上报一次续听位置
 */
const startStreamingProgress = (): void => {
  if (activeStreaming === null || streamingProgressTimer !== null) return;
  streamingProgressTimer = window.setInterval(() => {
    if (currentState !== "playing") return;
    reportActiveStreaming("progress", false, "TimeUpdate");
  }, STREAMING_PROGRESS_INTERVAL_MS);
};

/**
 * 结束当前流媒体会话：停止心跳并按需上报结束事件
 * @param report - 是否上报 stop，切歌前由新一次装载接管时不重复上报
 */
const endStreaming = (report = true): void => {
  if (streamingProgressTimer !== null) {
    window.clearInterval(streamingProgressTimer);
    streamingProgressTimer = null;
  }
  if (activeStreaming === null) return;
  if (report) reportActiveStreaming("stop", true);
  activeStreaming = null;
};

/**
 * 把原生状态并入本地缓存，供状态快照与通知栏复用
 * @param native - 原生状态快照
 */
const applyStatus = (native: NativePlayerStatus): void => {
  currentState = STATE_MAP[native.state] ?? "idle";
  if (Number.isFinite(native.position) && native.position >= 0) {
    lastPosition = Math.round(native.position);
  }
  if (Number.isFinite(native.duration) && native.duration > 0) {
    lastDuration = Math.round(native.duration);
  }
  if (Number.isFinite(native.volume) && native.volume >= 0) currentVolume = native.volume;
};

/**
 * 把原生状态快照转成渲染层约定的状态结构
 * @param native - 原生状态快照
 * @returns PlayerStatus
 */
const toPlayerStatus = (native: NativePlayerStatus): PlayerStatus => ({
  state: STATE_MAP[native.state] ?? "idle",
  position: Math.round(native.position),
  duration: Math.round(native.duration),
  volume: native.volume,
  speed: currentSpeed,
  isFinished: native.state === "stopped",
});

/**
 * 把原生播放报错投影成渲染层 sourceError 并做同错误去重
 *
 * 实时 error 事件与回前台 resyncFromNative 共用这一出口，确保冻结期间漏掉的报错只补发一次
 * @param payload - 原生报错负载
 */
const emitNativeError = (payload: {
  message?: string;
  httpStatus?: number;
  position?: number;
  token?: string;
}): void => {
  const token = payload.token ?? activeToken;
  const position =
    typeof payload.position === "number" &&
    Number.isFinite(payload.position) &&
    payload.position >= 0
      ? Math.round(payload.position)
      : lastPosition;
  const errorKey = `${token}:${payload.message ?? ""}:${payload.httpStatus ?? ""}:${position}`;
  if (errorKey === lastReportedErrorKey) return;
  lastReportedErrorKey = errorKey;
  endStreaming();
  const failure: PlaybackFailure = {
    error: classifyNativeError(payload.message ?? "", payload.httpStatus),
    position,
    generation: toGeneration(token),
    ...(payload.httpStatus !== undefined ? { httpStatus: payload.httpStatus } : {}),
  };
  applyStatus({
    state: "stopped",
    position,
    duration: lastDuration,
    volume: currentVolume,
    token,
  });
  emit({
    type: "status",
    data: {
      state: "stopped",
      position,
      duration: lastDuration,
      volume: currentVolume,
      speed: currentSpeed,
      isFinished: false,
    },
    terminal: true,
  });
  emit({ type: "sourceError", data: failure });
};

/** 判断适配器或核心层当前是否正处于装载新曲阶段 */
const isPlaybackLoading = (): boolean =>
  currentState === "loading" || useStatusStore().trackLoading;

/**
 * 用原生快照校正渲染层状态，必要时补发被丢失的曲尾或错误事件
 *
 * 后台期间渲染层可能被系统冻结或丢弃，错过曲尾、停止或错误推送；
 * 回到前台先对齐原生真值，避免出现"界面显示还在播、实际已停"的假状态，
 * 并把冻结期间漏掉的曲尾补成 ended、把因断流停在 idle 的错误补成 sourceError，让恢复逻辑接上
 */
const resyncFromNative = async (): Promise<void> => {
  // 核心层 loadTrack 发起时会同步置位 trackLoading，此时适配器 currentState 可能尚未切到 loading；
  // 若仍回读旧快照并触发 handleNativeAdvance，会误把正在加载的新曲回滚取消并清空播放器
  if (isPlaybackLoading()) return;
  const genBefore = generation;
  const tokenBefore = activeToken;
  const metaIdBefore = currentMeta?.id;
  let native: NativePlayerStatus;
  try {
    native = await playerPlugin.getStatus();
  } catch (error) {
    console.warn("[android:player] 回到前台读取原生状态失败", error);
    return;
  }
  if (
    !native ||
    isPlaybackLoading() ||
    generation !== genBefore ||
    activeToken !== tokenBefore ||
    currentMeta?.id !== metaIdBefore
  ) {
    return;
  }
  // 冻结期间可能已在原生侧前进一格，此时原生 currentToken 会切到新曲的 mediaId（与旧 activeToken 不同）；
  // 必须先识别曲目切换再判 stale，否则这里永远被 isStale(native.token) 提前拦截，
  // 导致漏收 trackAdvanced 后无法对齐当前曲、也无法补发新曲在后台发生的 lastError 或 ended
  const advancedIndex = native.currentMediaId
    ? queue.value.findIndex((item) => item.id === native.currentMediaId)
    : -1;
  const advanced =
    advancedIndex >= 0 && Boolean(currentMeta?.id) && native.currentMediaId !== currentMeta?.id;
  if (advanced) {
    handleNativeAdvance({ mediaId: native.currentMediaId ?? "", reason: "auto" });
  } else if (isStale(native.token)) {
    return;
  }
  if (native.state === "idle" && native.lastError && !isStale(native.lastError.token)) {
    emitNativeError(native.lastError);
    return;
  }
  const missedEnding = native.state === "stopped" && currentState === "playing" && lastDuration > 0;
  applyStatus(native);
  emit({ type: "status", data: toPlayerStatus(native), terminal: missedEnding });
  if (missedEnding) {
    endStreaming();
    emit({ type: "ended", generation: toGeneration(native.token) });
  }
};

/**
 * 监听页面可见性变化，回到前台时与原生对齐一次
 */
const watchVisibilityResync = (): void => {
  if (visibilityBound) return;
  visibilityBound = true;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    void resyncFromNative();
    // WebView 冻结期间通知栏的收藏只留在原生待取清单里，回到前台补一次
    void useLibraryStore().mergeNativeLikeChanges();
  });
};

/**
 * 播放/暂停指令落地后回读一次原生状态并推送
 *
 * 渲染层点击时已乐观翻转按钮，原生却可能还在淡出动画里、或直接忽略了这次指令，
 * 而可见性对齐只在切前后台时发生，前台停留时没有别的地方纠正，
 * 于是本地 paused、原生仍在播的分叉会一直留着
 */
const confirmNativeState = (): void => {
  if (stateConfirmTimer) clearTimeout(stateConfirmTimer);
  stateConfirmTimer = setTimeout(() => {
    stateConfirmTimer = null;
    void resyncFromNative();
  }, fadeDurationMs + STATE_CONFIRM_MARGIN_MS);
};

/**
 * 原生在曲尾自行前进后，把适配器缓存与渲染层状态对齐
 *
 * 冻结期间曲尾推进由原生代跑一格，这里只改状态、不再装载：
 * 原生已经在播新的一首，任何 load 都会把它切断
 * @param payload - 原生回传的曲目标识与前进原因
 */
const handleNativeAdvance = (payload: { mediaId: string; reason?: string }): void => {
  generation += 1;
  activeToken = payload.mediaId;
  lastReportedErrorKey = "";
  const index = queue.value.findIndex((item) => item.id === payload.mediaId);
  const track = index >= 0 ? queue.value[index] : null;
  currentMeta = track;
  currentSource = null;
  currentTrackMeta = null;
  currentCoverPath = null;
  currentState = "playing";
  lastPosition = 0;
  lastDuration = Math.round(track?.duration ?? 0);
  queueIndex = index;
  liked = false;
  if (payload.reason !== "repeat") endStreaming();
  emit({
    type: "status",
    data: {
      state: "playing",
      position: 0,
      duration: lastDuration,
      volume: currentVolume,
      speed: currentSpeed,
      isFinished: false,
    },
  });
  emit({
    type: "trackAdvanced",
    data: { mediaId: payload.mediaId, repeat: payload.reason === "repeat" },
  });
};

/**
 * 读取本地缓存的音源元数据，未缓存时按需提取一次
 * @returns 原生元数据，非本地源返回 null
 */
const ensureTrackMeta = async (): Promise<NativeTrackMeta | null> => {
  if (currentTrackMeta) return currentTrackMeta;
  if (!currentSource || !isLocalSource(currentSource)) return null;
  try {
    currentTrackMeta = await playerPlugin.extractMetadata({ url: currentSource });
    currentCoverPath = currentTrackMeta.coverPath ?? null;
  } catch (error) {
    console.warn("[android:player] 读取音源元数据失败", error);
  }
  return currentTrackMeta;
};

/**
 * 由原生元数据与权威曲目推导音质信息
 * @param meta - 原生元数据
 * @param track - 渲染层下发的权威曲目
 * @param format - 原生解码出的容器格式
 * @returns 音质信息
 */
const resolveQuality = (
  meta: NativeTrackMeta | null,
  track: Track | null,
  format: string | null,
): AudioQuality => {
  if (track?.quality) return track.quality;
  return {
    sampleRate: meta?.sampleRate ?? 0,
    channels: 2,
    bitsPerSample: meta?.bitDepth ?? 0,
    bitRate: meta?.bitrate ?? 0,
    codec: format ?? "",
  };
};

/**
 * 把本地封面文件读成 base64 data URL
 * @param coverPath - 原生写出的封面绝对路径
 * @returns data URL，读取失败返回 null
 */
const readCoverAsDataUrl = async (coverPath: string): Promise<string | null> => {
  try {
    const response = await fetch(toWebUrl(coverPath));
    if (!response.ok) return null;
    const blob = await response.blob();
    return await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch (error) {
    console.warn("[android:player] 读取封面失败", error);
    return null;
  }
};

/**
 * 读取全部歌词偏移记录
 * @returns 曲目 ID 到偏移毫秒的映射
 */
const readOffsets = (): Record<string, number> => {
  try {
    const raw = localStorage.getItem(LYRIC_OFFSET_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value)) result[key] = value;
    }
    return result;
  } catch (error) {
    console.warn("[android:player] 读取歌词偏移失败", error);
    return {};
  }
};

/**
 * 写入单曲歌词偏移，超过上限时淘汰最早的条目
 * @param trackId - 曲目 ID
 * @param offsetMs - 偏移毫秒
 */
const writeOffset = (trackId: string, offsetMs: number): void => {
  const offsets = readOffsets();
  delete offsets[trackId];
  offsets[trackId] = Math.round(offsetMs);
  const keys = Object.keys(offsets);
  for (const key of keys.slice(0, Math.max(0, keys.length - LYRIC_OFFSET_LIMIT))) {
    delete offsets[key];
  }
  try {
    localStorage.setItem(LYRIC_OFFSET_KEY, JSON.stringify(offsets));
  } catch (error) {
    console.warn("[android:player] 保存歌词偏移失败", error);
  }
};

/**
 * 挑选可交给原生加载的封面地址
 *
 * 流媒体封面已被下载到应用缓存并转成 Capacitor 的本地文件 URL，本地曲目则走抽帧封面，
 * 只有 http、file 与 Capacitor 本地地址 Media3 才能读，其余占位协议直接丢弃
 * @param cover - 渲染层的封面地址
 * @returns 原生可读取的地址，不可用时为 null
 */
const nativeCoverUrl = (cover: string | undefined): string | null => {
  const normalized = cover?.trim();
  if (!normalized) return null;
  if (normalized.startsWith("http") || normalized.startsWith("file:")) return normalized;
  if (normalized.includes("/_capacitor_file_")) return normalized;
  return null;
};

/**
 * 把当前曲目与播放状态推给原生，驱动 MediaSession 通知栏与锁屏
 */
const pushNowPlaying = (): void => {
  const track = currentMeta;
  if (!track) return;
  const coverPath =
    currentCoverPath && currentCoverPath !== "null" && currentCoverPath.trim()
      ? currentCoverPath
      : null;
  playerPlugin
    .updateNowPlaying({
      title: track.title,
      artist: track.artists.map((item) => item.name).join(" / "),
      album: track.album?.name ?? "",
      coverPath,
      coverUrl: coverPath ? null : nativeCoverUrl(track.cover),
      duration: lastDuration || track.duration,
      hasPrev: queueIndex > 0,
      hasNext: queueIndex >= 0 && queueIndex < queueLength.value - 1,
      liked,
      trackId: track.id,
      source: track.source,
    })
    .catch((error: unknown) => {
      console.warn("[android:player] 更新通知栏失败", error);
    });
};

/**
 * 绑定原生播放事件，全部按 token 过滤过期推送
 */
const bindNativeEvents = (): void => {
  if (eventsBound) return;
  eventsBound = true;

  onPlayerEvent<NativePlayerStatus>("stateChanged", (native) => {
    if (!native || isStale(native.token)) return;
    applyStatus(native);
    // 原生因报错退回 idle 时标记 terminal，避免核心层把紧随 error 之后的 status 当成外部 stop 并作废刚起的恢复加载
    const terminal = native.state === "idle" && Boolean(native.lastError);
    emit({ type: "status", data: toPlayerStatus(native), terminal });
  });

  onPlayerEvent<{ position: number; duration: number; token: string }>("position", (payload) => {
    if (!payload || isStale(payload.token)) return;
    lastPosition = Math.round(payload.position);
    if (payload.duration > 0) lastDuration = Math.round(payload.duration);
    emit({ type: "position", data: { position: lastPosition, duration: lastDuration } });
  });

  onPlayerEvent<{ token: string }>("ended", (payload) => {
    if (!payload || isStale(payload.token)) return;
    endStreaming();
    const native: NativePlayerStatus = {
      state: "stopped",
      position: lastDuration,
      duration: lastDuration,
      volume: currentVolume,
      token: payload.token,
    };
    applyStatus(native);
    emit({ type: "status", data: toPlayerStatus(native), terminal: true });
    emit({ type: "ended", generation: toGeneration(payload.token) });
  });

  onPlayerEvent<{ message?: string; httpStatus?: number; position?: number; token?: string }>(
    "error",
    (payload) => {
      if (!payload || isStale(payload.token)) return;
      emitNativeError(payload);
    },
  );

  onPlayerEvent<FftData>("fftData", (payload) => {
    if (!payload) return;
    lastFft = { ldata: payload.ldata ?? [], rdata: payload.rdata ?? [] };
    emit({ type: "fftData", data: lastFft });
  });

  onPlayerEvent<{ type: string }>("command", (payload) => {
    const factory = payload ? COMMAND_EVENTS[payload.type] : undefined;
    if (factory) emit(factory());
  });

  onPlayerEvent<{ mediaId?: string; reason?: string }>("trackAdvanced", (payload) => {
    if (!payload?.mediaId) return;
    handleNativeAdvance({ mediaId: payload.mediaId, reason: payload.reason });
  });

  // 应用不在场时由通知栏翻转的收藏：原生先写了本地待取清单，这里只补一次渲染层同步
  onPlayerEvent<{ trackId?: string; liked?: boolean }>("likeChanged", (payload) => {
    if (!payload?.trackId) return;
    useLibraryStore().setLiked(payload.trackId, Boolean(payload.liked));
  });

  // Android WebView 在后台/切网时不一定可靠派发 window online 事件；
  // 原生 ConnectivityManager 确认默认网络恢复后主动桥接过来，同时对账一次原生状态
  onPlayerEvent("networkAvailable", () => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("online"));
    }
    void resyncFromNative();
  });
};

/**
 * 执行一次原生加载，并把结果包装成渲染层约定的 LoadResult
 * @param source - 音源地址
 * @param options - 载入参数
 * @returns 载入结果
 */
const loadSource = async (
  source: string,
  options: LoadOptions = {},
): Promise<IpcResponse<LoadResult>> => {
  if (options.refreshAt !== undefined && options.refreshAt <= Date.now()) {
    return { success: false, error: ErrorCode.MEDIA_URL_EXPIRED };
  }
  // 首次装载时才装队列联动：平台 API 创建时 Pinia 还没激活
  installNativeNextItemWatchers();
  endStreaming();
  generation += 1;
  const token = String(generation);
  activeToken = token;
  lastReportedErrorKey = "";
  currentState = "loading";
  lastPosition = Math.round(options.startPosition ?? 0);
  lastDuration = 0;
  currentSource = source;
  currentMeta = options.meta ?? null;
  currentCoverPath = null;
  currentTrackMeta = null;
  currentLoadResult = null;

  const headers = (options as LoadOptionsWithHeaders).headers;
  const autoPlay = options.autoPlay !== false;
  let playableUrl = toPlayableUrl(source);
  let playableHeaders = headers;
  // 流媒体占位地址在桌面由主进程解析，Android 必须在装载前换成真实地址与鉴权头
  if (source.startsWith("streaming://")) {
    try {
      const resolved = await resolveStreamingPlaybackSource(source);
      playableUrl = resolved.url;
      activeStreaming = {
        source,
        sessionId: resolved.sessionId ?? crypto.randomUUID(),
        ...(resolved.mediaSourceId ? { mediaSourceId: resolved.mediaSourceId } : {}),
      };
      if (Object.keys(resolved.headers).length > 0) {
        playableHeaders = { ...resolved.headers, ...headers };
      }
    } catch (error) {
      currentState = "idle";
      return { success: false, error: describeError(error) || ErrorCode.PLAYBACK_FAILED };
    }
    if (isStale(token)) return { success: false, error: ErrorCode.LOAD_SUPERSEDED };
  }
  const nativeOptions: NativeLoadOptions = {
    url: playableUrl,
    autoPlay,
    token,
    ...(playableHeaders && Object.keys(playableHeaders).length > 0
      ? { headers: playableHeaders }
      : {}),
  };

  try {
    const result = await playerPlugin.load(nativeOptions);
    if (isStale(token)) return { success: false, error: ErrorCode.LOAD_SUPERSEDED };
    currentLoadResult = result;
    lastDuration = Math.round(result.duration ?? 0);
    currentState = autoPlay ? "playing" : "paused";

    if (lastPosition > 0) {
      await playerPlugin.seek({ position: lastPosition }).catch((error: unknown) => {
        console.warn("[android:player] 载入起点定位失败", error);
      });
    }

    if (activeStreaming) {
      reportActiveStreaming("start", !autoPlay);
      if (autoPlay) startStreamingProgress();
    }

    if (isLocalSource(source)) {
      try {
        currentTrackMeta = await playerPlugin.extractMetadata({ url: source });
        currentCoverPath = currentTrackMeta.coverPath ?? null;
      } catch (error) {
        console.warn("[android:player] 提取内嵌元数据失败", error);
      }
    }

    const meta = currentTrackMeta;
    const track = currentMeta;
    const duration = lastDuration || meta?.duration || track?.duration || 0;
    const quality = resolveQuality(meta, track, result.format ?? null);
    const cover = currentCoverPath ? toWebUrl(currentCoverPath) : track?.cover;
    const mediaInfo: MediaInfo = {
      duration,
      ...(meta?.title ? { title: meta.title } : {}),
      ...(meta?.artist ? { artists: [{ name: meta.artist }] } : {}),
      ...(meta?.album ? { album: { name: meta.album } } : {}),
      ...(cover ? { cover } : {}),
      quality,
    };
    const externalLyrics = isLocalSource(source) ? await findSidecarLyricFiles(source) : [];
    const detail: TrackDetail = {
      quality,
      externalLyrics,
      ...(meta?.lyrics ? { embeddedLyric: meta.lyrics } : {}),
    };

    refreshNowPlaying?.();

    return {
      success: true,
      data: {
        generation,
        detail,
        playback: {
          position: lastPosition,
          state: currentState,
          speed: currentSpeed,
          timestamp: Date.now(),
        },
        mediaInfo,
      },
    };
  } catch (error) {
    if (isStale(token)) return { success: false, error: ErrorCode.LOAD_SUPERSEDED };
    currentState = "idle";
    lastDuration = 0;
    console.warn("[android:player] 原生加载失败", error);
    return { success: false, error: classifyNativeError(describeError(error)) };
  }
};

/**
 * 把整组均衡器设置下发给原生
 * @returns 下发结果
 */
const applyEqualizer = async (): Promise<IpcResponse> => {
  try {
    await playerPlugin.setEqualizer(equalizer);
    return { success: true };
  } catch (error) {
    return { success: false, error: classifyNativeError(describeError(error)) };
  }
};

/**
 * 创建 Android 播放 API
 *
 * 队列真值、播放模式与裁判逻辑全部留在渲染层 `src/core/player`，
 * 适配器只负责把原生 ExoPlayer 的操作与事件映射成桌面版 PlayerApi 的形状
 * @returns PlayerApi 实现
 */
export const createPlayerApi = (): PlayerApi => {
  bindNativeEvents();
  watchVisibilityResync();

  return {
    /**
     * 记录待交接的下一曲。Android 没有原生 PCM 备用槽位，也没有交叉淡入，
     * 明确返回未就绪，让渲染层在曲尾自然切歌而不是提前切断当前曲目
     * @param id - 预载任务标识
     * @param source - 下一曲音源
     * @returns 始终未就绪
     */
    prepareNext: async (id, source): Promise<PreparedTrackResult> => {
      pendingPrepared = { id, source };
      return { ready: false };
    },

    /**
     * 取消待交接记录
     * @param id - 预载任务标识
     */
    cancelPrepared: async (id) => {
      if (pendingPrepared?.id === id) pendingPrepared = null;
    },

    /**
     * 直接执行下一曲的原生加载，代替桌面的交叉淡入交接
     * @param id - 预载任务标识
     * @param source - 下一曲音源
     * @param _remainingMs - 当前曲剩余时间，Android 不退化为提前切歌
     * @param _preference - 交接偏好，Android 未使用
     * @param options - 下一曲的权威元数据与播放上下文
     * @returns 载入结果
     */
    transitionPrepared: async (id, source, _remainingMs, _preference, options) => {
      if (!pendingPrepared || pendingPrepared.id !== id) {
        return { success: false, error: ErrorCode.PLAYBACK_FAILED };
      }
      pendingPrepared = null;
      return loadSource(source, { ...options, autoPlay: options.autoPlay ?? true });
    },

    load: loadSource,

    /**
     * 推送通知栏歌词行，由渲染层的节流逻辑调用
     * @param payload - 当前歌词行与下一条歌词
     */
    setNotificationLyric: async (payload): Promise<void> => {
      await playerPlugin.setNotificationLyric({
        line: payload.line,
        next: payload.next,
        asTitle: payload.asTitle ?? false,
      });
    },

    play: async (): Promise<IpcResponse> => {
      try {
        await playerPlugin.play();
        currentState = "playing";
        reportActiveStreaming("progress", false, "Unpause");
        startStreamingProgress();
        confirmNativeState();
        return { success: true };
      } catch (error) {
        return { success: false, error: classifyNativeError(describeError(error)) };
      }
    },

    pause: async (): Promise<IpcResponse> => {
      try {
        await playerPlugin.pause();
        currentState = "paused";
        reportActiveStreaming("progress", true, "Pause");
        confirmNativeState();
        return { success: true };
      } catch (error) {
        return { success: false, error: classifyNativeError(describeError(error)) };
      }
    },

    stop: async (): Promise<IpcResponse> => {
      endStreaming();
      generation += 1;
      activeToken = String(generation);
      lastReportedErrorKey = "";
      pendingPrepared = null;
      currentState = "stopped";
      lastPosition = 0;
      try {
        await playerPlugin.stop();
        return { success: true };
      } catch (error) {
        return { success: false, error: classifyNativeError(describeError(error)) };
      }
    },

    seek: async (positionMs): Promise<IpcResponse> => {
      const target = Math.max(0, Math.round(positionMs));
      try {
        await playerPlugin.seek({ position: target });
        lastPosition = target;
        return { success: true };
      } catch (error) {
        return { success: false, error: classifyNativeError(describeError(error)) };
      }
    },

    setVolume: async (volume): Promise<IpcResponse> => {
      const level = Math.min(1, Math.max(0, volume));
      currentVolume = level;
      try {
        await playerPlugin.setVolume({ volume: level });
        return { success: true };
      } catch (error) {
        return { success: false, error: classifyNativeError(describeError(error)) };
      }
    },

    /**
     * 设备切换暂停由系统音频焦点统一处理，Android 侧只保留接口语义
     * @returns 空实现成功
     */
    setPauseOnDeviceSwitch: async (_enabled): Promise<IpcResponse> => ({ success: true }),

    getVolume: async (): Promise<IpcResponse<number>> => {
      try {
        const native = await playerPlugin.getStatus();
        currentVolume = native.volume;
        return { success: true, data: native.volume };
      } catch {
        return { success: true, data: currentVolume };
      }
    },

    getStatus: async (): Promise<IpcResponse<PlayerStatus>> => {
      try {
        const native = await playerPlugin.getStatus();
        applyStatus(native);
        return { success: true, data: toPlayerStatus(native) };
      } catch (error) {
        return { success: false, error: classifyNativeError(describeError(error)) };
      }
    },

    /**
     * 接管仍在运行的原生会话
     *
     * 界面重建时原生服务还挂着上一次的播放，这里只回读快照把渲染层对齐；
     * 任何 load 或 stop 都会切断正在发声的音频，所以只在原生连媒体项都没了时才放弃接管
     * @returns 接管后的播放状态；原生没有媒体项（已停止或从未装载）时返回 null
     */
    adoptNativeSession: async (): Promise<PlayerStatus | null> => {
      let native: NativePlayerStatus;
      try {
        native = await playerPlugin.getStatus();
      } catch (error) {
        console.warn("[android:player] 读取原生会话失败", error);
        return null;
      }
      // 媒体项就是原生会话本身，它没了才说明没有可接管的东西
      if (!native?.currentMediaId) return null;
      // 界面重建期间原生可能已推进到队列里的下一首，先补齐切歌再对齐状态
      const advancedIndex = queue.value.findIndex((item) => item.id === native.currentMediaId);
      if (advancedIndex >= 0 && currentMeta?.id !== native.currentMediaId) {
        handleNativeAdvance({ mediaId: native.currentMediaId, reason: "auto" });
      }
      // 单曲装载的媒体项 id 是装载令牌而不是曲目 id，队列里找不到就沿用重建前的当前曲目
      if (!currentMeta) currentMeta = useStatusStore().currentTrack;
      if (advancedIndex >= 0 && currentMeta) queueIndex = advancedIndex;
      if (currentMeta) lastDuration = native.duration > 0 ? native.duration : currentMeta.duration;
      // 事件回传的 token 属于原生现存会话，认下它，后续 stateChanged/position 才不会被判成过期代次
      activeToken = native.token;
      applyStatus(native);
      // 界面重建后队列联动监听器随渲染进程一起丢了，重装即可；首次 arm 交给状态变化触发，
      // 此刻 status.state 还是重建前的空闲值，立即 arm 会把原生已预置的队列窗口清掉
      installNativeNextItemWatchers();
      // 通知栏与锁屏的元数据随渲染进程丢失，接管后必须重新推一份
      pushNowPlaying();
      return toPlayerStatus(native);
    },

    /**
     * 界面重建后按曲目重新读一次详情
     *
     * 内嵌歌词与同名歌词文件都挂在 TrackDetail 上，而它不跨会话保存；
     * 只在接管/重建路径调用，切歌路径不会走这里
     * @param track - 当前曲目
     * @returns 曲目详情，远程曲目或读取失败时返回 null
     */
    readTrackDetail: async (track: Track): Promise<TrackDetail | null> => {
      // 远程/流媒体的 path 是占位符，读不出本地歌词，交给渲染层走在线匹配
      if (!track.path || !isLocalSource(track.path)) return null;
      try {
        const meta = await playerPlugin.extractMetadata({ url: track.path });
        const externalLyrics = await findSidecarLyricFiles(track.path);
        return {
          quality: resolveQuality(meta, track, null),
          externalLyrics,
          ...(meta?.lyrics ? { embeddedLyric: meta.lyrics } : {}),
        };
      } catch (error) {
        console.warn("[android:player] 重建时读取曲目详情失败", error);
        return null;
      }
    },

    getStreamInfo: async (): Promise<IpcResponse<AudioStreamInfo>> => {
      const meta = await ensureTrackMeta();
      const sourceSampleRate = meta?.sampleRate ?? currentLoadResult?.sampleRate ?? 0;
      const outputSampleRate = currentLoadResult?.sampleRate ?? sourceSampleRate;
      return {
        success: true,
        data: {
          deviceName: SYSTEM_DEVICE.name,
          isExclusive: false,
          outputSampleRate,
          outputChannels: 2,
          outputBits: meta?.bitDepth ?? 16,
          sourceSampleRate,
          sourceBits: meta?.bitDepth ?? 0,
          isResampling: sourceSampleRate > 0 && sourceSampleRate !== outputSampleRate,
          isEqualizerActive: equalizer.enabled,
          isTempoActive: currentSpeed !== 1,
          speed: currentSpeed,
          isNormalizationActive: normalizationEnabled,
          isLimiterActive: equalizer.enabled,
        },
      };
    },

    setFftEnabled: async (enabled): Promise<IpcResponse> => {
      try {
        await playerPlugin.setFftEnabled({ enabled });
        if (!enabled) lastFft = { ldata: [], rdata: [] };
        return { success: true };
      } catch (error) {
        return { success: false, error: classifyNativeError(describeError(error)) };
      }
    },

    getFftData: async (): Promise<IpcResponse<FftData>> => ({ success: true, data: lastFft }),

    setFadeDuration: async (ms): Promise<IpcResponse> => {
      fadeDurationMs = Math.max(0, Math.round(ms));
      try {
        // 原生侧自己按这个时长做淡入淡出，IPC 只是镜像一份给 getFadeDuration 读取
        await playerPlugin.setFadeDuration({ duration: fadeDurationMs });
        return { success: true };
      } catch (error) {
        // 只报一次：设置页每次失焦都会重下发，重复刷屏没有意义
        if (!fadeDurationWarned) {
          fadeDurationWarned = true;
          console.warn("[android:player] 同步淡入淡出时长失败", error);
        }
        return { success: false, error: classifyNativeError(describeError(error)) };
      }
    },

    getFadeDuration: async (): Promise<IpcResponse<number>> => ({
      success: true,
      data: fadeDurationMs,
    }),

    getCoverRaw: async (): Promise<IpcResponse<string | null>> => {
      const meta = await ensureTrackMeta();
      if (!meta?.coverPath) return { success: true, data: null };
      return { success: true, data: await readCoverAsDataUrl(meta.coverPath) };
    },

    readLyricFile: async (filePath): Promise<IpcResponse<string>> => {
      try {
        if (/^https?:/i.test(filePath)) {
          const response = await httpPlugin.request({ url: filePath });
          if (response.status >= 400) return { success: false, error: ErrorCode.NETWORK_ERROR };
          return { success: true, data: response.body };
        }
        if (/^content:/i.test(filePath)) {
          const { text } = await libraryPlugin.readLyricText({ uri: filePath });
          if (!text.trim()) return { success: false, error: ErrorCode.FILE_NOT_FOUND };
          return { success: true, data: text };
        }
        const response = await fetch(toWebUrl(filePath));
        if (!response.ok) return { success: false, error: ErrorCode.FILE_NOT_FOUND };
        return { success: true, data: await response.text() };
      } catch (error) {
        return { success: false, error: classifyNativeError(describeError(error)) };
      }
    },

    reinit: async (): Promise<IpcResponse> => ({ success: true }),

    setNormalizationEnabled: async (enabled): Promise<IpcResponse> => {
      normalizationEnabled = enabled;
      return { success: true };
    },

    setEqualizerEnabled: async (enabled): Promise<IpcResponse> => {
      equalizer = { ...equalizer, enabled };
      return applyEqualizer();
    },

    setEqualizerBands: async (gainsDb): Promise<IpcResponse> => {
      const bands = createFlatBands();
      for (let index = 0; index < EQ_BAND_COUNT; index += 1) {
        const value = gainsDb[index];
        bands[index] = Number.isFinite(value) ? value : 0;
      }
      equalizer = { ...equalizer, bands };
      return applyEqualizer();
    },

    setPreampGain: async (preampDb): Promise<IpcResponse> => {
      equalizer = { ...equalizer, preamp: Number.isFinite(preampDb) ? preampDb : 0 };
      return applyEqualizer();
    },

    setSpeed: async (speed): Promise<IpcResponse> => {
      const value = Math.min(2, Math.max(0.5, speed));
      try {
        await playerPlugin.setSpeed({ speed: value });
        currentSpeed = value;
        return { success: true };
      } catch (error) {
        return { success: false, error: classifyNativeError(describeError(error)) };
      }
    },

    setPitch: async (semitones): Promise<IpcResponse> => {
      if (Math.abs(semitones) < 0.001) return { success: true };
      return { success: false, error: ErrorCode.UNKNOWN };
    },

    setPitchSync: async (_sync): Promise<IpcResponse> => {
      return { success: true };
    },

    getOutputDevices: async (): Promise<IpcResponse<AudioDevice[]>> => ({
      success: true,
      data: [SYSTEM_DEVICE],
    }),

    getDefaultDeviceName: async (): Promise<IpcResponse<string | null>> => ({
      success: true,
      data: SYSTEM_DEVICE.name,
    }),

    setOutputDevice: async (_deviceId, _pauseBeforeSwitch): Promise<IpcResponse> => ({
      success: true,
    }),

    getSelectedDeviceName: async (): Promise<IpcResponse<string | null>> => ({
      success: true,
      data: SYSTEM_DEVICE.name,
    }),

    syncPlayMode: (repeatMode: RepeatMode, shuffleMode: ShuffleMode): void => {
      void repeatMode;
      void shuffleMode;
      refreshNowPlaying?.();
    },

    syncQueueIndex: (index: number): void => {
      queueIndex = index;
      refreshNowPlaying?.();
    },

    syncLikeState: (isLiked: boolean): void => {
      liked = isLiked;
      refreshNowPlaying?.();
    },

    drainNativeLikeChanges: async (): Promise<Record<string, boolean> | null> => {
      try {
        return await playerPlugin.drainLikeChanges();
      } catch (error: unknown) {
        console.warn("[android:player] 读取原生收藏记录失败", error);
        return null;
      }
    },

    dispatch: (_type: string): void => {
      /** 渲染层从不调用 dispatch；原生控制命令走 command 事件，无需在此广播 */
    },

    respondQueue: (_requestId: string, _snapshot): void => {
      /** Android 没有主进程仲裁队列，队列快照无需回传 */
    },

    respondSeek: (_requestId: string, _success: boolean): void => {
      /** Android 没有外部定位请求，无需回传 */
    },

    onEvent: (callback: (event: PlayerEvent) => void): (() => void) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
  };
};

/**
 * 创建 Android 现在播放 API
 *
 * 把当前曲目与播放状态推给原生 MediaSession，同时承担 Android 端缺失的歌词偏移存储与回推
 * @returns NowPlayingApi 实现
 */
export const createNowPlayingApi = (): NowPlayingApi => {
  const offsetListeners = new Set<(data: NowPlayingLyricOffsetSync) => void>();
  let lastPayload: NowPlayingUpdatePayload | null = null;
  let lastOffsetTrackId: string | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  /** 立即刷新通知栏与锁屏信息 */
  const flush = (): void => {
    pushNowPlaying();
  };

  refreshNowPlaying = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    flush();
  };

  /** 延迟合并高频状态变化，避免通知栏频繁重建 */
  const scheduleFlush = (): void => {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, 300);
  };

  /** 派发歌词偏移变化 */
  const emitOffset = (data: NowPlayingLyricOffsetSync): void => {
    for (const listener of offsetListeners) {
      try {
        listener(data);
      } catch (error) {
        console.error("[android:nowPlaying] 歌词偏移处理失败", error);
      }
    }
  };

  return {
    update: (payload: NowPlayingUpdatePayload): void => {
      lastPayload = payload;
      currentMeta = payload.track;
      if (!payload.track) {
        currentCoverPath = null;
        if (lastOffsetTrackId !== null) {
          lastOffsetTrackId = null;
          emitOffset({ trackId: null, offsetMs: 0 });
        }
        return;
      }
      const trackId = payload.track.id;
      if (trackId !== lastOffsetTrackId) {
        lastOffsetTrackId = trackId;
        emitOffset({ trackId, offsetMs: readOffsets()[trackId] ?? 0 });
      }
      scheduleFlush();
    },

    requestSnapshot: async (): Promise<NowPlayingSnapshot> => {
      const track = lastPayload ? lastPayload.track : currentMeta;
      const trackId = track?.id ?? null;
      return {
        track,
        lyric: lastPayload?.lyric ?? [],
        source: lastPayload?.source ?? null,
        position: lastPosition,
        playing: currentState === "playing",
        state: currentState,
        speed: currentSpeed,
        lyricOffsetMs: trackId ? (readOffsets()[trackId] ?? 0) : 0,
        sendTimestamp: Date.now(),
      };
    },

    setLyricOffset: (trackId: string, offsetMs: number): void => {
      writeOffset(trackId, offsetMs);
      if (lastOffsetTrackId === null || trackId === lastOffsetTrackId) {
        emitOffset({ trackId, offsetMs: Math.round(offsetMs) });
      }
    },

    onTrackChange: () => () => {},

    onLyricChange: () => () => {},

    onPositionSync: () => () => {},

    onLyricOffsetChange: (handler: (data: NowPlayingLyricOffsetSync) => void): (() => void) => {
      offsetListeners.add(handler);
      return () => {
        offsetListeners.delete(handler);
      };
    },
  };
};

/** Android v1 没有 AutoMix 运行时，组件一律报告为不支持 */
const AUTOMIX_STATUS: AutoMixComponentStatus = {
  state: "missing",
  models: (["beat", "demucs", "runtime"] as const).map((id) => ({
    id,
    state: "unsupported",
    received: 0,
    total: 0,
  })),
};

/**
 * 创建 Android 自动混音 API，v1 不支持自动混音，返回合法占位状态
 * @returns 占位实现
 */
export const createAutomixApi = (): AutoMixApi => ({
  getStatus: async () => AUTOMIX_STATUS,
  download: async () => AUTOMIX_STATUS,
  cancelDownload: async () => {},
  onStatus: () => () => {},
});

/**
 * 创建 Android 动态封面 API，v1 不支持动态封面，解析结果恒为空
 * @returns 占位实现
 */
export const createMotionCoverApi = (): MotionCoverApi =>
  stubApi<MotionCoverApi>("motionCover", { resolve: async () => null });
