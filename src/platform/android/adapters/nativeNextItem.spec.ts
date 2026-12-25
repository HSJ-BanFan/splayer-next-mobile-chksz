import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { Track } from "@shared/types/player";
import type { ResolvedTrackSource } from "@/services/audioSource";
import { trackIdentity } from "@/utils/track/identity";
import type { NativeNextWindowOptions } from "../plugins/player";

const resolveTrackSource =
  vi.fn<(track: Track, options?: unknown) => Promise<ResolvedTrackSource | null>>();
const setNextItems = vi.fn<
  (
    options: NativeNextWindowOptions,
  ) => Promise<{ entries: { mediaId: string; lyricKey: string }[] }>
>(async (options) => ({
  entries: options.items.map((item) => ({
    mediaId: item.mediaId,
    lyricKey: item.lyricKey ?? "",
  })),
}));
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
  onPlayerEvent: vi.fn(),
}));

vi.mock("./streaming", () => ({
  resolveStreamingPlaybackSource: vi.fn(),
}));

const makeOnlineTrack = (index: number): Track => ({
  id: `track-${index}`,
  title: `Track ${index}`,
  source: "netease",
  artists: [{ name: "Artist" }],
  duration: 200_000,
});

const makeLocalTrack = (id: string): Track => ({
  id,
  title: id,
  source: "local",
  path: `/music/${id}.mp3`,
  artists: [{ name: "Artist" }],
  duration: 180_000,
});

const armedTrackIdsOf = (callIndex: number): string[] =>
  (setNextItems.mock.calls[callIndex]?.[0]?.items ?? []).map((item) => item.trackId ?? "");

