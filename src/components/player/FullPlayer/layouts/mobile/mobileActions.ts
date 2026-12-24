/** 全屏移动端底部功能行的动作标识 */
export type MobileActionId = "comments" | "favorite" | "download" | "desktopLyric" | "fmMode";

/**
 * 动作优先级：数值越大越靠左直显
 *
 * 沿用原模板从左到右的顺序，保证升级后入口位置不跳动；平台能力只控制可见性
 */
export const MOBILE_ACTION_PRIORITY: Readonly<Record<MobileActionId, number>> = Object.freeze({
  comments: 100,
  favorite: 90,
  download: 80,
  desktopLyric: 70,
  fmMode: 60,
});

/** 根据播放状态判断动作是否有显示条件 */
export interface MobileActionState {
  /** 是否已有当前曲目 */
  hasTrack: boolean;
  /** 当前曲目的收藏能力是否可用 */
  favoriteSupported: boolean;
  /** 下载开关与曲目来源是否允许下载 */
  downloadAvailable: boolean;
  /** 运行平台是否支持桌面歌词 */
  desktopLyricSupported: boolean;
  /** 是否处于私人 FM 模式 */
  fmMode: boolean;
}

/**
 * 平台侧对单个动作的可用性覆盖
 *
 * 未提供或为 undefined 表示不限制；false 用于后续按平台登录能力等条件隐藏入口
 */
export type MobileActionAvailability = Partial<Record<MobileActionId, boolean>>;

/** 按优先级从高到低排列的动作标识，同值按标识字典序 */
const MOBILE_ACTION_ORDER = (Object.keys(MOBILE_ACTION_PRIORITY) as MobileActionId[]).sort(
  (a, b) => MOBILE_ACTION_PRIORITY[b] - MOBILE_ACTION_PRIORITY[a] || (a < b ? -1 : a > b ? 1 : 0),
);

/**
 * 判断动作在给定播放状态下是否具备显示条件，不含平台覆盖
 * @param id - 动作标识
 * @param state - 当前播放状态
 * @returns 具备显示条件时为 true
 */
export const isMobileActionAvailable = (id: MobileActionId, state: MobileActionState): boolean => {
  switch (id) {
    case "comments":
      return state.hasTrack;
    case "favorite":
      return state.hasTrack && state.favoriteSupported;
    case "download":
      return state.downloadAvailable;
    case "desktopLyric":
      return state.desktopLyricSupported;
    case "fmMode":
      return state.fmMode;
  }
  return false;
};

/**
 * 判断动作最终是否可见，平台可用性只能进一步隐藏入口
 * @param id - 动作标识
 * @param state - 当前播放状态
 * @param availability - 平台可用性覆盖
 * @returns 最终可见时为 true
 */
export const isMobileActionVisible = (
  id: MobileActionId,
  state: MobileActionState,
  availability: MobileActionAvailability = {},
): boolean => availability[id] !== false && isMobileActionAvailable(id, state);

/**
 * 读取指定动作的排序优先级
 * @param id - 动作标识
 * @returns 固定的优先级数值
 */
export const getMobileActionPriority = (id: MobileActionId): number => MOBILE_ACTION_PRIORITY[id];

/**
 * 列出最终可见的动作标识，供渲染和平台可用性接入复用
 * @param state - 当前播放状态
 * @param availability - 平台可用性覆盖
 * @returns 按优先级从高到低排列的可见动作标识
 */
export const getVisibleMobileActions = (
  state: MobileActionState,
  availability: MobileActionAvailability = {},
): MobileActionId[] =>
  MOBILE_ACTION_ORDER.filter((id) => isMobileActionVisible(id, state, availability));
