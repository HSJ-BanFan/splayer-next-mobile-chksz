import type { AndroidAudioMode } from "@shared/types/settings";
import type { EqualizerCapabilities, NativeFavoriteChange } from "@shared/types/player";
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
  /** 原生发出推送时的墙钟毫秒时间戳，用于识别 WebView 解冻后才送到的积压帧 */
  emittedAt?: number;
  /** 原生当前媒体项的标识，队列推进后为新的曲目标识 */
  currentMediaId?: string;
  /** 已预置进队列的下一首标识 */
  armedMediaId?: string;
  /** 当前播放项的歌词归属键，原生按它匹配时间轴 */
  itemKey?: string;
  /** 当前播放项的曲目 id，供渲染层确认曲目已对齐后再推送时间轴 */
  currentTrackId?: string;
  /** 当前媒体项在队列里的下标，原生用于恢复重复曲目的准确位置 */
  queueIndex?: number;
  /** 原生实际播放倍率 */
  playbackSpeed?: number;
  /** 原生实际音调倍率 */
  effectivePitch?: number;
  /** 独立移调半音数 */
  pitchSemitones?: number;
  /** 音调同步开关 */
  pitchSync?: boolean;
  /** 用户请求的均衡器开关 */
  equalizerRequested?: boolean;
  /** 均衡器是否实际生效 */
  equalizerActive?: boolean;
  /** 实际频段增益 */
  equalizerBands?: number[];
  /** 实际前置增益 */
  equalizerPreamp?: number;
  /** 系统效果器能力 */
  equalizerCapabilities?: EqualizerCapabilities;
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
  /** 是否由用户明确点播授权接管音频焦点 */
  userInitiated?: boolean;
  /** 曲目令牌，事件回传用于竞态保护 */
  token: string;
  /** 根曲目在队列里的下标，用于给原生窗口内的重复曲目分配独立身份 */
  queueIndex?: number;
}

/** 载入结果 */
export interface NativeLoadResult {
  /** 原生装载就绪时的实际状态，焦点暂停不能由 autoPlay 推断为播放 */
  state: NativePlaybackState;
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
  /** 渲染层收藏状态版本，防止迟到旧值覆盖通知栏点击 */
  likedRevision?: number;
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
  /** 窗口项的歌词归属键，与预置时间轴绑定，避免重复曲目串台 */
  lyricKey?: string;
  /** 该窗口项在队列里的下标，重复曲目据此映射回准确位置 */
  queueIndex?: number;
}

/** 通知栏歌词时间轴上的一行 */
export interface NativeNotificationLyricLine {
  /** 行开始时间，毫秒 */
  startTime: number;
  /** 行结束时间，毫秒 */
  endTime: number;
  /** 通知栏展示文本，已按渲染层规则拼接、截断 */
  text: string;
  /** 优先显示翻译时的通知栏文本，无译文时回退原文 */
  translatedText?: string;
  /** 是否为背景歌词行 */
  isBackground: boolean;
}

/** 某个播放项的通知栏歌词时间轴 */
export interface NativeNotificationLyricTimeline {
  /** 播放项归属键：装载批次的 token，或窗口项的 lyricKey */
  itemKey: string;
  /** 按时间升序的歌词行，空表表示该曲无歌词 */
  lines: NativeNotificationLyricLine[];
  /** 歌词偏移，毫秒 */
  offsetMs: number;
  /** 通知栏歌词开关，false 时清空全部歌词 */
  asTitle: boolean;
  /** 通知栏歌词是否优先显示翻译 */
  showTranslation?: boolean;
  /** 时间轴版本，内容变化或回前台强制对齐时递增 */
  version?: number;
  /** 歌词解析偏好版本，任一影响解析的设置变化时递增 */
  preferenceVersion?: number;
  /** 时间轴来源，缺省按 renderer 处理 */
  source?: "renderer" | "native";
  /** 仅同步偏好，不清空或覆盖已有时间轴 */
  preferenceOnly?: boolean;
}

/** 预置播放窗口参数，顺序即原生连播顺序 */
export interface NativeNextWindowOptions {
  /** 按播放顺序排列的后续曲目 */
  items: NativeNextItemOptions[];
  /** 窗口是否覆盖完整一轮队列，覆盖时原生可按整表循环 */
  loop: boolean;
}

