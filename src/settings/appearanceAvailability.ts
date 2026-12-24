import { useMediaQuery } from "@vueuse/core";
import type { DesktopLyricOrientation } from "@shared/types/settings";
import { platform } from "@/platform/capabilities";
import type { LayoutMode, PlayerLayout } from "@/types/settings";
import type { SettingOption } from "@/types/settings-schema";

/** 进入紧凑布局的视口宽度 */
export const COMPACT_LAYOUT_QUERY = "(max-width: 1023.98px)";

/** 窄窗口强制折叠侧栏的视口宽度 */
export const NARROW_SIDEBAR_QUERY = "(max-width: 1199.98px)";

/** Android 桌面歌词浮窗仅区分常规与粗体字重 */
export const ANDROID_LYRIC_FONT_WEIGHTS = [400, 700] as const;

/** 判定外观选项是否有效所需的环境 */
export interface AppearanceAvailabilityEnvironment {
  isAndroid: boolean;
  isCompact: boolean;
  isNarrow: boolean;
  isFloatingLayout: boolean;
  isClassicLayout: boolean;
}

/** 外观设置各项在当前环境是否有真实消费方 */
export interface AppearanceAvailability {
  layoutMode: boolean;
  songListStyle: boolean;
  sidebarCollapsed: boolean;
  showQualitySwitch: boolean;
  showLyricInBar: boolean;
  showProgressTooltip: boolean;
  playerLayout: boolean;
  autoCenterCover: boolean;
  showPlaybackSource: boolean;
  autoImmersive: boolean;
  keepScreenAwake: boolean;
}

/**
 * 按视口、布局与平台裁剪外观设置
 * @param environment - 当前视口、布局与平台状态
 * @returns 各设置项是否应显示
 */
export const resolveAppearanceAvailability = (
  environment: AppearanceAvailabilityEnvironment,
): AppearanceAvailability => {
  const usesDesktopPlayerBar = !environment.isCompact && !environment.isFloatingLayout;

  return {
    layoutMode: !environment.isCompact,
    songListStyle: !environment.isCompact,
    sidebarCollapsed: !environment.isNarrow,
    showQualitySwitch: usesDesktopPlayerBar,
    showLyricInBar: usesDesktopPlayerBar,
    showProgressTooltip: usesDesktopPlayerBar,
    playerLayout: !environment.isCompact,
    autoCenterCover: environment.isCompact || environment.isClassicLayout,
    showPlaybackSource: !environment.isCompact,
    autoImmersive: !environment.isCompact,
    keepScreenAwake: !environment.isAndroid,
  };
};

const isCompactViewport = useMediaQuery(COMPACT_LAYOUT_QUERY);
const isNarrowViewport = useMediaQuery(NARROW_SIDEBAR_QUERY);

/**
 * 读取当前响应外观设置可见性
 * @param layoutMode - 当前外观侧栏布局
 * @param playerLayout - 当前全屏播放器布局
 * @returns 各设置项是否应显示
 */
export const getAppearanceAvailability = (
  layoutMode: LayoutMode,
  playerLayout: PlayerLayout,
): AppearanceAvailability =>
  resolveAppearanceAvailability({
    isAndroid: platform === "android",
    isCompact: isCompactViewport.value,
    isNarrow: isNarrowViewport.value,
    isFloatingLayout: layoutMode === "floating",
    isClassicLayout: playerLayout === "classic",
  });

/** Android 外部歌词配置按实际能力裁剪所需的环境 */
export interface ExternalLyricAvailabilityEnvironment {
  isAndroid: boolean;
  orientation: DesktopLyricOrientation;
}

/** 外部歌词设置各项在当前环境是否有真实消费方 */
export interface ExternalLyricAvailability {
  fontWeightSlider: boolean;
  wordByWord: boolean;
  doubleLine: boolean;
  alignJustify: boolean;
  animation: boolean;
}

/**
 * 按原生歌词浮窗能力裁剪外部歌词设置
 * @param environment - 平台与歌词排列方向
 * @returns 各设置项是否应显示
 */
export const resolveExternalLyricAvailability = (
  environment: ExternalLyricAvailabilityEnvironment,
): ExternalLyricAvailability => ({
  fontWeightSlider: !environment.isAndroid,
  wordByWord: !environment.isAndroid,
  // Android 仅竖排原生绘制会读取下一行开关
  doubleLine: !environment.isAndroid || environment.orientation === "vertical",
  alignJustify: !environment.isAndroid,
  animation: true,
});

/**
 * 生成桌面歌词对齐选项
 * @param isAndroid - 是否运行在 Android 外部歌词浮窗
 * @returns 原生支持的对齐方式
 */
export const resolveExternalLyricAlignOptions = (isAndroid: boolean): SettingOption[] => [
  { value: "left", labelKey: "settings.desktopLyricAlign.left" },
  { value: "center", labelKey: "settings.desktopLyricAlign.center" },
  { value: "right", labelKey: "settings.desktopLyricAlign.right" },
  ...(isAndroid ? [] : [{ value: "justify", labelKey: "settings.desktopLyricAlign.justify" }]),
];

/**
 * 把 Android 原生两档字重归一为真实可设置的档位
 * @param weight - 存储的任意数字字重
 * @returns 400 或 700
 */
export const normalizeAndroidLyricFontWeight = (weight: number): 400 | 700 =>
  weight >= 600 ? 700 : 400;

/** 字体配置分组 */
export type FontConfigGroup = "general" | "appLyric" | "externalLyric";

/** 字体配置各项在当前环境是否有真实消费方 */
export interface FontConfigSupport {
  externalLyricFont: boolean;
  systemFontList: boolean;
  groups: readonly FontConfigGroup[];
}

/**
 * 按平台裁剪字体配置
 * @param isAndroid - 是否运行在 Android WebView
 * @returns 可用字体配置分组与系统字体列表能力
 */
export const resolveFontConfigSupport = (isAndroid: boolean): FontConfigSupport => ({
  externalLyricFont: !isAndroid,
  systemFontList: !isAndroid,
  groups: isAndroid ? ["general", "appLyric"] : ["general", "appLyric", "externalLyric"],
});
