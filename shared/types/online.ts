import type { Platform } from "./platform";

/** 与具体平台无关的在线功能标识，路由、入口显隐与插件声明共用 */
export type OnlineFeature =
  | "search"
  | "songUrl"
  | "songDetail"
  | "lyrics"
  | "comments"
  | "cover"
  | "album"
  | "artist"
  | "playlist"
  | "recommend"
  | "user";

/** 在线提供方的来源；网易云兜底也是一条普通的官方提供方路径 */
export type OnlineProviderKind = "official" | "plugin" | "fallback";

/** 一个提供方实际声明的能力，平台是数据而不是调用方猜测 */
export interface OnlineProviderDescriptor {
  /** 注册表内唯一标识，例如 official:qqmusic 或 plugin:example:qqmusic */
  id: string;
  kind: OnlineProviderKind;
  platform: Platform;
  features: readonly OnlineFeature[];
}

/** 插件在清单或运行时注册时声明的平台能力 */
export interface PluginOnlineCapability {
  platform: Platform;
  features: OnlineFeature[];
}

/** 功能解析后的鉴权结论，hidden 表示入口不应出现 */
export type OnlineAccess = "available" | "loginRequired" | "hidden";

/** 交给界面消费的功能解析结果 */
export interface OnlineFeatureResolution {
  feature: OnlineFeature;
  access: OnlineAccess;
  /** 真正承接请求的平台与提供方，hidden 时为空 */
  platform?: Platform;
  providerId?: string;
  /** 是否走了跨平台网易云兜底 */
  fallback: boolean;
}

/** 首页与账号内容页实际消费的在线能力 */
export type OnlineSurface =
  "personalFm" | "dailyRecommend" | "heartMode" | "likedSongs" | "favorites" | "homeDiscover";

/** 界面可消费的入口状态，available 表示已有真实提供方与可用账号 */
export type OnlineSurfaceState = "available" | "loginRequired" | "unavailable";

/** 单个入口的解析结论，不包含界面文案 */
export interface OnlineSurfaceAvailability {
  surface: OnlineSurface;
  state: OnlineSurfaceState;
  /** 当前用户选择的平台 */
  selectedPlatform: Platform;
  /** 实际承接的底层能力，仅可用或需登录且存在候选时提供 */
  feature?: OnlineFeature;
  providerPlatform?: Platform;
  providerId?: string;
  /** 是否由当前平台之外的网易云兜底承接 */
  fallback: boolean;
  /** 需要补充登录的账号平台，仅 loginRequired 时提供 */
  loginPlatform?: Platform;
}
