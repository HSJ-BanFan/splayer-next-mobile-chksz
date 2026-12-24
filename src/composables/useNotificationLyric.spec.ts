import { flushPromises } from "@vue/test-utils";
import { effectScope, reactive } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

/** 通知栏测试共用的响应式状态与原生桥替身 */
const mocks = vi.hoisted(() => ({
  itemKey: "",
  itemTrackId: "",
  push: vi.fn(async (_payload: unknown) => undefined),
  loadTimeline: vi.fn(async (_track: Track, _shouldContinue: () => boolean) => [] as unknown[]),
  listener: null as ((items: readonly unknown[]) => void) | null,
  armedWindow: [] as unknown[],
  settings: null as unknown as {
    locale: string;
    system: {
      system: {
        notificationLyricAsTitle: boolean;
        notificationLyricShowTranslation: boolean;
      };
      lyric: Record<string, unknown>;
      localLyric: { enableLocalLyricOverride: boolean; repoDirs: string[] };
    };
    lyric: Record<string, unknown>;
  },
  media: null as unknown as {
    track: Track | null;
    parsedLyric: unknown[];
    lyricLoading: boolean;
  },
  status: null as unknown as {
    state: string;
    lyricOffsetMs: number;
  },
}));

vi.mock("@/platform/detect", () => ({ detectPlatform: () => "android" }));

vi.mock("@/stores/settings", () => {
  const settings = reactive({
    locale: "zh-CN",
    system: {
      system: { notificationLyricAsTitle: false, notificationLyricShowTranslation: false },
      lyric: { enableOnlineTTMLLyric: true },
      localLyric: { enableLocalLyricOverride: false, repoDirs: [] },
    },
    lyric: {
      lyricSourcePreference: "auto",
      lyricSourceOrder: ["local", "online"],
      lyricFormatOrder: ["ttml", "qrc", "lrc"],
      smartPreferOnline: true,
      preferPluginLyric: false,
      detectBackgroundLyrics: true,
      autoGenerateWordByWord: false,
      cjkTransform: "none",
    },
  });
  mocks.settings = settings;
  return { useSettingsStore: () => settings };
});

vi.mock("@/stores/media", () => {
  const media = reactive({
    track: null as Track | null,
    parsedLyric: [] as unknown[],
    lyricLoading: false,
  });
  mocks.media = media;
  return { useMediaStore: () => media };
});

vi.mock("@/stores/status", () => {
  const status = reactive({ state: "idle", lyricOffsetMs: 0 });
  mocks.status = status;
  return { useStatusStore: () => status };
});

vi.mock("@/platform/android/adapters/playback", () => ({
  getNotificationItemKey: () => mocks.itemKey,
  getNotificationItemTrackId: () => mocks.itemTrackId,
  onNotificationItemKeyChanged: () => () => undefined,
}));

vi.mock("@/platform/android/adapters/nativeNextItem", () => ({
  getArmedLyricWindow: () => mocks.armedWindow.slice(),
  subscribeArmedLyricWindow: (listener: (items: readonly unknown[]) => void) => {
    mocks.listener = listener;
    return () => undefined;
  },
}));

vi.mock("@/services/lyric/notificationTimeline", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/lyric/notificationTimeline")>();
  return {
    ...original,
    loadNotificationTimelineForTrack: (track: Track, shouldContinue: () => boolean) =>
      mocks.loadTimeline(track, shouldContinue),
  };
});

import { useNotificationLyric } from "./useNotificationLyric";

/** 带逐字原文与翻译的测试歌词行 */
const bilingualLine = {
  words: [{ word: "Original", startTime: 0, endTime: 1000 }],
  translatedLyric: "译文",
  startTime: 0,
  endTime: 1000,
  isBG: false,
};

/** 构造预取窗口中的本地曲目 */
const nextTrack = (id: string): Track =>
  ({
    id,
    title: id,
    artists: [],
    source: "local",
    duration: 200_000,
  }) as Track;

