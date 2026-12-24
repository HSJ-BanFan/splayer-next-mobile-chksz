import type { Track } from "@shared/types/player";
import type { DesktopLyricSettings } from "@shared/types/settings";
import type { LyricLine } from "lyric-kit";
import i18n from "@/i18n";
import { getCurrentTime, isPlaying } from "@/services/playback";
import {
  getLyricPreferenceKey,
  loadLyricLinesForTrack,
} from "@/services/lyric/notificationTimeline";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import { INTERLUDE_TEXT, isInterludeLine } from "@/utils/lyric/interlude";
import {
  getDesktopLyricOpen,
  isDesktopLyricOpen,
  onDesktopLyricVisibilityChange,
} from "./adapters/desktop-lyric";
import * as playbackAdapter from "./adapters/playback";
import * as nativeNextItemAdapter from "./adapters/nativeNextItem";
import {
  lyricOverlayPlugin,
  type NativeOverlayLine,
  type NativeOverlayStyle,
} from "./plugins/lyricOverlay";

/** 预置歌词窗口里的曲目条目 */
interface ArmedLyricItem {
  lyricKey: string;
  track: Track;
}

/** 播放适配器通知栏归属桥接接口，兼容按波次演进 */
interface PlaybackLyricBridge {
  getNotificationItemKey?: () => string;
  getNotificationItemTrackId?: () => string;
  onNotificationItemKeyChanged?: (listener: () => void) => () => void;
}

/** 预置窗口桥接接口，兼容按波次演进 */
interface NativeNextItemLyricBridge {
  getArmedLyricWindow?: () => readonly ArmedLyricItem[];
  subscribeArmedLyricWindow?: (listener: (items: readonly ArmedLyricItem[]) => void) => () => void;
}

const playbackLyricBridge = playbackAdapter as PlaybackLyricBridge;
const nativeNextItemLyricBridge = nativeNextItemAdapter as NativeNextItemLyricBridge;

const getNotificationItemKey = (): string => playbackLyricBridge.getNotificationItemKey?.() ?? "";
const getNotificationItemTrackId = (): string =>
  playbackLyricBridge.getNotificationItemTrackId?.() ?? "";
const onNotificationItemKeyChanged = (listener: () => void): (() => void) =>
  playbackLyricBridge.onNotificationItemKeyChanged?.(listener) ?? (() => undefined);
const getArmedLyricWindow = (): readonly ArmedLyricItem[] =>
  nativeNextItemLyricBridge.getArmedLyricWindow?.() ?? [];
const subscribeArmedLyricWindow = (
  listener: (items: readonly ArmedLyricItem[]) => void,
): (() => void) =>
  nativeNextItemLyricBridge.subscribeArmedLyricWindow?.(listener) ?? (() => undefined);

/** 播放进度重锚间隔，5Hz；行内高亮由原生按帧自行插值，重锚只负责纠偏 */
const PLAYBACK_PUSH_MS = 200;

/** 样式合并窗口；拖滑条会连发几十次变化，只把稳定后的值过桥一次 */
const STYLE_PUSH_MS = 120;

/** 同步器是否已安装，避免 HMR 重复挂定时器 */
let installed = false;

/**
 * 把渲染层歌词转成原生行
 * @param lines - 已解析歌词，含翻译
 * @param lyricOffsetMs - 歌词时间偏移，正值让歌词提前显示
 * @returns 原生浮窗使用的行数组
 */
const toNativeLines = (lines: LyricLine[], lyricOffsetMs: number): NativeOverlayLine[] =>
  lines
    .filter((line) => !line.isBG)
    .map((line) => {
      const text = line.words.map((word) => word.word).join("");

      return {
        // 原生按播放位置取行，把偏移折算进时间轴，后台自校准也无需额外传偏移
        start: line.startTime - lyricOffsetMs,
        end: line.endTime - lyricOffsetMs,
        // 间奏行没有任何文字，原生浮窗拿到空文本会显示空条，用三个点占位
        text: text || (isInterludeLine(line) ? INTERLUDE_TEXT : ""),
        translation: line.translatedLyric ?? "",
      };
    });

/**
 * 把设置快照转成原生样式
 * @param config - 桌面歌词设置
 * @returns 原生浮窗使用的样式
 */
