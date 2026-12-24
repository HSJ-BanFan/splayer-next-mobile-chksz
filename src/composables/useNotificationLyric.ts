import { onScopeDispose, watch } from "vue";
import type { Track } from "@shared/types/player";
import { detectPlatform } from "@/platform/detect";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import {
  buildNotificationLyricMarks,
  getLyricPreferenceKey,
  loadNotificationTimelineForTrack,
  shouldKeepPrefetchedTimeline,
  type NotificationLyricMark,
} from "@/services/lyric/notificationTimeline";

/** 下发给原生的通知栏歌词时间轴载荷 */
interface TimelinePayload {
  itemKey: string;
  lines: NotificationLyricMark[];
  offsetMs: number;
  asTitle: boolean;
  showTranslation: boolean;
}

/** 预置窗口里的一项曲目及其歌词归属键 */
interface ArmedLyricItem {
  lyricKey: string;
  trackId: string;
  track: Track;
}

/** 原生播放适配器提供的歌词归属桥接，Wave 2 合入前可能缺省 */
interface PlaybackLyricBridge {
  getNotificationItemKey?: () => string;
  getNotificationItemTrackId?: () => string;
  onNotificationItemKeyChanged?: (listener: () => void) => () => void;
}

/** 原生预置窗口提供的歌词窗口桥接，Wave 2 合入前可能缺省 */
interface NativeNextItemLyricBridge {
  getArmedLyricWindow?: () => ArmedLyricItem[];
  subscribeArmedLyricWindow?: (listener: (items: readonly ArmedLyricItem[]) => void) => () => void;
}

/** 原生播放器的时间轴下发接口，Wave 2B 合入前可能缺省 */
interface PlayerNotificationBridge {
  setNotificationLyricTimeline?: (payload: TimelinePayload) => Promise<unknown>;
}

/**
 * 把整首歌词的时间轴下发给 Android 原生
 *
 * 渲染层只在歌词文本、偏移、开关或曲目身份变化时整份重发；播放推进交给原生，
 * 页面冻结时通知栏仍按同一时间轴更新。预置窗口内的后续曲目在页面活跃时提前下发时间轴，
 * 原生切到对应 media item 即可继续显示歌词
 */