describe("通知栏歌词时间轴", () => {
  beforeEach(() => {
    mocks.itemKey = "";
    mocks.itemTrackId = "";
    mocks.listener = null;
    mocks.armedWindow = [];
    mocks.settings.locale = "zh-CN";
    mocks.settings.system.system.notificationLyricAsTitle = false;
    mocks.settings.system.system.notificationLyricShowTranslation = false;
    mocks.media.track = null;
    mocks.media.parsedLyric = [];
    mocks.media.lyricLoading = false;
    mocks.status.state = "idle";
    mocks.status.lyricOffsetMs = 0;
    for (const key of Object.keys(mocks.settings.lyric)) {
      if (key === "cjkTransform") mocks.settings.lyric[key] = "none";
      if (key === "autoGenerateWordByWord") mocks.settings.lyric[key] = false;
      if (key === "detectBackgroundLyrics") mocks.settings.lyric[key] = true;
    }
    // @ts-expect-error 通知栏桥的最小替身
    window.api = { player: { setNotificationLyricTimeline: mocks.push } };
  });

  it("默认关闭且尚未播放时不唤醒原生歌词通道", async () => {
    const scope = effectScope();
    scope.run(() => useNotificationLyric());
    await flushPromises();

    expect(mocks.push).not.toHaveBeenCalled();
    scope.stop();
  });

  it("通知栏歌词关闭时不启用翻译显示，也不下发时间轴", async () => {
    mocks.settings.system.system.notificationLyricShowTranslation = true;
    mocks.itemKey = "root";
    const scope = effectScope();
    scope.run(() => useNotificationLyric());
    await flushPromises();

    expect(mocks.push).not.toHaveBeenCalled();
    scope.stop();
  });

  it("当前歌词下发两种候选文本，翻译开关变化立即按新偏好重发", async () => {
    mocks.settings.system.system.notificationLyricAsTitle = true;
    mocks.itemKey = "root";
    mocks.media.track = nextTrack("song");
    mocks.media.parsedLyric = [bilingualLine];
    mocks.status.state = "playing";
    const scope = effectScope();
    scope.run(() => useNotificationLyric());
    await flushPromises();

    expect(mocks.push).toHaveBeenCalledTimes(1);
    expect(mocks.push).toHaveBeenLastCalledWith(
      expect.objectContaining({
        itemKey: "root",
        asTitle: true,
        showTranslation: false,
        lines: [
          {
            startTime: 0,
            endTime: 1000,
            text: "Original",
            translatedText: "译文",
            isBackground: false,
          },
        ],
      }),
    );

    mocks.settings.system.system.notificationLyricShowTranslation = true;
    await flushPromises();
    expect(mocks.push).toHaveBeenCalledTimes(2);
    expect(mocks.push).toHaveBeenLastCalledWith(
      expect.objectContaining({ asTitle: true, showTranslation: true }),
    );

    mocks.settings.system.system.notificationLyricShowTranslation = false;
    await flushPromises();
    expect(mocks.push).toHaveBeenCalledTimes(3);
    expect(mocks.push).toHaveBeenLastCalledWith(
      expect.objectContaining({ asTitle: true, showTranslation: false }),
    );
    scope.stop();
  });

  it("翻译开关变化会重发已预取的窗口项而不重复解析歌词", async () => {
    mocks.settings.system.system.notificationLyricAsTitle = true;
    mocks.itemKey = "root";
    mocks.loadTimeline.mockReset();
    mocks.loadTimeline.mockImplementation(async () => [
      {
        startTime: 0,
        endTime: 1000,
        text: "Original",
        translatedText: "译文",
        isBackground: false,
      },
    ]);
    const scope = effectScope();
    scope.run(() => useNotificationLyric());
    await flushPromises();
    mocks.listener?.([{ lyricKey: "next-key", trackId: "next", track: nextTrack("next") }]);
    await flushPromises();

    const prefetched = () =>
      mocks.push.mock.calls.filter(([payload]) => {
        return (payload as { itemKey: string }).itemKey === "next-key";
      });
    expect(prefetched()).toHaveLength(1);
    expect((prefetched()[0][0] as { showTranslation: boolean }).showTranslation).toBe(false);
    expect(mocks.loadTimeline).toHaveBeenCalledTimes(1);

    mocks.settings.system.system.notificationLyricShowTranslation = true;
    await flushPromises();
    expect(prefetched()).toHaveLength(2);
    expect(prefetched()[1][0]).toEqual(
      expect.objectContaining({
        itemKey: "next-key",
        asTitle: true,
        showTranslation: true,
        lines: [
          {
            startTime: 0,
            endTime: 1000,
            text: "Original",
            translatedText: "译文",
            isBackground: false,
          },
        ],
      }),
    );
    expect(mocks.loadTimeline).toHaveBeenCalledTimes(1);

    mocks.settings.system.system.notificationLyricShowTranslation = false;
    await flushPromises();
    expect(prefetched()).toHaveLength(3);
    expect((prefetched()[2][0] as { showTranslation: boolean }).showTranslation).toBe(false);
    expect(mocks.loadTimeline).toHaveBeenCalledTimes(1);
    scope.stop();
  });

  it("歌词解析设置变化后重新解析已预取的窗口项", async () => {
    mocks.settings.system.system.notificationLyricAsTitle = true;
    mocks.itemKey = "root";
    mocks.loadTimeline.mockImplementation(async () => [
      {
        startTime: 0,
        endTime: 1000,
        text: mocks.settings.lyric.cjkTransform === "none" ? "旧词" : "新词",
        isBackground: false,
      },
    ]);
    const scope = effectScope();
    scope.run(() => useNotificationLyric());
    await flushPromises();
    mocks.listener?.([{ lyricKey: "next-key", trackId: "next", track: nextTrack("next") }]);
    await flushPromises();

    const prefetched = () =>
      mocks.push.mock.calls.filter(([payload]) => {
        return (payload as { itemKey: string }).itemKey === "next-key";
      });
    expect(prefetched()).toHaveLength(1);
    expect((prefetched()[0][0] as { lines: Array<{ text: string }> }).lines[0].text).toBe("旧词");

    mocks.settings.lyric.cjkTransform = "s2t";
    await flushPromises();

    expect(prefetched()).toHaveLength(2);
    expect((prefetched()[1][0] as { lines: Array<{ text: string }> }).lines[0].text).toBe("新词");
    expect(mocks.loadTimeline).toHaveBeenCalledTimes(2);
    scope.stop();
  });

  it("关闭开关后清空一次原生歌词，后续空闲同步不再唤醒服务", async () => {
    mocks.settings.system.system.notificationLyricAsTitle = true;
    mocks.settings.system.system.notificationLyricShowTranslation = true;
    mocks.itemKey = "root";
    const scope = effectScope();
    scope.run(() => useNotificationLyric());
    await flushPromises();
    mocks.push.mockClear();

    mocks.settings.system.system.notificationLyricAsTitle = false;
    await flushPromises();
    expect(mocks.push).toHaveBeenCalledOnce();
    expect(mocks.push).toHaveBeenCalledWith(
      expect.objectContaining({
        itemKey: "root",
        lines: [],
        asTitle: false,
        showTranslation: false,
      }),
    );

    mocks.push.mockClear();
    mocks.status.lyricOffsetMs = 500;
    await flushPromises();
    expect(mocks.push).not.toHaveBeenCalled();
    mocks.settings.system.system.notificationLyricShowTranslation = false;
    await flushPromises();
    expect(mocks.push).not.toHaveBeenCalled();
    scope.stop();
  });

  it("订阅前已预置的窗口在启动时补收快照，后台切歌仍有可用时间轴", async () => {
    mocks.settings.system.system.notificationLyricAsTitle = true;
    mocks.itemKey = "root";
    mocks.armedWindow = [{ lyricKey: "next-key", trackId: "next", track: nextTrack("next") }];
    mocks.loadTimeline.mockReset();
    mocks.loadTimeline.mockImplementation(async () => [
      {
        startTime: 0,
        endTime: 1000,
        text: "Preloaded next line",
        translatedText: "",
        isBackground: false,
      },
    ]);
    const scope = effectScope();
    scope.run(() => useNotificationLyric());
    await flushPromises();

    expect(mocks.push).toHaveBeenCalledWith(
      expect.objectContaining({
        itemKey: "next-key",
        asTitle: true,
        lines: [expect.objectContaining({ text: "Preloaded next line" })],
      }),
    );
    scope.stop();
  });
});