const toNativeStyle = (config: DesktopLyricSettings): NativeOverlayStyle => ({
  fontSize: config.fontSize,
  fontWeight: config.fontWeight,
  playedColor: config.playedColor,
  unplayedColor: config.unplayedColor,
  strokeColor: config.strokeColor,
  backgroundMask: config.backgroundMask,
  backgroundMaskColor: config.backgroundMaskColor,
  doubleLine: config.doubleLine,
  showTranslation: config.showTranslation,
  align: config.align,
  opacity: config.opacity ?? 1,
  maxWidth: config.maxWidth ?? 0,
  maxHeight: config.maxHeight ?? 0,
  wordByWord: config.wordByWord,
  animation: config.animation,
  locked: config.locked,
  labelLock: i18n.global.t("settings.desktopLyricOverlay.lock"),
  labelClose: i18n.global.t("settings.desktopLyricOverlay.close"),
  vertical: config.orientation === "vertical",
  labelOrientation: i18n.global.t("settings.desktopLyricOverlay.orientation"),
  labelLocked: i18n.global.t("settings.desktopLyricOverlay.locked"),
});

/**
 * 安装桌面歌词浮窗同步器
 *
 * 渲染层只负责歌词文本、样式与播放锚点，行内进度与滚动由原生窗口自行推进，
 * 这样 WebView 退到后台被限流时浮窗仍能继续走词
 */
