import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { Track } from "@shared/types/player";
import type { ResolvedTrackSource } from "@/services/audioSource";
import { trackIdentity } from "@/utils/track/identity";
import type {
  NativeHeartModeConfigOptions,
  NativeNextWindowOptions,
  NativeQueueSnapshotOptions,
  NativeResolveConfigOptions,
} from "../plugins/player";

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
const setNativeQueueSnapshot = vi.fn<(options: NativeQueueSnapshotOptions) => Promise<void>>(
  async () => undefined,
);
const setNativeResolveConfig = vi.fn<(options: NativeResolveConfigOptions) => Promise<void>>(
  async () => undefined,
);
const setNativeHeartModeConfig = vi.fn<(options: NativeHeartModeConfigOptions) => Promise<void>>(
  async () => undefined,
);
const mockSettings = {
  preset: { skipKeywordsSongs: false, skipTrackKeywords: [] as string[] },
  player: { songLevel: "hq" as "lq" | "sq" | "hq" | "lossless" | "hi-res" },
};

vi.mock("@/services/audioSource", () => ({
  resolveTrackSource: (track: Track, options?: unknown) => resolveTrackSource(track, options),
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => mockSettings,
}));

vi.mock("../plugins/player", () => ({
  playerPlugin: {
    setNextItems: (options: NativeNextWindowOptions) => setNextItems(options),
    clearNextItem: () => clearNextItem(),
    setRepeatMode: (options: { mode: string }) => setRepeatMode(options),
    setNativeQueueSnapshot: (options: NativeQueueSnapshotOptions) =>
      setNativeQueueSnapshot(options),
    setNativeResolveConfig: (options: NativeResolveConfigOptions) =>
      setNativeResolveConfig(options),
    setNativeHeartModeConfig: (options: NativeHeartModeConfigOptions) =>
      setNativeHeartModeConfig(options),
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

const lastSnapshotOf = (): NativeQueueSnapshotOptions | undefined => {
  const calls = setNativeQueueSnapshot.mock.calls;
  return calls[calls.length - 1]?.[0];
};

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

  it("非心动模式列表循环仍整轮绕回并启用整窗循环快照", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 6 }, (_, index) => makeOnlineTrack(index));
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
    status.shuffleMode = "off";
    status.playIndex = 4;

    await armNativeNextItem();

    expect(setNextItems).toHaveBeenCalledOnce();
    const options = setNextItems.mock.calls[0]?.[0];
    expect(options?.items.map((item) => item.trackId)).toEqual([
      "track-5",
      "track-0",
      "track-1",
      "track-2",
      "track-3",
      "track-4",
    ]);
    expect(options?.loop).toBe(true);
    const snapshot = lastSnapshotOf();
    expect(snapshot?.stubs.map((stub) => stub.trackId)).toEqual([
      "track-4",
      "track-5",
      "track-0",
      "track-1",
      "track-2",
      "track-3",
    ]);
    expect(snapshot?.loopWindow).toBe(true);
  });

  it("心动模式关闭自动推荐更多时仍保留回绕与整窗循环", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 6 }, (_, index) => makeOnlineTrack(index));
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = true;
    status.heartModeWantMore = false;
    status.repeatMode = "list";
    status.shuffleMode = "off";
    status.playIndex = 4;

    await armNativeNextItem();

    expect(setNextItems).toHaveBeenCalledOnce();
    const options = setNextItems.mock.calls[0]?.[0];
    expect(options?.items.map((item) => item.trackId)).toEqual([
      "track-5",
      "track-0",
      "track-1",
      "track-2",
      "track-3",
      "track-4",
    ]);
    expect(options?.loop).toBe(true);
    const snapshot = lastSnapshotOf();
    expect(snapshot?.stubs.map((stub) => stub.trackId)).toEqual([
      "track-4",
      "track-5",
      "track-0",
      "track-1",
      "track-2",
      "track-3",
    ]);
    expect(snapshot?.loopWindow).toBe(true);
  });

  it("心动模式自动续推位于真实队尾时，预置窗口与快照都不再绕回队首", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence, getPlaybackOccurrenceKey } =
      await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 20 }, (_, index) => makeOnlineTrack(index));
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = true;
    status.heartModeWantMore = true;
    status.repeatMode = "list";
    status.shuffleMode = "off";
    status.fmMode = false;
    status.trackLoading = false;
    // 倒数第 3 首，真实剩余 track-18 / track-19 两首，playedOnce 均未标记
    status.playIndex = 17;

    await armNativeNextItem();

    expect(setNextItems).toHaveBeenCalledOnce();
    const options = setNextItems.mock.calls[0]?.[0];
    expect(options?.items.map((item) => item.trackId)).toEqual(["track-18", "track-19"]);
    expect(options?.items.map((item) => item.queueIndex)).toEqual([18, 19]);
    expect(options?.loop).toBe(false);

    const snapshot = lastSnapshotOf();
    expect(snapshot?.stubs.map((stub) => stub.trackId)).toEqual([
      "track-17",
      "track-18",
      "track-19",
    ]);
    expect(snapshot?.stubs.map((stub) => stub.queueIndex)).toEqual([17, 18, 19]);
    expect(snapshot?.stubs[0]?.mediaId).toBe(getPlaybackOccurrenceKey(17));
    expect(snapshot?.loopWindow).toBe(false);
    expect(snapshot?.queueLength).toBe(20);
    expect(snapshot?.currentIndex).toBe(17);

    // 真实队尾窗口已完整预置，前进一步且尾部对齐时继续复用
    status.playIndex = 18;
    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledOnce();
    expect(lastSnapshotOf()?.currentIndex).toBe(18);
    expect(lastSnapshotOf()?.stubs.map((stub) => stub.trackId)).toEqual(["track-18", "track-19"]);
    expect(lastSnapshotOf()?.loopWindow).toBe(false);
  });

  it("心动续推保留队尾 3 条存根，同时同步完整 151 首身份并在队首变化后更新配置", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");
    const tracks = Array.from({ length: 151 }, (_, index) => ({
      ...makeOnlineTrack(index),
      id: String(1000 + index),
    }));
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      148,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = true;
    status.heartModeWantMore = true;
    status.repeatMode = "list";
    status.playIndex = 148;

    await armNativeNextItem();

    expect(lastSnapshotOf()?.stubs.map((stub) => stub.trackId)).toEqual(["1148", "1149", "1150"]);
    expect(lastSnapshotOf()?.loopWindow).toBe(false);
    expect(setNativeHeartModeConfig).toHaveBeenCalledOnce();
    expect(setNativeHeartModeConfig.mock.calls[0]?.[0]).toMatchObject({
      heartMode: true,
      wantMore: true,
      queueTrackIds: tracks.map((track) => track.id),
    });

    await armNativeNextItem();
    expect(setNativeHeartModeConfig).toHaveBeenCalledOnce();
    const changed = [{ ...tracks[0], id: "9000" }, ...tracks.slice(1)];
    setQueue(changed);
    await armNativeNextItem();

    expect(setNativeHeartModeConfig).toHaveBeenCalledTimes(2);
    expect(setNativeHeartModeConfig.mock.calls[1]?.[0]).toMatchObject({
      queueTrackIds: changed.map((track) => track.id),
    });
    expect(lastSnapshotOf()?.stubs.map((stub) => stub.trackId)).toEqual(["1148", "1149", "1150"]);
  });

  it("心动配置仅保留有效网易云 ID，按队列顺序去重并限制为 200 首", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");
    const tracks: Track[] = [
      { ...makeOnlineTrack(0), id: " 1000 " },
      { ...makeOnlineTrack(1), id: "1000" },
      { ...makeOnlineTrack(2), id: "invalid" },
      { ...makeOnlineTrack(3), id: "" },
      { ...makeOnlineTrack(4), id: "1001", source: "qqmusic" },
      { ...makeOnlineTrack(5), id: "1.5" },
      { ...makeOnlineTrack(6), id: "-1" },
      ...Array.from({ length: 220 }, (_, index) => ({
        ...makeOnlineTrack(index),
        id: String(1001 + index),
      })),
    ];
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = true;
    status.heartModeWantMore = true;
    status.repeatMode = "list";
    status.playIndex = 0;

    await armNativeNextItem();

    expect(setNativeHeartModeConfig.mock.calls[0]?.[0]).toMatchObject({
      queueTrackIds: Array.from({ length: 200 }, (_, index) => String(1000 + index)),
    });
  });

  it("心动模式自动续推远离队尾时仍复用已预置窗口避免每步重建", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 20 }, (_, index) => makeOnlineTrack(index));
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = true;
    status.heartModeWantMore = true;
    status.repeatMode = "list";
    status.shuffleMode = "off";
    status.fmMode = false;
    status.trackLoading = false;
    status.playIndex = 0;

    await armNativeNextItem();
    expect(armedTrackIdsOf(0)).toEqual([
      "track-1",
      "track-2",
      "track-3",
      "track-4",
      "track-5",
      "track-6",
    ]);
    expect(lastSnapshotOf()?.loopWindow).toBe(false);

    status.playIndex = 1;
    await armNativeNextItem();
    expect(setNextItems).toHaveBeenCalledOnce();
  });

  it("心动模式自动续推只剩最后 1 首时窗口只预置最后一首", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 20 }, (_, index) => makeOnlineTrack(index));
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = true;
    status.heartModeWantMore = true;
    status.repeatMode = "list";
    status.shuffleMode = "off";
    status.fmMode = false;
    status.trackLoading = false;
    status.playIndex = 18;

    await armNativeNextItem();

    expect(setNextItems).toHaveBeenCalledOnce();
    const options = setNextItems.mock.calls[0]?.[0];
    expect(options?.items.map((item) => item.trackId)).toEqual(["track-19"]);
    expect(options?.items.map((item) => item.queueIndex)).toEqual([19]);
    expect(options?.loop).toBe(false);
    const snapshot = lastSnapshotOf();
    expect(snapshot?.stubs.map((stub) => stub.trackId)).toEqual(["track-18", "track-19"]);
    expect(snapshot?.loopWindow).toBe(false);
    expect(snapshot?.currentIndex).toBe(18);
    expect(snapshot?.queueLength).toBe(20);
  });

  it("心动模式自动续推播到最后一首时保留当前曲快照供原生续推", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 20 }, (_, index) => makeOnlineTrack(index));
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = true;
    status.heartModeWantMore = true;
    status.repeatMode = "list";
    status.shuffleMode = "off";
    status.fmMode = false;
    status.trackLoading = false;
    status.playIndex = 19;

    await armNativeNextItem();

    expect(setNextItems).not.toHaveBeenCalled();
    expect(clearNextItem).toHaveBeenCalledOnce();
    const snapshot = lastSnapshotOf();
    expect(snapshot?.stubs.map((stub) => stub.trackId)).toEqual(["track-19"]);
    expect(snapshot?.loopWindow).toBe(false);
    expect(snapshot?.currentIndex).toBe(19);
    expect(snapshot?.queueLength).toBe(20);
  });

  it("心动模式自动续推跳过队尾关键词曲时也不把绕回曲目纳入窗口或快照", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 20 }, (_, index) => makeOnlineTrack(index));
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = true;
    status.heartModeWantMore = true;
    status.repeatMode = "list";
    status.shuffleMode = "off";
    status.fmMode = false;
    status.trackLoading = false;
    status.playIndex = 18;
    mockSettings.preset.skipKeywordsSongs = true;
    mockSettings.preset.skipTrackKeywords = ["Track 19"];

    try {
      await armNativeNextItem();
    } finally {
      mockSettings.preset.skipKeywordsSongs = false;
      mockSettings.preset.skipTrackKeywords = [];
    }

    expect(setNextItems).not.toHaveBeenCalled();
    expect(clearNextItem).toHaveBeenCalledOnce();
    const snapshot = lastSnapshotOf();
    expect(snapshot?.stubs.map((stub) => stub.trackId)).toEqual(["track-18"]);
    expect(snapshot?.stubs.some((stub) => stub.queueIndex === 0)).toBe(false);
    expect(snapshot?.loopWindow).toBe(false);
    expect(snapshot?.currentIndex).toBe(18);
    expect(snapshot?.queueLength).toBe(20);
  });

  it("普通列表窗口已绕回队首时切到心动自动续推会重建为真实队尾窗口", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 20 }, (_, index) => makeOnlineTrack(index));
    setQueue(tracks);
    beginPlaybackOccurrence(
      "root-token",
      0,
      tracks.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.heartMode = false;
    status.heartModeWantMore = false;
    status.repeatMode = "list";
    status.shuffleMode = "off";
    status.fmMode = false;
    status.trackLoading = false;
    status.playIndex = 17;

    await armNativeNextItem();
    expect(armedTrackIdsOf(0)).toEqual([
      "track-18",
      "track-19",
      "track-0",
      "track-1",
      "track-2",
      "track-3",
    ]);

    status.heartMode = true;
    status.heartModeWantMore = true;
    await armNativeNextItem();

    expect(setNextItems).toHaveBeenCalledTimes(2);
    const options = setNextItems.mock.calls[1]?.[0];
    expect(options?.items.map((item) => item.trackId)).toEqual(["track-18", "track-19"]);
    expect(options?.loop).toBe(false);
    const snapshot = lastSnapshotOf();
    expect(snapshot?.stubs.map((stub) => stub.trackId)).toEqual([
      "track-17",
      "track-18",
      "track-19",
    ]);
    expect(snapshot?.loopWindow).toBe(false);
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

  it("syncNativeQueueSnapshot 最多推送 200 条元数据存根，不携带在线直链且保留本机 URI", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence, getPlaybackOccurrenceKey } =
      await import("./playbackOccurrence");
    const { syncNativeQueueSnapshot } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 240 }, (_, index) =>
      index === 1 ? makeLocalTrack("local-1") : makeOnlineTrack(index),
    );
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

    await syncNativeQueueSnapshot();

    expect(setNativeQueueSnapshot).toHaveBeenCalledTimes(1);
    const snapshot = setNativeQueueSnapshot.mock.calls[0]?.[0];
    expect(snapshot?.stubs).toHaveLength(200);
    expect(snapshot?.currentMediaId).toBe("root-token");
    expect(snapshot?.currentIndex).toBe(0);
    expect(snapshot?.loopWindow).toBe(false);
    expect(snapshot?.generation).toBeGreaterThan(0);
    // 在线曲目不含 localUrl，本地曲目带标准 file:// URI
    expect(snapshot?.stubs[0]?.localUrl).toBeUndefined();
    expect(snapshot?.stubs[1]?.localUrl).toBe("file:///music/local-1.mp3");
    expect(snapshot?.stubs[1]?.mediaId).toBe(getPlaybackOccurrenceKey(1));
    expect(snapshot?.stubs[1]?.queueIndex).toBe(1);
  });

  it("syncNativeQueueSnapshot 在仅元数据变化时也会重新推送并递增代次", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { syncNativeQueueSnapshot } = await import("./nativeNextItem");

    const first = makeOnlineTrack(0);
    setQueue([first]);
    beginPlaybackOccurrence("root-token", 0, [trackIdentity(first)]);
    const status = useStatusStore();
    status.state = "playing";
    status.repeatMode = "list";
    status.playIndex = 0;

    await syncNativeQueueSnapshot();
    const firstGeneration = setNativeQueueSnapshot.mock.calls[0]?.[0]?.generation;
    setQueue([{ ...first, title: "更新后的标题" }]);
    await syncNativeQueueSnapshot();

    expect(setNativeQueueSnapshot).toHaveBeenCalledTimes(2);
    expect(setNativeQueueSnapshot.mock.calls[1]?.[0]?.stubs[0]?.title).toBe("更新后的标题");
    expect(setNativeQueueSnapshot.mock.calls[1]?.[0]?.generation).toBeGreaterThan(
      firstGeneration ?? 0,
    );
  });

  it("syncNativeResolveConfig 同步音质档位、客户端伪装参数与运行时总开关", async () => {
    mockSettings.player.songLevel = "lossless";
    const { syncNativeResolveConfig, setNativeBackgroundResolverEnabled } =
      await import("./nativeNextItem");

    await syncNativeResolveConfig();
    expect(setNativeResolveConfig).toHaveBeenCalledTimes(1);
    const first = setNativeResolveConfig.mock.calls[0]?.[0];
    expect(first?.enabled).toBe(true);
    expect(first?.nativeBackgroundResolverEnabled).toBe(true);
    expect(first?.level).toBe("lossless");
    expect(first?.encodeType).toBe("flac");
    expect(first?.osver).toBe("14");
    expect(first?.deviceId.length).toBeGreaterThan(0);
    expect(first?.nuid.length).toBeGreaterThan(0);

    await setNativeBackgroundResolverEnabled(false);
    expect(setNativeResolveConfig).toHaveBeenCalledTimes(2);
    expect(setNativeResolveConfig.mock.calls[1]?.[0]?.enabled).toBe(false);
    mockSettings.player.songLevel = "hq";
  });

  it("syncNativeQueueSnapshot 携带多平台标识与紧凑插件信息，且普通平台不附带 pluginInfo", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { syncNativeQueueSnapshot } = await import("./nativeNextItem");

    const qqTrack: Track = {
      id: "qq-song-1",
      mediaId: "001StrMediaMid",
      extId: "qq-ext-1",
      title: "QQ Song",
      source: "qqmusic",
      artists: [{ name: "Singer" }],
      album: { id: "002AlbumMid", name: "Album" },
      duration: 210_000,
    };
    const kgTrack: Track = {
      id: "0123456789abcdef0123456789abcdef",
      extId: "kg-album-audio-id",
      title: "KG Song",
      source: "kugou",
      artists: [{ name: "Singer" }],
      duration: 180_000,
    };
    const pluginTrack: Track = {
      id: "plugin:my.plugin:kw:MUSIC_12345",
      title: "Plugin Song",
      source: "plugin",
      artists: [{ name: "Singer" }],
      duration: 195_000,
      plugin: {
        pluginId: "my.plugin",
        source: "kw",
        musicInfo: {
          id: "12345",
          name: "Plugin Song",
          extra: {
            rid: "12345",
            musicrid: "MUSIC_12345",
            hugePayload: "x".repeat(5000),
          },
        },
      },
    };
    const list = [qqTrack, kgTrack, pluginTrack];
    setQueue(list);
    beginPlaybackOccurrence(
      "root-token",
      0,
      list.map((track) => trackIdentity(track)),
    );
    const status = useStatusStore();
    status.state = "playing";
    status.repeatMode = "list";
    status.playIndex = 0;

    await syncNativeQueueSnapshot();

    const stubs = setNativeQueueSnapshot.mock.calls[0]?.[0]?.stubs ?? [];
    expect(stubs).toHaveLength(3);

    expect(stubs[0]).toMatchObject({
      trackId: "qq-song-1",
      trackMediaId: "001StrMediaMid",
      trackExtId: "qq-ext-1",
      albumId: "002AlbumMid",
    });
    expect(stubs[0].pluginInfo).toBeUndefined();

    expect(stubs[1]).toMatchObject({
      trackId: "0123456789abcdef0123456789abcdef",
      trackExtId: "kg-album-audio-id",
    });
    expect(stubs[1].pluginInfo).toBeUndefined();

    expect(stubs[2].pluginInfo).toEqual({
      pluginId: "my.plugin",
      source: "kw",
      musicInfo: {
        id: "12345",
        name: "Plugin Song",
        rid: "12345",
        musicrid: "MUSIC_12345",
      },
    });
    expect(JSON.stringify(stubs[2].pluginInfo)).not.toContain("hugePayload");
  });

  it("后续曲目全部解析失败时仅撤销预置窗口并保留原生队列快照", async () => {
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
    status.shuffleMode = "off";
    status.fmMode = false;
    status.trackLoading = false;
    status.playIndex = 0;
    resolveTrackSource.mockResolvedValue(null);

    await armNativeNextItem();

    expect(setNextItems).not.toHaveBeenCalled();
    expect(clearNextItem).toHaveBeenCalledTimes(1);
    const emptySnapshots = setNativeQueueSnapshot.mock.calls.filter(
      ([payload]) => payload.stubs.length === 0 && payload.queueLength === 0,
    );
    expect(emptySnapshots).toHaveLength(0);
    const snapshotCalls = setNativeQueueSnapshot.mock.calls;
    const retained = snapshotCalls[snapshotCalls.length - 1]?.[0];
    expect(retained?.stubs).toHaveLength(12);
    expect(retained?.queueLength).toBe(12);
  });

  it.each([
    { name: "停止", patch: { state: "stopped" as const } },
    { name: "空闲", patch: { state: "idle" as const } },
    { name: "单曲循环", patch: { state: "playing" as const, repeatMode: "one" as const } },
    { name: "私人 FM", patch: { state: "playing" as const, fmMode: true } },
    { name: "切歌加载中", patch: { state: "playing" as const, trackLoading: true } },
    { name: "空队列", patch: { state: "playing" as const }, emptyQueue: true },
    { name: "单曲空窗口", patch: { state: "playing" as const }, singleTrack: true },
  ])("$name 场景仍会清空原生队列快照", async ({ patch, emptyQueue, singleTrack }) => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { armNativeNextItem, syncNativeQueueSnapshot } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 4 }, (_, index) => makeOnlineTrack(index));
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

    // 先同步非空快照，确认后续场景确实将其清空
    await syncNativeQueueSnapshot();
    expect(setNativeQueueSnapshot).toHaveBeenCalledTimes(1);
    expect(setNativeQueueSnapshot.mock.calls[0]?.[0]?.stubs).toHaveLength(4);
    setNativeQueueSnapshot.mockClear();

    Object.assign(status, patch);
    if (emptyQueue) setQueue([]);
    if (singleTrack) setQueue([makeOnlineTrack(0)]);

    await armNativeNextItem();

    expect(setNextItems).not.toHaveBeenCalled();
    expect(clearNextItem).toHaveBeenCalledTimes(1);
    expect(setNativeQueueSnapshot).toHaveBeenCalledTimes(1);
    const snapshot = setNativeQueueSnapshot.mock.calls[0]?.[0];
    expect(snapshot?.stubs).toEqual([]);
    expect(snapshot?.queueLength).toBe(0);
    expect(snapshot?.currentIndex).toBe(-1);
  });

  it("并发清空只下发一次空快照，迟到的旧同步结果不会覆盖最新签名", async () => {
    const { setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { beginPlaybackOccurrence } = await import("./playbackOccurrence");
    const { clearNativeNextItem, syncNativeQueueSnapshot } = await import("./nativeNextItem");

    const tracks = Array.from({ length: 3 }, (_, index) => makeOnlineTrack(index));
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

    let resolveFirst: (() => void) | undefined;
    let resolveSecond: (() => void) | undefined;
    setNativeQueueSnapshot
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const firstSync = syncNativeQueueSnapshot();
    expect(setNativeQueueSnapshot).toHaveBeenCalledTimes(1);
    expect(setNativeQueueSnapshot.mock.calls[0]?.[0]?.stubs).toHaveLength(3);

    const clearing = clearNativeNextItem();
    expect(setNativeQueueSnapshot).toHaveBeenCalledTimes(2);
    const clearPayload = setNativeQueueSnapshot.mock.calls[1]?.[0];
    expect(clearPayload?.stubs).toEqual([]);
    expect(clearPayload?.queueLength).toBe(0);

    // 清空先返回、旧同步后返回，仍要能识别原生侧当前已是空快照
    resolveSecond?.();
    await clearing;
    resolveFirst?.();
    await firstSync;

    await syncNativeQueueSnapshot();
    expect(setNativeQueueSnapshot).toHaveBeenCalledTimes(3);
    expect(setNativeQueueSnapshot.mock.calls[2]?.[0]?.stubs).toHaveLength(3);

    await Promise.all([clearNativeNextItem(), clearNativeNextItem()]);
    const emptySnapshots = setNativeQueueSnapshot.mock.calls.filter(
      ([payload]) => payload.stubs.length === 0 && payload.queueLength === 0,
    );
    expect(emptySnapshots).toHaveLength(2);
    expect(setNativeQueueSnapshot).toHaveBeenCalledTimes(4);
  });
});
