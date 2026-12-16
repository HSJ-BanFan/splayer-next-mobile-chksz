import type { Platform } from "@shared/types/platform";
import { detectPlatform, type AppPlatform } from "./detect";

/** 平台能力标识，界面据此裁剪入口而不是依赖运行时报错 */
export type Capability =
  | "localLibrary"
  | "playlist"
  | "streaming"
  | "onlinePlatform"
  | "download"
  | "lyrics"
  | "equalizer"
  | "fft"
  | "backgroundPlayback"
  | "deviceSwitch"
  | "desktopLyric"
  | "taskbarLyric"
  | "dynamicIsland"
  | "windowControls"
  | "hotkey"
  | "plugins"
  | "mcp"
  | "externalApi"
  | "autoUpdate"
  | "automix"
  | "audioCapture"
  | "tagEditor"
  /** 云盘数据能力：列表、删除与歌曲纠错，两端都走网易云 weapi */
  | "cloudDrive"
  /** 云盘上传能力：需要原生二进制上传通道，Android 侧暂缺 */
  | "cloudUpload"
  | "aiModel"
  | "motionCover"
  | "opencc"
  | "fileAssociation";

/** 桌面可用的全部能力 */
const DESKTOP_CAPABILITIES: Record<Capability, boolean> = {
  localLibrary: true,
  playlist: true,
  streaming: true,
  onlinePlatform: true,
  download: true,
  lyrics: true,
  equalizer: true,
  fft: true,
  backgroundPlayback: true,
  deviceSwitch: true,
  desktopLyric: true,
  taskbarLyric: true,
  dynamicIsland: true,
  windowControls: true,
  hotkey: true,
  plugins: true,
  mcp: true,
  externalApi: true,
  autoUpdate: true,
  automix: true,
  audioCapture: true,
  tagEditor: true,
  cloudDrive: true,
  cloudUpload: true,
  aiModel: true,
  motionCover: true,
  opencc: true,
  fileAssociation: true,
};

/** Android 已实现的能力，其余入口在界面上隐藏 */
const ANDROID_CAPABILITIES: Record<Capability, boolean> = {
  localLibrary: true,
  playlist: true,
  streaming: true,
  onlinePlatform: true,
  download: true,
  lyrics: true,
  equalizer: true,
  fft: true,
  backgroundPlayback: true,
  deviceSwitch: true,
  desktopLyric: true,
  taskbarLyric: false,
  dynamicIsland: false,
  windowControls: false,
  hotkey: false,
  plugins: true,
  mcp: false,
  externalApi: false,
  autoUpdate: true,
  automix: false,
  audioCapture: true,
  tagEditor: false,
  cloudDrive: true,
  cloudUpload: false,
  aiModel: false,
  motionCover: false,
  opencc: false,
  fileAssociation: true,
};

/** 当前平台 */
export const platform: AppPlatform = detectPlatform();

/** 当前平台的能力表 */
export const capabilities: Record<Capability, boolean> =
  platform === "android" ? ANDROID_CAPABILITIES : DESKTOP_CAPABILITIES;

/**
 * 判断当前平台是否具备某项能力
 * @param capability - 能力标识
 * @returns 是否可用
 */
export const can = (capability: Capability): boolean => capabilities[capability];

/**
 * 本机可以直接搜索的在线平台
 *
 * 只列出官方接口真正可用的平台：Android 侧官方实现覆盖网易云、酷我、咪咕、
 * QQ 音乐与酷狗（后两者只用匿名接口，会员曲目由音源插件补齐）；
 * 桌面端没有酷我与咪咕的官方实现，因此两边列表不同
 */
export const searchablePlatforms: readonly Platform[] =
  platform === "android"
    ? ["netease", "kuwo", "migu", "qqmusic", "kugou"]
    : ["netease", "qqmusic", "kugou"];