export const installDesktopLyricSync = async (): Promise<void> => {
  if (installed) return;
  installed = true;

  const settingsStore = useSettingsStore();
  const mediaStore = useMediaStore();
  const statusStore = useStatusStore();
  let timer: number | undefined;
  /** 样式合并定时器 */
  let styleTimer: number | undefined;
  /** 浮窗是否打开，关闭时 watcher 不再过桥 */
  let active = false;
  /** 上一次推送的歌词签名，相同标题、原文、生效时间与翻译不重复过桥 */
  let linesSignature = "";
  /** 原生预置的后续曲目，页面活跃时提前为它们缓存时间轴 */
  let armedWindow: readonly ArmedLyricItem[] = [];
  /** 预取代次，窗口、偏移或关闭变化后丢弃过期的异步结果 */
  let prefetchGeneration = 0;
  /** 已成功写入原生缓存的歌词归属键，避免重复解析与过桥 */
  const prefetchedKeys = new Set<string>();

  /** 清空原生歌词缓存，下一次推送与预取重新建立当前偏移下的时间轴 */
  const clearNativeLyricCache = (): void => {
    void lyricOverlayPlugin.clearLyricCache().catch((error) => {
      console.warn("[android:desktopLyric] 清空原生歌词缓存失败", error);
    });
  };

  /**
   * 判断渲染层歌词是否仍属于原生当前播放项
   *
   * 原生已切到下一首但渲染层尚未对齐时不能把旧歌词写到新归属键，
   * 切歌清空歌词的瞬间也不能把空数组当作新曲结果写入
   * @returns 可以安全推送当前歌词时为 true
   */
  const canPushCurrentLyrics = (): boolean => {
    const nativeTrackId = getNotificationItemTrackId();
    if (!nativeTrackId) return true;
    if (!mediaStore.track || mediaStore.track.id !== nativeTrackId) return false;
    return !(mediaStore.lyricLoading && mediaStore.parsedLyric.length === 0);
  };

  /** 推送整首歌词与歌曲信息 */
  const pushLines = (): void => {
    if (!active || !canPushCurrentLyrics()) return;
    const itemKey = getNotificationItemKey();
    const lines = toNativeLines(mediaStore.parsedLyric, statusStore.lyricOffsetMs);
    const title = mediaStore.track?.title ?? "";
    const artist = mediaStore.track?.artists.map((item) => item.name).join(" / ") ?? "";
    const signature = JSON.stringify({ itemKey, title, artist, lines });
    if (signature === linesSignature) return;
    linesSignature = signature;
    void lyricOverlayPlugin.setLines({ itemKey, lines, title, artist }).catch((error) => {
      console.warn("[android:desktopLyric] 下发浮窗歌词失败", error);
    });
  };

  /**
   * 预取原生窗口内后续曲目的歌词并写入浮窗缓存
   *
   * 原生后台切歌后按预置窗口的归属键直接取对应时间轴；只写缓存，不改当前浮窗，
   * 偏移变化或异步返回时窗口已变化则立即丢弃，旧曲歌词不能覆盖新曲
   * @param discard - 为 true 时丢弃全部已预取键，按当前设置重新解析
   */
  const prefetchArmedWindow = (discard = false): void => {
    if (discard) prefetchedKeys.clear();
    const generation = ++prefetchGeneration;
    const keep = new Set(armedWindow.map((item) => item.lyricKey));
    for (const key of prefetchedKeys) if (!keep.has(key)) prefetchedKeys.delete(key);
    if (!active) return;
    const snapshot = armedWindow.slice();
    void (async () => {
      for (const item of snapshot) {
        if (generation !== prefetchGeneration || !active) return;
        if (!item.lyricKey || prefetchedKeys.has(item.lyricKey)) continue;
        let lines: LyricLine[] | null = null;
        try {
          lines = await loadLyricLinesForTrack(
            item.track,
            () => generation === prefetchGeneration && active,
          );
        } catch (error) {
          console.warn("[android:desktopLyric] 预取浮窗歌词失败", error);
        }
        if (generation !== prefetchGeneration || !active) return;
        if (!lines || lines.length === 0) continue;
        const title = item.track.title ?? "";
        const artist = item.track.artists.map((artistItem) => artistItem.name).join(" / ");
        try {
          await lyricOverlayPlugin.prefetchLines({
            itemKey: item.lyricKey,
            lines: toNativeLines(lines, statusStore.lyricOffsetMs),
            title,
            artist,
          });
        } catch (error) {
          console.warn("[android:desktopLyric] 写入浮窗歌词缓存失败", error);
          continue;
        }
        if (generation !== prefetchGeneration || !active) return;
        prefetchedKeys.add(item.lyricKey);
      }
    })();
  };

  /** 接收原生窗口更新后替换预取集合 */
  const applyArmedWindow = (items: readonly ArmedLyricItem[]): void => {
    armedWindow = items.slice();
    prefetchArmedWindow();
  };

  /** 推送样式快照 */
  const pushStyle = (): void => {
    if (!active) return;
    void lyricOverlayPlugin.setStyle(toNativeStyle(settingsStore.system.desktopLyric));
  };

  /** 合并连续变更：滑条拖动中不过桥，松手后只下发一次，避免浮窗跟着每一档重排 */
  const scheduleStyle = (): void => {
    if (styleTimer !== undefined) window.clearTimeout(styleTimer);
    styleTimer = window.setTimeout(() => {
      styleTimer = undefined;
      pushStyle();
    }, STYLE_PUSH_MS);
  };

  /** 重锚播放进度，原生据此插值 */
  const pushPlayback = (): void => {
    if (!active) return;
    void lyricOverlayPlugin.setPlayback({
      position: getCurrentTime(),
      playing: isPlaying(),
      speed: statusStore.speed,
    });
  };

  /** 浮窗打开时开始推送 */
  const start = (): void => {
    active = true;
    linesSignature = "";
    armedWindow = getArmedLyricWindow();
    if (styleTimer !== undefined) {
      window.clearTimeout(styleTimer);
      styleTimer = undefined;
    }
    clearNativeLyricCache();
    pushLines();
    pushStyle();
    pushPlayback();
    prefetchArmedWindow(true);
    if (timer === undefined) timer = window.setInterval(pushPlayback, PLAYBACK_PUSH_MS);
  };

  /** 浮窗关闭时停止推送，避免无谓的桥调用 */
  const stop = (): void => {
    active = false;
    linesSignature = "";
    prefetchGeneration += 1;
    prefetchedKeys.clear();
    clearNativeLyricCache();
    if (styleTimer !== undefined) {
      window.clearTimeout(styleTimer);
      styleTimer = undefined;
    }
    if (timer === undefined) return;
    window.clearInterval(timer);
    timer = undefined;
  };

  watch(() => mediaStore.parsedLyric, pushLines);
  watch(() => mediaStore.track, pushLines);
  watch(
    () => statusStore.lyricOffsetMs,
    () => {
      linesSignature = "";
      if (!active) return;
      clearNativeLyricCache();
      pushLines();
      prefetchArmedWindow(true);
    },
  );
  watch(
    () => getLyricPreferenceKey(settingsStore),
    () => {
      if (!active) return;
      prefetchArmedWindow(true);
    },
  );
  watch(() => settingsStore.system.desktopLyric, scheduleStyle, { deep: true });
  watch(() => settingsStore.locale, scheduleStyle);
  onNotificationItemKeyChanged(() => {
    linesSignature = "";
    pushLines();
  });
  subscribeArmedLyricWindow(applyArmedWindow);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !getDesktopLyricOpen()) return;
    pushPlayback();
    linesSignature = "";
    pushLines();
    prefetchArmedWindow();
  });
  onDesktopLyricVisibilityChange((open) => (open ? start() : stop()));

  if (await isDesktopLyricOpen()) start();
};