describe("Android 原生预置窗口（nativeNextItem）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    setActivePinia(createPinia());
    resolveTrackSource.mockImplementation(async (track: Track) => ({
      source:
        track.source === "local"
          ? `file:///music/${track.id}.mp3`
          : `https://cdn.test/${track.id}.mp3`,
      fromCache: false,
      provider: track.source === "local" ? "local" : "official",
    }));
  });

  it("在线曲目预置窗口扩大到 6 首，并在剩余不足 3 首时滚动补窗", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 12 }, (_, index) => makeOnlineTrack(index));
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.repeatMode = "list";
    status.playIndex = 0;

    // 首次预置应装入 track-1 .. track-6 共 6 首
    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledTimes(1);
    expect(armedTrackIdsOf(0)).toEqual([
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
    expect(armedTrackIdsOf(1)).toEqual([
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
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 4 }, (_, index) => makeOnlineTrack(index));
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = false;
    status.repeatMode = "list";
    status.playIndex = 0;

    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledTimes(1);
    expect(armedTrackIdsOf(0)).toEqual(["track-1", "track-2", "track-3", "track-0"]);
    expect(setNextItems.mock.calls[0]?.[0]?.loop).toBe(true);

    // 切换到 track-1，由于整轮已预置且 loop=true，不重复重设窗口
    status.playIndex = 1;
    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledTimes(1);
  });

  it("[A,A,B] 整表循环时，尾窗口给两个 A 分配不同位置身份并保留两次出现", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem, getArmedLyricWindow } = await import("./nativeNextItem");

    const a1 = makeLocalTrack("a");
    const a2 = makeLocalTrack("a");
    const b = makeLocalTrack("b");
    const tracks = [a1, a2, b];
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.repeatMode = "list";
    status.shuffleMode = "off";
    status.fmMode = false;
    status.trackLoading = false;
    status.playIndex = 0;

    await armNativeNextItem();

    expect(setNextItems).toHaveBeenCalledOnce();
    const options = setNextItems.mock.calls[0][0];
    expect(options.loop).toBe(true);
    expect(options.items.map((item) => item.queueIndex)).toEqual([1, 2, 0]);
    expect(options.items.map((item) => item.trackId)).toEqual(["a", "b", "a"]);
    expect(new Set(options.items.map((item) => item.mediaId)).size).toBe(3);
    expect(options.items[2].mediaId).toBe("root-token");
    expect(getArmedLyricWindow().map((item) => item.track.id)).toEqual(["a", "b", "a"]);

    // 重复调用同一窗口不应反复重建原生队列
    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledOnce();
  });

  it("旧窗口的 setNextItems 迟到失败，不清空新窗口的预置记录", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const a = makeLocalTrack("a");
    const b = makeLocalTrack("b");
    const c = makeLocalTrack("c");
    const d = makeLocalTrack("d");
    setQueue([a, b, c]);
    beginPlaybackOccurrence(
      "root-token",
      0,
      [a, b, c].map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.repeatMode = "list";
    status.shuffleMode = "off";
    status.fmMode = false;
    status.trackLoading = false;
    status.playIndex = 0;

    let rejectOlder: ((error: Error) => void) | undefined;
    const olderCall = new Promise<never>((_, reject) => {
      rejectOlder = reject;
    });
    let calls = 0;
    setNextItems.mockImplementation((options) => {
      calls += 1;
      if (calls === 1) return olderCall;
      return Promise.resolve({
        entries: options.items.map((item) => ({
          mediaId: item.mediaId,
          lyricKey: item.lyricKey ?? "",
        })),
      });
    });

    const older = armNativeNextItem();
    await vi.waitFor(() => expect(setNextItems).toHaveBeenCalledTimes(1));
    setQueue([a, b, c, d]);
    const newer = armNativeNextItem();
    await newer;
    expect(setNextItems).toHaveBeenCalledTimes(2);

    rejectOlder?.(new Error("旧窗口失败"));
    await expect(older).resolves.toBeUndefined();
    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledTimes(2);
    expect(clearNextItem).not.toHaveBeenCalled();
  });

  it("歌曲缓存返回的 _capacitor_file_ 地址按本地曲目预置满 10 首并还原为 file:// URI", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 12 }, (_, index) => makeOnlineTrack(index));
    resolveTrackSource.mockImplementation(async (track: Track) => ({
      source: `https://localhost/_capacitor_file_/data/user/0/com.splayer.next/cache/songs/${track.id}.mp3`,
      fromCache: true,
      provider: "cache",
      cacheKey: `o:netease:${track.id}:hq`,
    }));

    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.repeatMode = "list";
    status.playIndex = 0;

    await armNativeNextItem();

    expect(setNextItems).toHaveBeenCalledTimes(1);
    const armed = setNextItems.mock.calls[0]?.[0]?.items ?? [];
    expect(armed).toHaveLength(10);
    expect(armed.map((item) => item.trackId)).toEqual([
      "track-1",
      "track-2",
      "track-3",
      "track-4",
      "track-5",
      "track-6",
      "track-7",
      "track-8",
      "track-9",
      "track-10",
    ]);
    expect(armed[0]?.url).toBe("file:///data/user/0/com.splayer.next/cache/songs/track-1.mp3");
    expect(armed.every((item) => item.url.startsWith("file:///"))).toBe(true);
  });

  it("已下载曲目（旧私有 _capacitor_file_ 与 SAF content://）均不计入在线窗口上限", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 12 }, (_, index) => makeOnlineTrack(index));
    resolveTrackSource.mockImplementation(async (track: Track) => {
      const idx = Number(track.id.replace("track-", ""));
      const isSaf = idx % 2 === 0;
      return {
        source: isSaf
          ? `content://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2F${track.id}.mp3`
          : `https://localhost/_capacitor_file_/data/user/0/com.splayer.next/files/Music/${track.id} #1.mp3`,
        fromCache: false,
        provider: "download",
      };
    });

    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.repeatMode = "list";
    status.playIndex = 0;

    await armNativeNextItem();

    const armed = setNextItems.mock.calls[0]?.[0]?.items ?? [];
    expect(armed).toHaveLength(10);
    expect(armed[0]?.url).toBe(
      "file:///data/user/0/com.splayer.next/files/Music/track-1%20%231.mp3",
    );
    expect(armed[1]?.url).toBe(
      "content://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2Ftrack-2.mp3",
    );
  });

  it("混排队列中缓存曲目不挤占 6 首在线窗口配额，伪造公网 _capacitor_file_ 仍按在线源限流", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 12 }, (_, index) => makeOnlineTrack(index));
    resolveTrackSource.mockImplementation(async (track: Track) => {
      const idx = Number(track.id.replace("track-", ""));
      if (idx <= 4) {
        return {
          source: `https://localhost/_capacitor_file_/cache/songs/${track.id}.mp3`,
          fromCache: true,
          provider: "cache",
        };
      }
      return {
        source: `https://cdn.test/_capacitor_file_/${track.id}.mp3`,
        fromCache: false,
        provider: "official",
      };
    });

    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.repeatMode = "list";
    status.playIndex = 0;

    await armNativeNextItem();

    const armed = setNextItems.mock.calls[0]?.[0]?.items ?? [];
    // 4 首缓存 + 6 首在线 = 10 首（第 11 首为第 7 首在线曲，命中上限被截断）
    expect(armed).toHaveLength(10);
    expect(armed[0]?.url).toBe("file:///cache/songs/track-1.mp3");
    expect(armed[4]?.url).toBe("https://cdn.test/_capacitor_file_/track-5.mp3");
  });
});