export const useNotificationLyric = (): void => {
  if (detectPlatform() !== "android") return;

  const media = useMediaStore();
  const status = useStatusStore();
  const settings = useSettingsStore();
  const systemSettings = settings.system.system as typeof settings.system.system & {
    notificationLyricShowTranslation?: boolean;
  };
  const playbackBridge: PlaybackLyricBridge = {};
  const nextItemBridge: NativeNextItemLyricBridge = {};

  /** 串行下发，避免旧载荷后发先至 */
  let pushChain: Promise<void> = Promise.resolve();
  let lastCurrentSignature = "";
  let lastLyricArray: unknown = null;
  let lyricVersion = 0;
  let windowGeneration = 0;
  let currentWindow: readonly ArmedLyricItem[] = [];
  const marksCache = new Map<string, NotificationLyricMark[]>();
  const sentPrefetch = new Map<string, string>();
  /** 原生是否已接管过歌词；未接管时不为默认关闭的空状态唤醒前台服务 */
  let nativeTimelineOwner = false;
  let ready = false;
  let disposed = false;

  /** 取得当前播放项的歌词归属键 */
  const getItemKey = (): string =>
    playbackBridge.getNotificationItemKey?.() ?? media.track?.id ?? "";

  /** 取得原生会话当前曲目 id */
  const getItemTrackId = (): string => playbackBridge.getNotificationItemTrackId?.() ?? "";

  /** 取得会影响预取歌词内容的设置快照 */
  const preferenceKey = (): string => getLyricPreferenceKey(settings);

  /**
   * 取得当前解析结果的版本号，歌词数组被替换时递增
   * @returns 歌词版本号
   */
  const lyricArrayVersion = (): number => {
    if (lastLyricArray !== media.parsedLyric) {
      lastLyricArray = media.parsedLyric;
      lyricVersion += 1;
    }
    return lyricVersion;
  };

  /**
   * 顺序下发一份时间轴载荷
   * @param payload - 时间轴载荷
   * @returns 下发完成的 Promise
   */
  const sendTimeline = (payload: TimelinePayload): Promise<void> => {
    const push = (window.api?.player as unknown as PlayerNotificationBridge | undefined)
      ?.setNotificationLyricTimeline;
    if (!push) return pushChain;
    pushChain = pushChain
      .then(async () => {
        await push(payload);
      })
      .catch((error) => {
        console.warn("[android:notifLyric] 下发歌词时间轴失败", error);
      });
    return pushChain;
  };

  /**
   * 按当前状态构造需要下发的载荷
   *
   * 关闭歌词时下发 asTitle=false 让原生清空全部歌词；暂停时仍保留时间轴，
   * 原生按最后的播放位置显示，恢复后继续推进；空闲或停止时清当前项的时间轴
   * @returns 时间轴载荷
   */
  const buildCurrentPayload = (): TimelinePayload => {
    const offsetMs = status.lyricOffsetMs;
    const enabled = systemSettings.notificationLyricAsTitle === true;
    const showTranslation = enabled && systemSettings.notificationLyricShowTranslation === true;
    const itemKey = getItemKey();
    if (!enabled) {
      return { itemKey, lines: [], offsetMs, asTitle: false, showTranslation: false };
    }
    const track = media.track;
    const lines = media.parsedLyric;
    const active = status.state !== "idle" && status.state !== "stopped";
    if (track && active && lines.length > 0) {
      return {
        itemKey,
        lines: buildNotificationLyricMarks(lines),
        offsetMs,
        asTitle: true,
        showTranslation,
      };
    }
    return { itemKey, lines: [], offsetMs, asTitle: true, showTranslation };
  };

  /**
   * 把当前曲目的歌词时间轴同步给原生
   * @param force - 为 true 时忽略签名强制重发，用于回到前台后的主动重同步
   */
  const syncCurrent = (force = false): void => {
    // 原生已切到新曲而渲染层曲目还没对齐时先不下发，避免把旧曲时间轴写到新曲名下
    const nativeTrackId = getItemTrackId();
    const enabled = systemSettings.notificationLyricAsTitle === true;
    if (enabled && nativeTrackId && media.track?.id && nativeTrackId !== media.track.id) return;
    if (shouldKeepPrefetchedTimeline(enabled, media.lyricLoading, media.parsedLyric.length)) return;
    if (!getItemKey() && !nativeTimelineOwner) return;
    const version = lyricArrayVersion();
    const payload = buildCurrentPayload();
    if (!payload.asTitle && !nativeTimelineOwner) return;
    const lastMark = payload.lines[payload.lines.length - 1];
    const signature = [
      payload.itemKey,
      payload.asTitle ? 1 : 0,
      payload.showTranslation ? 1 : 0,
      version,
      payload.offsetMs,
      payload.lines.length,
      payload.lines[0]?.startTime ?? "",
      lastMark?.startTime ?? "",
    ].join("|");
    if (!force && signature === lastCurrentSignature) return;
    lastCurrentSignature = signature;
    nativeTimelineOwner = payload.asTitle;
    void sendTimeline(payload);
  };

  /**
   * 为预置窗口内的曲目预取并下发时间轴
   *
   * 归属键随窗口项一起交给原生，切歌后按 mediaId 对应到该项的时间轴；
   * 窗口替换或开关关闭后旧任务立即失效，不写入新窗口
   * @param generation - 本次窗口快照的代次
   */
  const prefetchWindow = async (generation: number): Promise<void> => {
    const items = currentWindow;
    for (const item of items) {
      if (generation !== windowGeneration) return;
      if (systemSettings.notificationLyricAsTitle !== true) return;
      if (!item.lyricKey) continue;
      let marks = marksCache.get(item.lyricKey) ?? null;
      if (!marks) {
        try {
          marks = await loadNotificationTimelineForTrack(
            item.track,
            () =>
              generation === windowGeneration && systemSettings.notificationLyricAsTitle === true,
          );
        } catch (error) {
          console.warn("[android:notifLyric] 预取歌词时间轴失败", error);
          marks = null;
        }
        if (generation !== windowGeneration) return;
        if (marks && marks.length > 0) marksCache.set(item.lyricKey, marks);
      }
      if (!marks || marks.length === 0) continue;
      const offsetMs = status.lyricOffsetMs;
      const showTranslation = systemSettings.notificationLyricShowTranslation === true;
      const sentSignature = `${offsetMs}|${showTranslation ? 1 : 0}|${marks.length}|${
        marks[0]?.startTime ?? 0
      }|${marks[marks.length - 1]?.startTime ?? 0}`;
      if (sentPrefetch.get(item.lyricKey) === sentSignature) continue;
      sentPrefetch.set(item.lyricKey, sentSignature);
      nativeTimelineOwner = true;
      await sendTimeline({
        itemKey: item.lyricKey,
        lines: marks,
        offsetMs,
        asTitle: true,
        showTranslation,
      });
      if (generation !== windowGeneration) return;
    }
  };

  /**
   * 接收原生预置窗口的新快照并重新预取
   * @param items - 窗口内曲目与它们的歌词归属键
   */
  const applyWindow = (items: readonly ArmedLyricItem[]): void => {
    windowGeneration += 1;
    currentWindow = items.slice();
    const keep = new Set(items.map((item) => item.lyricKey));
    for (const key of marksCache.keys()) if (!keep.has(key)) marksCache.delete(key);
    for (const key of sentPrefetch.keys()) if (!keep.has(key)) sentPrefetch.delete(key);
    if (systemSettings.notificationLyricAsTitle !== true) return;
    void prefetchWindow(windowGeneration);
  };

  /**
   * 开关、偏移或歌词偏好变化后重新下发预取时间轴
   * @param discardCache - 歌词偏好已变化时为 true，旧解析结果不能继续复用
   */
  const refreshPrefetch = (discardCache = false): void => {
    if (!ready) return;
    windowGeneration += 1;
    sentPrefetch.clear();
    if (discardCache) marksCache.clear();
    if (systemSettings.notificationLyricAsTitle !== true) {
      marksCache.clear();
      return;
    }
    const generation = windowGeneration;
    void prefetchWindow(generation);
  };

  const stopWatch = watch(
    [
      () => media.track?.id,
      () => media.parsedLyric,
      () => media.lyricLoading,
      () => status.state,
      () => status.lyricOffsetMs,
      () => systemSettings.notificationLyricAsTitle,
      () => systemSettings.notificationLyricShowTranslation,
    ],
    () => {
      if (ready) syncCurrent();
    },
    { immediate: true },
  );

  /** 开关或偏移变化时预取的载荷也需重发；延迟到下一拍保证当前曲同步先入队 */
  const stopPrefetchWatch = watch(
    [
      () => status.lyricOffsetMs,
      () => systemSettings.notificationLyricAsTitle,
      () => systemSettings.notificationLyricShowTranslation,
      () => media.track?.id,
    ],
    () => {
      refreshPrefetch();
    },
  );

  /** 歌词来源、格式与解析选项变化后，窗口内已预取的旧时间轴立即失效 */
  const stopPreferenceWatch = watch(preferenceKey, () => {
    refreshPrefetch(true);
  });

  let stopItemKey = (): void => {};
  let stopWindow = (): void => {};

  /**
   * 加载原生歌词归属与预置窗口桥接，缺失时保持可选调用
   */
  const bindBridges = async (): Promise<void> => {
    try {
      const [playback, nextItem] = await Promise.all([
        import("@/platform/android/adapters/playback"),
        import("@/platform/android/adapters/nativeNextItem"),
      ]);
      if (disposed) return;
      Object.assign(playbackBridge, playback as PlaybackLyricBridge);
      Object.assign(nextItemBridge, nextItem as NativeNextItemLyricBridge);
    } catch (error) {
      console.warn("[android:notifLyric] 加载原生歌词桥接失败", error);
    }
    if (disposed) return;
    const subscribeItemKey = playbackBridge.onNotificationItemKeyChanged;
    if (subscribeItemKey) {
      stopItemKey = subscribeItemKey(() => {
        syncCurrent(true);
      });
    }
    const subscribeWindow = nextItemBridge.subscribeArmedLyricWindow;
    if (subscribeWindow) {
      stopWindow = subscribeWindow((items) => {
        applyWindow(items);
      });
    }
    ready = true;
    syncCurrent(true);
    applyWindow(nextItemBridge.getArmedLyricWindow?.() ?? []);
  };

  const onVisibilityChange = (): void => {
    if (disposed || !ready || document.hidden) return;
    syncCurrent(true);
    refreshPrefetch();
  };
  const onPageShow = (): void => {
    if (disposed || !ready) return;
    syncCurrent(true);
    refreshPrefetch();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
  }

  void bindBridges();

  onScopeDispose(() => {
    disposed = true;
    stopWatch();
    stopPrefetchWatch();
    stopPreferenceWatch();
    stopItemKey();
    stopWindow();
    windowGeneration += 1;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
    }
  });
};