/** 原生元数据队列中的轻量插件曲目附加信息 */
export interface NativeTrackPluginInfo {
  /** 插件 id */
  pluginId: string;
  /** 插件内音源 key */
  source: string;
  /** 取址所需的轻量 musicInfo（仅保留受限标识字段与 extra 标量） */
  musicInfo?: Record<string, unknown>;
}

/** 同步给原生后台 QuickJS 沙箱的内存内置插件脚本载荷 */
export interface NativePluginScriptPayload {
  /** 插件 id */
  pluginId: string;
  /** 解压后的脚本源码 */
  source: string;
  /** 脚本文件名 */
  fileName: string;
  /** 插件声明的 apiLevel */
  apiLevel: number;
  /** 宿主语言 */
  locale: string;
  /** 宿主版本 */
  appVersion: string;
  /** 当前生效的插件设置值 */
  userSettings: Record<string, unknown>;
  /** 脚本头部元信息，供 lx.currentScriptInfo 展示 */
  scriptInfo: {
    name: string;
    description: string;
    version: string;
    author: string;
    homepage: string;
  };
  /** 是否授予网络权限 */
  networkAllowed: boolean;
}

/** 原生元数据队列单曲存根，仅保存身份、展示元数据与可选本机稳定地址 */
export interface NativeTrackStub {
  /** 与 playbackOccurrence 对齐的唯一媒体项标识 */
  mediaId: string;
  /** 歌词归属键（规范曲目身份） */
  itemKey: string;
  /** 曲目业务 id */
  trackId: string;
  /** 平台媒体文件标识（对应 Track.mediaId，如 QQ strMediaMid），与播放 occurrence mediaId 区分 */
  trackMediaId?: string;
  /** 平台二级标识（对应 Track.extId，如酷狗 albumAudioId、咪咕 copyrightId、酷我 rid） */
  trackExtId?: string;
  /** 所属专辑标识（对应 Track.album?.id，如 QQ albumMid） */
  albumId?: string;
  /** 独立插件曲目的轻量身份与取址所需附加字段（仅 source === "plugin" 时携带） */
  pluginInfo?: NativeTrackPluginInfo;
  /** 曲目所属平台（netease / qqmusic / kugou / kuwo / migu / local / streaming / plugin） */
  platform: string;
  /** 曲目标题 */
  title: string;
  /** 艺术家展示串 */
  artist: string;
  /** 专辑名 */
  album: string;
  /** 时长毫秒 */
  duration: number;
  /** 原生可读封面地址 */
  coverUrl?: string | null;
  /** 已知本机文件/缓存 URI（仅限 file:// 或 content://），不含带时效的在线直链 */
  localUrl?: string;
  /** 在渲染层队列中的准确下标 */
  queueIndex: number;
  /** 曲目来源标识 */
  source: string;
}

/** 渲染层推送到原生的元数据队列快照 */
export interface NativeQueueSnapshotOptions {
  /** 从当前曲起步按实际播放顺序排列的曲目存根，最多 200 条 */
  stubs: NativeTrackStub[];
  /** 当前曲目的 mediaId */
  currentMediaId: string;
  /** 当前曲目在渲染层队列中的下标 */
  currentIndex: number;
  /** 当前播放模式标识 */
  playMode: string;
  /** 存根列表是否覆盖完整一轮队列且允许循环绕回 */
  loopWindow: boolean;
  /** 单调递增快照代次 */
  generation: number;
  /** 渲染层完整队列长度，供原生后台追加曲目分配队列下标 */
  queueLength?: number;
}

/** 渲染层同步到原生的心动模式后台续推配置 */
export interface NativeHeartModeConfigOptions {
  /** 当前是否处于心动模式 */
  heartMode: boolean;
  /** 是否开启自动追加「更多推荐」 */
  wantMore: boolean;
  /** 喜欢歌单 ID，缺失时原生跳过智能播放列表回退 */
  playlistId: string;
  /** 智能播放列表类型 */
  type: "fromPlayAll" | "fromPlayOne";
  /** 智能播放列表推荐批次数 */
  count: number;
  /** 智能播放列表起始曲目 ID */
  startMusicId: string;
  /** 本轮已手动移除的曲目 ID */
  excludedTrackIds: string[];
  /** 完整队列的网易云曲目 ID，按队列顺序去重且最多 200 首，与播放窗口存根分开同步 */
  queueTrackIds: string[];
}

