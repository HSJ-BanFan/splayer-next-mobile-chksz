import { registerNativePlugin, subscribeNativeEvent } from "../native";

/** 原生浮窗歌词行，时间单位毫秒 */
export interface NativeOverlayLine {
  /** 起始时间 */
  start: number;
  /** 结束时间，未知为 0 */
  end: number;
  /** 歌词原文 */
  text: string;
  /** 翻译文本，无翻译为空串 */
  translation: string;
}

/** 原生浮窗样式，字段与 `settings.system.desktopLyric` 对应 */
export interface NativeOverlayStyle {
  /** 字号，单位 sp */
  fontSize: number;
  /** 字重，600 及以上加粗 */
  fontWeight: number;
  /** 已播放颜色 */
  playedColor: string;
  /** 未播放颜色 */
  unplayedColor: string;
  /** 描边颜色 */
  strokeColor: string;
  /** 是否绘制背景遮罩 */
  backgroundMask: boolean;
  /** 遮罩颜色 */
  backgroundMaskColor: string;
  /** 是否显示下一行 */
  doubleLine: boolean;
  /** 是否显示翻译 */
  showTranslation: boolean;
  /** 对齐方式 left / center / right */
  align: string;
  /** 整体不透明度 0-1 */
  opacity: number;
  /** 是否逐字高亮 */
  wordByWord: boolean;
  /** 换句是否做滚动过渡，关闭后直接跳变 */
  animation: boolean;
  /** 是否锁定，锁定时整窗不可触摸、位置固定、控制条收起，只能在 App 内的开关解锁 */
  locked: boolean;
  /** 控制条锁定按钮文案 */
  labelLock: string;
  /** 控制条关闭按钮文案 */
  labelClose: string;
  /** 是否竖排显示 */
  vertical: boolean;
  /** 控制条排列方向按钮文案 */
  labelOrientation: string;
  /** 锁定后胶囊提示文案，提示用户回到 App 内解锁 */
  labelLocked: string;
  /** 横排最大宽度，单位 dp，0 表示不限制 */
  maxWidth: number;
  /** 竖排最大高度，单位 dp，0 表示不限制 */
  maxHeight: number;
}

/** 浮窗显示结果 */
export interface OverlayShowResult {
  /** 是否已显示 */
  ok: boolean;
  /** 失败原因，overlay-permission 表示缺少悬浮窗权限 */
  error?: "overlay-permission" | "window-rejected";
}

/** 浮窗逐字推进的帧统计 */
export interface NativeOverlayPerfStats {
  /** 浮窗是否已创建 */
  available: boolean;
  /** 累计帧数 */
  frames: number;
  /** 帧间隔超过 25ms 的帧数 */
  jankFrames: number;
  /** 富文本真正刷新（触发重排或重绘）的次数 */
  textUpdates: number;
  /** 歌词行切换次数 */
  lineUpdates: number;
}

/** 原生浮窗插件接口 */
export interface SplayerLyricOverlayPlugin {
  /** 查询悬浮窗权限 */
  hasPermission: () => Promise<{ granted: boolean }>;
  /** 跳转系统悬浮窗权限设置页，返回当前状态 */
  requestPermission: () => Promise<{ granted: boolean }>;
  /** 显示浮窗 */
  show: () => Promise<OverlayShowResult>;
  /** 移除浮窗 */
  hide: () => Promise<void>;
  /** 查询浮窗是否显示中 */
  isShowing: () => Promise<{ showing: boolean }>;
  /** 下发整首歌词 */
  setLines: (options: {
    itemKey: string;
    lines: NativeOverlayLine[];
    title: string;
    artist: string;
  }) => Promise<void>;
  /** 预取后续曲目的歌词，不立即替换当前浮窗 */
  prefetchLines: (options: {
    itemKey: string;
    lines: NativeOverlayLine[];
    title: string;
    artist: string;
  }) => Promise<void>;
  /** 清空原生缓存的歌词时间轴 */
  clearLyricCache: () => Promise<void>;
  /** 下发样式快照 */
  setStyle: (options: NativeOverlayStyle) => Promise<void>;
  /** 锚定播放进度 */
  setPlayback: (options: { position: number; playing: boolean; speed: number }) => Promise<void>;
  /** 读取逐字推进的帧统计 */
  getPerfStats: (options: { reset?: boolean }) => Promise<NativeOverlayPerfStats>;
}

/** 原生浮窗插件代理 */
export const lyricOverlayPlugin =
  registerNativePlugin<SplayerLyricOverlayPlugin>("SplayerLyricOverlay");

/**
 * 订阅原生浮窗事件
 * @param eventName - 事件名，取值 permissionChanged / lockChanged / orientationChanged / closed
 * @param handler - 事件处理
 * @returns 退订函数
 */
export const onLyricOverlayEvent = <T>(
  eventName: string,
  handler: (payload: T) => void,
): (() => void) =>
  subscribeNativeEvent<T>(
    lyricOverlayPlugin as unknown as { addListener: never },
    eventName,
    handler,
  );
