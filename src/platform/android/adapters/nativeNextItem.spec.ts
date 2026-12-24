import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { Track } from "@shared/types/player";
import type { NativeNextWindowOptions } from "../plugins/player";

const resolveTrackSource =
  vi.fn<(track: Track, options?: unknown) => Promise<{ source: string }>>();
const setNextItems = vi.fn<(options: NativeNextWindowOptions) => Promise<void>>(
  async () => undefined,
);
const clearNextItem = vi.fn<() => Promise<void>>(async () => undefined);
const setRepeatMode = vi.fn<(options: { mode: string }) => Promise<void>>(async () => undefined);

vi.mock("@/services/audioSource", () => ({
  resolveTrackSource: (track: Track, options?: unknown) => resolveTrackSource(track, options),
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    preset: { skipKeywordsSongs: false, skipTrackKeywords: [] },
  }),
}));

vi.mock("../plugins/player", () => ({
  playerPlugin: {
    setNextItems: (options: NativeNextWindowOptions) => setNextItems(options),
    clearNextItem: () => clearNextItem(),
    setRepeatMode: (options: { mode: string }) => setRepeatMode(options),
  },
}));

vi.mock("./streaming", () => ({
  resolveStreamingPlaybackSource: vi.fn(),
}));

const makeTrack = (index: number): Track => ({
  id: `track-${index}`,
  title: `Track ${index}`,
  source: "netease",
  artists: [{ name: "Artist" }],
  duration: 200_000,
});

const armedMediaIdsOf = (callIndex: number): string[] =>
  (setNextItems.mock.calls[callIndex]?.[0]?.items ?? []).map((item) => item.mediaId);

describe("Android 原生预置窗口（nativeNextItem）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    setActivePinia(createPinia());
    resolveTrackSource.mockImplementation(async (track: Track) => ({
      source: `https://cdn.test/${track.id}.mp3`,
    }));
  });

  it("在线曲目预置窗口扩大到 6 首，并在剩余不足 3 首时滚动补窗", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 12 }, (_, index) => makeTrack(index));
    setQueue(tracks);
    const status = useStatusStore();
    status.state = "playing";
    status.repeatMode = "list";
    status.playIndex = 0;

    // 首次预置应装入 track-1 .. track-6 共 6 首
    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledTimes(1);
    expect(armedMediaIdsOf(0)).toEqual([
      "track-1",
      "track-2",
      "track-3",
      "track-4",
      "track-5",
      "track-6",
    ]);

    // 前进到 track-1 / track-2 时，upcoming 之后剩余分别 4 首、3 首（>= 3），不重复请求
    status.playIndex = 1;
    await armNativeNextItem();
    status.playIndex = 2;
    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledTimes(1);

    // 前进到 track-3 后 upcoming=track-4，其后只剩 [track-5, track-6]（2 首 < 3），触发滚动补窗至 6 首
    status.playIndex = 3;
    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledTimes(2);
    expect(armedMediaIdsOf(1)).toEqual([
      "track-4",
      "track-5",
      "track-6",
      "track-7",
      "track-8",
      "track-9",
    ]);
  });

  it("整轮列表循环已完整覆盖时不会无意义反复重设窗口", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 4 }, (_, index) => makeTrack(index));
    setQueue(tracks);
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = false;
    status.repeatMode = "list";
    status.playIndex = 0;

    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledTimes(1);
    expect(armedMediaIdsOf(0)).toEqual(["track-1", "track-2", "track-3", "track-0"]);
    expect(setNextItems.mock.calls[0]?.[0]?.loop).toBe(true);

    // 切换到 track-1，由于整轮已预置且 loop=true，不重复重设窗口
    status.playIndex = 1;
    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledTimes(1);
  });
});