/** 原生后台追加且待渲染层落地的单条曲目增量 */
export interface NativeAppendedTrackDelta {
  /** 单调递增的确认版本 */
  revision: number;
  /** 与原生 ExoPlayer 媒体项一致的播放身份 */
  mediaId: string;
  /** 规范曲目身份键（trackIdentity） */
  itemKey: string;
  /** 网易云曲目业务 ID */
  trackId: string;
  /** 追加后的队列下标 */
  queueIndex: number;
  /** 是否为「更多推荐」续推曲目 */
  moreRcmd?: boolean;
  /** 推荐算法标记 */
  algorithm?: string;
  /** 是否为 AI 推荐曲目 */
  recommended?: boolean;
  /** 可直接落入 Pinia 队列的轻量 Track 字段 */
  track: Record<string, unknown>;
}

/** 原生待同步追加曲目快照 */
export interface NativeAppendedTracksResponse {
  /** 最新单调版本 */
  revision: number;
  /** 当前待确认数量 */
  pendingCount?: number;
  /** 按 revision 升序排列的未确认增量 */
  tracks: NativeAppendedTrackDelta[];
}

/** 原生确认追加曲目增量的结果 */
export interface NativeAckQueueDeltaResult {
  /** 本次移除的增量数量 */
  acked: number;
  /** 当前最新单调版本 */
  revision: number;
  /** 剩余待确认数量 */
  pendingCount: number;
}

/** 渲染层同步到原生的后台取址配置快照 */
export interface NativeResolveConfigOptions {
  /** 运行时总开关，false 时禁用原生后台 JIT 解析 */
  enabled: boolean;
  /** 兼容别名，与 enabled 含义一致 */
  nativeBackgroundResolverEnabled?: boolean;
  /** 网易云设备标识 */
  deviceId: string;
  /** 网易云匿名用户标识 */
  nuid: string;
  /** 网易云音质档位 */
  level: string;
  /** 期望编码格式 */
  encodeType: string;
  /** 客户端伪装系统版本 */
  osver: string;
  /** 客户端伪装应用版本 */
  appver: string;
  /** 客户端伪装渠道 */
  channel: string;
}

