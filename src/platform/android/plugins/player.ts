import type { AndroidAudioMode } from "@shared/types/settings";
import { registerNativePlugin, subscribeNativeEvent } from "../native";

/** 原生播放状态 */
export type NativePlaybackState = "idle" | "buffering" | "playing" | "paused" | "stopped";

/** 原生记录的最近一次未恢复播放错误，用于渲染层冻结后回前台补发恢复 */
export interface NativePlayerError {
  /** 原生异常描述 */
  message: string;
  /** 媒体 HTTP 状态码（仅 HTTP 错误存在） */
  httpStatus?: number;
  /** 报错时的播放位置毫秒 */
  position?: number;
  /** 错误所属曲目令牌 */
  token: string;
}

/** 原生播放器快照 */
export interface NativePlayerStatus {
  /** 播放状态 */
  state: NativePlaybackState;
  /** 当前位置毫秒 */
  position: number;
  /** 总时长毫秒，未知为 0 */
  duration: number;
  /** 音量 0-1 */
  volume: number;
  /** 当前曲目的 mediaId，用于丢弃过期事件 */
  token: string;
  /** 原生当前媒体项的标识，队列推进后为新的曲目标识 */
  currentMediaId?: string;
  /** 已预置进队列的下一首标识 */
  armedMediaId?: string;
  /** 最近一次未恢复的播放错误，仅在播放器因报错停在 idle 时附带 */
  lastError?: NativePlayerError;
}

/** 载入参数 */
export interface NativeLoadOptions {
  /** 播放地址，支持本地文件路径与 http(s) */
  url: string;
  /** 请求头，流媒体鉴权需要 */
  headers?: Record<string, string>;
  /** 载入后是否立即播放 */
  autoPlay?: boolean;
  /** 曲目令牌，事件回传用于竞态保护 */
  token: string;
}

/** 载入结果 */
export interface NativeLoadResult {
  /** 解析出的时长毫秒 */
  duration: number;
  /** 音频编码信息，未知时为空串 */
  format: string;
  /** 采样率 */
  sampleRate: number;
}

/** 内嵌元数据 */
export interface NativeTrackMeta {
  /** 标题 */
  title: string;
  /** 艺术家 */
  artist: string;
  /** 专辑 */
  album: string;
  /** 内嵌歌词，不存在为空串 */
  lyrics: string;
  /** 封面文件路径，不存在为 null */
  coverPath: string | null;
  /** 时长毫秒 */
  duration: number;
  /** 位深 */
  bitDepth: number;
  /** 采样率 */
  sampleRate: number;
  /** 比特率 */
  bitrate: number;
}

/** 均衡器设置 */
export interface NativeEqualizerSettings {
  /** 是否启用 */
  enabled: boolean;
  /** 各频段增益 dB，长度 10 */
  bands: number[];
  /** 前置增益 dB */
  preamp: number;
}

/** 系统媒体信息，供通知栏与锁屏使用 */
export interface NativeNowPlayingInfo {
  /** 曲目标题 */
  title: string;
  /** 艺术家 */
  artist: string;
  /** 专辑名 */
  album: string;
  /** 封面文件路径 */
  coverPath: string | null;
  /** 远程封面地址，本地曲目为 null */
  coverUrl?: string | null;
  /** 时长毫秒 */
  duration: number;
  /** 是否可上一首 */
  hasPrev: boolean;
  /** 是否可下一首 */
  hasNext: boolean;
  /** 是否已喜欢 */
  liked: boolean;
  /** 曲目 id，原生在应用不在场时据此写收藏 */
  trackId?: string;
  /** 曲目来源，local 的收藏可由原生直接闭环 */
  source?: string;
}

/** 预置下一首参数，元数据用原始曲名而非歌词，避免切歌瞬间出现上一首歌词 */
export interface NativeNextItemOptions {
  /** 播放地址，支持本地文件路径与 http(s) */
  url: string;
  /** 请求头，流媒体鉴权需要 */
  headers?: Record<string, string>;
  /** 曲目标识，曲尾前进后即成为新的 token */
  mediaId: string;
  /** 标题 */
  title: string;
  /** 艺术家 */
  artist: string;
  /** 专辑名 */
  album: string;
  /** 时长毫秒 */
  duration: number;
  /** 原生可读取的封面地址 */
  coverUrl?: string | null;
  /** 曲目 id，与正在播放信息里的同名参数一致 */
  trackId?: string;
  /** 曲目来源 */
  source?: string;
}

/** 预置播放窗口参数，顺序即原生连播顺序 */
export interface NativeNextWindowOptions {
  /** 按播放顺序排列的后续曲目 */
  items: NativeNextItemOptions[];
  /** 窗口是否覆盖完整一轮队列，覆盖时原生可按整表循环 */
  loop: boolean;
}

/** 原生播放器插件，底层为 Media3 ExoPlayer + MediaSessionService */
export interface SplayerPlayerPlugin {
  /** 载入曲目 */
  load: (options: NativeLoadOptions) => Promise<NativeLoadResult>;
  /** 开始或继续播放 */
  play: () => Promise<void>;
  /** 暂停 */
  pause: () => Promise<void>;
  /** 停止并释放当前曲目 */
  stop: () => Promise<void>;
  /** 跳转到指定毫秒 */
  seek: (options: { position: number }) => Promise<void>;
  /** 设置音量 0-1 */
  setVolume: (options: { volume: number }) => Promise<void>;
  /** 设置播放速度 */
  setSpeed: (options: { speed: number }) => Promise<void>;
  /** 读取当前快照 */
  getStatus: () => Promise<NativePlayerStatus>;
  /** 开关频谱采集 */
  setFftEnabled: (options: { enabled: boolean }) => Promise<void>;
  /** 更新均衡器 */
  setEqualizer: (options: NativeEqualizerSettings) => Promise<void>;
  /** 更新系统媒体信息 */
  updateNowPlaying: (options: NativeNowPlayingInfo) => Promise<void>;
  /** 取走应用不在场时原生记录的收藏变更 */
  drainLikeChanges: () => Promise<Record<string, boolean>>;
  /** 更新通知栏歌词行 */
  setNotificationLyric: (options: {
    line: string;
    next: string;
    asTitle?: boolean;
  }) => Promise<void>;
  /** 读取音频文件内嵌元数据与封面 */
  extractMetadata: (options: {
    url: string;
    headers?: Record<string, string>;
  }) => Promise<NativeTrackMeta>;
  /** 预置播放窗口，曲尾由原生按顺序连播 */
  setNextItems: (options: NativeNextWindowOptions) => Promise<void>;
  /** 撤掉预置的播放窗口 */
  clearNextItem: () => Promise<void>;
  /** 同步循环模式，单曲循环交给播放器自己循环 */
  setRepeatMode: (options: { mode: string }) => Promise<void>;
  /** 同步淡入淡出时长，0 表示不做动画直接切换音量 */
  setFadeDuration: (options: { duration: number }) => Promise<void>;
  /** 同步音频共存模式，服务存活时立即切换 */
  setAudioMode: (options: { mode: AndroidAudioMode }) => Promise<void>;
}

/** 原生播放器代理 */
export const playerPlugin = registerNativePlugin<SplayerPlayerPlugin>("SplayerPlayer");

/**
 * 订阅原生播放器事件
 * @param eventName - 事件名，取值 stateChanged / position / ended / error / fftData
 * @param handler - 事件处理
 * @returns 退订函数
 */
export const onPlayerEvent = <T>(eventName: string, handler: (payload: T) => void): (() => void) =>
  subscribeNativeEvent<T>(playerPlugin as unknown as { addListener: never }, eventName, handler);
