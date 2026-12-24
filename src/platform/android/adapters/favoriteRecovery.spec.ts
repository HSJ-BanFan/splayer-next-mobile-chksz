import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeFavoriteChange, Track } from "@shared/types/player";

const state = vi.hoisted(() => ({
  library: {
    liked: new Set<string>(),
    setLiked: vi.fn(),
    isLiked: vi.fn(),
  },
  user: {
    isLoggedIn: true,
    liked: false,
    pending: false,
    toggleLike: vi.fn(),
    isLiked: vi.fn(),
    isLikePending: vi.fn(),
  },
  streaming: {
    servers: [] as { id: string; mediaRevision?: number }[],
    refreshFavorite: vi.fn(),
    toggleFavorite: vi.fn(),
    isFavorite: vi.fn(),
  },
  media: { track: null as Track | null },
  queue: { value: [] as Track[] },
  changes: [] as NativeFavoriteChange[],
  player: {
    drainFavoriteChanges: vi.fn(),
    ackFavoriteChanges: vi.fn(),
    rejectFavoriteChanges: vi.fn(),
  },
}));

vi.mock("@/stores/library", () => ({ useLibraryStore: () => state.library }));
vi.mock("@/stores/user", () => ({ useUserStore: () => state.user }));
vi.mock("@/stores/streaming", () => ({ useStreamingStore: () => state.streaming }));
vi.mock("@/stores/media", () => ({ useMediaStore: () => state.media }));
vi.mock("@/stores/queue", () => ({ queue: state.queue }));
vi.mock("../plugins/player", () => ({ playerPlugin: state.player }));

import { replayNativeFavoriteChanges } from "./favoriteRecovery";

const streamingTrack: Track = {
  id: "server:song",
  originalId: "song",
  serverId: "server",
  source: "streaming",
  title: "流媒体歌曲",
  artists: [],
  duration: 1000,
};

const neteaseTrack: Track = {
  id: "ne-1",
  originalId: "ne-1",
  source: "netease",
  title: "网易云歌曲",
  artists: [],
  duration: 1000,
};

const streamingChange = (liked = true): NativeFavoriteChange => ({
  requestId: "req-streaming",
  trackId: streamingTrack.id,
  source: "streaming",
  liked,
});

const neteaseChange = (liked = true): NativeFavoriteChange => ({
  requestId: "req-netease",
  trackId: neteaseTrack.id,
  source: "netease",
  liked,
});