/** 原生播放器插件，底层为 Media3 ExoPlayer + MediaSessionService */
export interface SplayerPlayerPlugin {
  /** 载入曲目 */
  load: (options: NativeLoadOptions) => Promise<NativeLoadResult>;
  /**
   * 开始或继续播放，自动恢复不授权重新申请焦点
   * @param options - 是否由用户明确要求播放
   */
  play: (options?: { userInitiated?: boolean }) => Promise<void>;
  /** 暂停 */
  pause: () => Promise<void>;
  /** 临时压制主音乐并绑定当前媒体项与原生意图 */
  beginPreview: (options: {
    previewToken: string;
    trackToken: string;
  }) => Promise<{ accepted: boolean; ownsPause: boolean; state: NativePlaybackState }>;
  /** 结束预览并按有效归属与原有策略恢复 */
  endPreview: (options: {
    previewToken: string;
    resume: boolean;
  }) => Promise<{ state: NativePlaybackState }>;
  /** 播放不进入歌曲队列的语音，复用服务焦点 */
  playVoicePreview: (options: {
    token: string;
    previewToken: string;
    url: string;
    position: number;
  }) => Promise<void>;
  /** 控制独立语音解码器 */
  controlVoicePreview: (options: {
    token: string;
    action: "pause" | "resume" | "seek" | "stop" | "status";
    position?: number;
  }) => Promise<{ token: string; playing: boolean; position: number; duration: number }>;
  /** 停止并释放当前曲目 */
  stop: () => Promise<void>;
  /** 跳转到指定毫秒 */
  seek: (options: { position: number }) => Promise<void>;
  /** 设置音量 0-1 */
  setVolume: (options: { volume: number }) => Promise<void>;
  /** 设置播放速度（兼容旧调用） */
  setSpeed: (options: { speed: number }) => Promise<NativePlayerStatus>;
  /** 原子设置播放速度、移调半音与音调同步模式 */
  setPlaybackParameters: (options: {
    speed: number;
    semitones: number;
    pitchSync: boolean;
  }) => Promise<NativePlayerStatus>;
  /** 读取当前快照 */
  getStatus: () => Promise<NativePlayerStatus>;
  /** 开关频谱采集 */
  setFftEnabled: (options: { enabled: boolean }) => Promise<void>;
  /** 更新均衡器 */
  setEqualizer: (options: NativeEqualizerSettings) => Promise<NativePlayerStatus>;
  /** 更新系统媒体信息 */
  updateNowPlaying: (options: NativeNowPlayingInfo) => Promise<void>;
  /** 取走应用不在场时原生记录的收藏变更（兼容旧调用） */
  drainLikeChanges: () => Promise<Record<string, boolean>>;
  /** 读取待渲染层重放的收藏意图，不清空排队 */
  drainFavoriteChanges: () => Promise<{ changes?: NativeFavoriteChange[] }>;
  /** 确认意图已按期望终态执行 */
  ackFavoriteChanges: (options: { requestIds: string[] }) => Promise<void>;
  /** 拒绝意图并回滚通知栏乐观状态 */
  rejectFavoriteChanges: (options: { requestIds: string[]; liked: boolean }) => Promise<{
    affected?: boolean;
    liked?: boolean;
  }>;
  /** 更新通知栏歌词行 */
  setNotificationLyric: (options: {
    line: string;
    next: string;
    asTitle?: boolean;
  }) => Promise<void>;
  /** 下发某个播放项的歌词时间轴，后台由原生推进 */
  setNotificationLyricTimeline: (options: NativeNotificationLyricTimeline) => Promise<void>;
  /** 读取音频文件内嵌元数据与封面 */
  extractMetadata: (options: {
    url: string;
    headers?: Record<string, string>;
  }) => Promise<NativeTrackMeta>;
  /** 预置播放窗口，曲尾由原生按顺序连播 */
  setNextItems: (options: NativeNextWindowOptions) => Promise<{
    entries?: { mediaId: string; lyricKey: string }[];
  }>;
  /** 撤掉预置的播放窗口 */
  clearNextItem: () => Promise<void>;
  /** 同步循环模式，单曲循环交给播放器自己循环 */
  setRepeatMode: (options: { mode: string }) => Promise<void>;
  /** 同步淡入淡出时长，0 表示不做动画直接切换音量 */
  setFadeDuration: (options: { duration: number }) => Promise<void>;
  /** 同步三种互斥音频策略，服务存活时立即切换 */
  setAudioMode: (options: { mode: AndroidAudioMode }) => Promise<void>;
  /** 确认渲染层已接管播放错误，取消原生兜底跳下一首倒计时 */
  acknowledgeError: (options?: { token?: string }) => Promise<void>;
  /** 下发不含在线直链的元数据队列快照，供后台原生 JIT 按需补窗 */
  setNativeQueueSnapshot: (options: NativeQueueSnapshotOptions) => Promise<void>;
  /** 下发原生后台取址所需的设备、音质与总开关配置 */
  setNativeResolveConfig: (options: NativeResolveConfigOptions) => Promise<void>;
  /** 下发心动模式后台续推配置与已移除曲目 */
  setNativeHeartModeConfig: (options: NativeHeartModeConfigOptions) => Promise<void>;
  /** 读取原生后台追加且尚未确认的曲目增量 */
  nativeAppendedTracks: () => Promise<NativeAppendedTracksResponse>;
  /** 确认已落入渲染层队列的原生追加增量 */
  ackNativeQueueDelta: (options: {
    revision: number;
    mediaIds?: string[];
  }) => Promise<NativeAckQueueDeltaResult>;
  /** 同步内存内置插件脚本与偏好变化通知，驱动原生后台 QuickJS 沙箱刷新缓存 */
  setNativePluginScripts: (options: { plugins: NativePluginScriptPayload[] }) => Promise<void>;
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
