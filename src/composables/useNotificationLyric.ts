import { onScopeDispose, watch } from "vue";
import { detectPlatform } from "@/platform/detect";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import {
  getNotificationItemKey,
  getNotificationItemTrackId,
  onNotificationItemKeyChanged,
} from "@/platform/android/adapters/playback";
import {
  getArmedLyricWindow,
  subscribeArmedLyricWindow,
  type ArmedLyricItem,
} from "@/platform/android/adapters/nativeNextItem";
import {
  buildNotificationLyricMarks,
  getLyricPreferenceKey,
  loadNotificationTimelineForTrack,
  nextLyricTimelineVersion,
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
  version: number;
  preferenceVersion: number;
  source: "renderer";
  preferenceOnly?: boolean;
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

  /** 取得会影响预取歌词内容的设置快照 */
  const preferenceKey = (): string => getLyricPreferenceKey(settings);

  /** 串行下发，避免旧载荷后发先至 */
  let pushChain: Promise<void> = Promise.resolve();
  let lastCurrentSignature = "";
  let lastPreferenceOnlySignature = "";
  let lastLyricArray: unknown = null;
  let lyricVersion = 0;
  let windowGeneration = 0;
  let preferenceKeyValue = preferenceKey();
  let preferenceVersion = nextLyricTimelineVersion();
  let currentWindow: readonly ArmedLyricItem[] = [];
  const marksCache = new Map<string, NotificationLyricMark[]>();
  const sentPrefetch = new Map<string, string>();
  /** 原生是否已接管过歌词；未接管时不为默认关闭的空状态唤醒前台服务 */
  let nativeTimelineOwner = false;

  /**
   * 解析偏好变化时推进偏好版本号并使旧缓存失效
   * @returns 本次是否检测到偏好变化
   */
  const ensurePreferenceVersion = (): boolean => {
    const key = preferenceKey();
    if (key === preferenceKeyValue) return false;
    preferenceKeyValue = key;
    preferenceVersion = nextLyricTimelineVersion();
    marksCache.clear();
    lastPreferenceOnlySignature = "";
    return true;
  };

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
    const push = window.api.player.setNotificationLyricTimeline;
    if (!push) return pushChain;
    pushChain = pushChain
      .then(() => push(payload))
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
    const itemKey = getNotificationItemKey();
    if (!enabled) {
      return {
        itemKey,
        lines: [],
        offsetMs,
        asTitle: false,
        showTranslation: false,
        version: 0,
        preferenceVersion,
        source: "renderer",
      };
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
        version: 0,
        preferenceVersion,
        source: "renderer",
      };
    }
    return {
      itemKey,
      lines: [],
      offsetMs,
      asTitle: true,
      showTranslation,
      version: 0,
      preferenceVersion,
      source: "renderer",
    };
  };

  /**
   * 把当前曲目的歌词时间轴同步给原生
   * @param force - 为 true 时忽略签名强制重发，用于回到前台后的主动重同步
   */
  const syncCurrent = (force = false): void => {
    ensurePreferenceVersion();
    // 原生已切到新曲而渲染层曲目还没对齐时先不下发，避免把旧曲时间轴写到新曲名下
    const nativeTrackId = getNotificationItemTrackId();
    const enabled = systemSettings.notificationLyricAsTitle === true;
    if (enabled && nativeTrackId && media.track?.id && nativeTrackId !== media.track.id) return;
    const itemKey = getNotificationItemKey();
    if (shouldKeepPrefetchedTimeline(enabled, media.lyricLoading, media.parsedLyric.length)) {
      if (!itemKey) return;
      const offsetMs = status.lyricOffsetMs;
      const showTranslation = enabled && systemSettings.notificationLyricShowTranslation === true;
      const preferenceSignature = [
        itemKey,
        offsetMs,
        showTranslation ? 1 : 0,
        preferenceVersion,
      ].join("|");
      if (!force && preferenceSignature === lastPreferenceOnlySignature) return;
      lastPreferenceOnlySignature = preferenceSignature;
      nativeTimelineOwner = true;
      void sendTimeline({
        itemKey,
        lines: [],
        offsetMs,
        asTitle: true,
        showTranslation,
        version: nextLyricTimelineVersion(),
        preferenceVersion,
        source: "renderer",
        preferenceOnly: true,
      });
      return;
    }
    lastPreferenceOnlySignature = "";
    if (!itemKey && !nativeTimelineOwner) return;
    const version = lyricArrayVersion();
    const payload = buildCurrentPayload();
    if (!payload.asTitle && !nativeTimelineOwner) return;
    const lastMark = payload.lines[payload.lines.length - 1];
    const signature = [
      payload.itemKey,
      payload.asTitle ? 1 : 0,
      payload.showTranslation ? 1 : 0,
      version,
      preferenceVersion,
      payload.offsetMs,
      payload.lines.length,
      payload.lines[0]?.startTime ?? "",
      lastMark?.startTime ?? "",
    ].join("|");
    if (!force && signature === lastCurrentSignature) return;
    lastCurrentSignature = signature;
    payload.version = nextLyricTimelineVersion();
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
      const sentSignature = `${preferenceVersion}|${offsetMs}|${
        showTranslation ? 1 : 0
      }|${marks.length}|${marks[0]?.startTime ?? 0}|${marks[marks.length - 1]?.startTime ?? 0}`;
      if (sentPrefetch.get(item.lyricKey) === sentSignature) continue;
      sentPrefetch.set(item.lyricKey, sentSignature);
      nativeTimelineOwner = true;
      await sendTimeline({
        itemKey: item.lyricKey,
        lines: marks,
        offsetMs,
        asTitle: true,
        showTranslation,
        version: nextLyricTimelineVersion(),
        preferenceVersion,
        source: "renderer",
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
    windowGeneration += 1;
    sentPrefetch.clear();
    if (discardCache) {
      marksCache.clear();
      lastPreferenceOnlySignature = "";
    }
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
      syncCurrent();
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
    ensurePreferenceVersion();
    refreshPrefetch(true);
    syncCurrent(true);
  });

  const stopItemKey = onNotificationItemKeyChanged(() => {
    syncCurrent(true);
  });
  const stopWindow = subscribeArmedLyricWindow((items) => {
    applyWindow(items);
  });
  // 订阅时原生窗口可能已经预置完成，先补收当前快照，避免错过唯一一次通知
  applyWindow(getArmedLyricWindow());

  const onVisibilityChange = (): void => {
    if (document.hidden) return;
    ensurePreferenceVersion();
    syncCurrent(true);
    refreshPrefetch();
  };
  const onPageShow = (): void => {
    ensurePreferenceVersion();
    syncCurrent(true);
    refreshPrefetch();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
  }

  onScopeDispose(() => {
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