describe("Android 原生收藏意图恢复", () => {
  beforeEach(() => {
    state.library.liked = new Set();
    state.library.setLiked.mockReset().mockImplementation((trackId: string, liked: boolean) => {
      if (liked) state.library.liked.add(trackId);
      else state.library.liked.delete(trackId);
    });
    state.library.isLiked
      .mockReset()
      .mockImplementation((trackId: string) => state.library.liked.has(trackId));

    state.user.isLoggedIn = true;
    state.user.liked = false;
    state.user.pending = false;
    state.user.toggleLike.mockReset();
    state.user.isLiked.mockReset().mockImplementation(() => state.user.liked);
    state.user.isLikePending.mockReset().mockImplementation(() => state.user.pending);

    state.streaming.servers = [{ id: "server" }];
    state.streaming.refreshFavorite.mockReset();
    state.streaming.toggleFavorite.mockReset();
    state.streaming.isFavorite.mockReset().mockReturnValue(false);

    state.media.track = streamingTrack;
    state.queue.value = [streamingTrack, neteaseTrack];
    state.changes = [];

    const removeRequests = (requestIds: string[]) => {
      state.changes = state.changes.filter((change) => !requestIds.includes(change.requestId));
    };
    state.player.drainFavoriteChanges
      .mockReset()
      .mockImplementation(async () => ({ changes: [...state.changes] }));
    state.player.ackFavoriteChanges.mockReset().mockImplementation(async ({ requestIds }) => {
      removeRequests(requestIds);
    });
    state.player.rejectFavoriteChanges.mockReset().mockImplementation(async ({ requestIds }) => {
      removeRequests(requestIds);
    });

    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("流媒体临时失败保留意图，不确认也不拒绝，下次恢复成功确认", async () => {
    state.changes = [streamingChange(true)];
    state.streaming.refreshFavorite.mockRejectedValueOnce(new Error("network"));

    await replayNativeFavoriteChanges();

    expect(state.player.drainFavoriteChanges).toHaveBeenCalledTimes(1);
    expect(state.streaming.refreshFavorite).toHaveBeenCalledTimes(1);
    expect(state.streaming.toggleFavorite).not.toHaveBeenCalled();
    expect(state.player.ackFavoriteChanges).not.toHaveBeenCalled();
    expect(state.player.rejectFavoriteChanges).not.toHaveBeenCalled();

    state.streaming.refreshFavorite.mockResolvedValueOnce(true);
    await replayNativeFavoriteChanges();

    expect(state.player.ackFavoriteChanges).toHaveBeenCalledWith({
      requestIds: ["req-streaming"],
    });
    expect(state.player.rejectFavoriteChanges).not.toHaveBeenCalled();
  });

  it("流媒体并发切换返回等待时不空转，下次恢复再确认", async () => {
    state.changes = [streamingChange(true)];
    state.streaming.refreshFavorite
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    state.streaming.toggleFavorite.mockResolvedValueOnce(null).mockResolvedValueOnce(true);

    await replayNativeFavoriteChanges();

    expect(state.player.drainFavoriteChanges).toHaveBeenCalledTimes(1);
    expect(state.streaming.toggleFavorite).toHaveBeenCalledTimes(1);
    expect(state.player.ackFavoriteChanges).not.toHaveBeenCalled();
    expect(state.player.rejectFavoriteChanges).not.toHaveBeenCalled();

    await replayNativeFavoriteChanges();

    expect(state.streaming.toggleFavorite).toHaveBeenCalledTimes(2);
    expect(state.player.ackFavoriteChanges).toHaveBeenCalledWith({
      requestIds: ["req-streaming"],
    });
    expect(state.player.rejectFavoriteChanges).not.toHaveBeenCalled();
  });

  it("服务端最终状态不符时携带真实状态拒绝", async () => {
    state.changes = [streamingChange(true)];
    state.streaming.refreshFavorite.mockResolvedValue(false);
    state.streaming.toggleFavorite.mockResolvedValue(false);

    await replayNativeFavoriteChanges();

    expect(state.player.rejectFavoriteChanges).toHaveBeenCalledWith({
      requestIds: ["req-streaming"],
      liked: false,
    });
    expect(state.player.ackFavoriteChanges).not.toHaveBeenCalled();
  });

  it("流媒体媒体版本失效时直接拒绝而不请求服务端", async () => {
    state.changes = [streamingChange(true)];
    state.streaming.servers = [{ id: "server", mediaRevision: 2 }];

    await replayNativeFavoriteChanges();

    expect(state.streaming.refreshFavorite).not.toHaveBeenCalled();
    expect(state.player.rejectFavoriteChanges).toHaveBeenCalledWith({
      requestIds: ["req-streaming"],
      liked: false,
    });
    expect(state.player.ackFavoriteChanges).not.toHaveBeenCalled();
  });

  it("网易云切换失败但已登录时保留意图，后续成功确认", async () => {
    state.changes = [neteaseChange(true)];
    let attempts = 0;
    state.user.toggleLike.mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) return false;
      state.user.liked = true;
      return true;
    });

    await replayNativeFavoriteChanges();

    expect(state.player.drainFavoriteChanges).toHaveBeenCalledTimes(1);
    expect(state.user.toggleLike).toHaveBeenCalledTimes(1);
    expect(state.player.ackFavoriteChanges).not.toHaveBeenCalled();
    expect(state.player.rejectFavoriteChanges).not.toHaveBeenCalled();

    await replayNativeFavoriteChanges();

    expect(state.user.toggleLike).toHaveBeenCalledTimes(2);
    expect(state.player.ackFavoriteChanges).toHaveBeenCalledWith({ requestIds: ["req-netease"] });
    expect(state.player.rejectFavoriteChanges).not.toHaveBeenCalled();
  });

  it("网易云未登录与切换抛错时分别明确拒绝或保留意图", async () => {
    state.changes = [neteaseChange(true)];
    state.user.isLoggedIn = false;
    await replayNativeFavoriteChanges();
    expect(state.player.rejectFavoriteChanges).toHaveBeenCalledWith({
      requestIds: ["req-netease"],
      liked: false,
    });
    expect(state.user.toggleLike).not.toHaveBeenCalled();

    state.player.rejectFavoriteChanges.mockClear();
    state.player.ackFavoriteChanges.mockClear();
    state.player.drainFavoriteChanges.mockClear();
    state.user.isLoggedIn = true;
    state.user.toggleLike.mockRejectedValueOnce(new Error("network"));
    await replayNativeFavoriteChanges();

    expect(state.player.drainFavoriteChanges).toHaveBeenCalledTimes(1);
    expect(state.player.ackFavoriteChanges).not.toHaveBeenCalled();
    expect(state.player.rejectFavoriteChanges).not.toHaveBeenCalled();
  });

  it("同批等待项不阻塞其他意图且不触发下一轮空转", async () => {
    state.changes = [
      streamingChange(true),
      { requestId: "req-local", trackId: "local-1", source: "local", liked: true },
    ];
    state.streaming.refreshFavorite.mockRejectedValueOnce(new Error("network"));

    await replayNativeFavoriteChanges();

    expect(state.player.drainFavoriteChanges).toHaveBeenCalledTimes(1);
    expect(state.library.setLiked).toHaveBeenCalledWith("local-1", true);
    expect(state.player.ackFavoriteChanges).toHaveBeenCalledWith({ requestIds: ["req-local"] });
    expect(state.player.rejectFavoriteChanges).not.toHaveBeenCalled();
  });
});
