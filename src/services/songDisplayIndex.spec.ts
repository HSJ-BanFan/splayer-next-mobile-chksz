import { computed, ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import type { SongDetailResolution, SongDisplayPatch } from "@shared/types/songDisplay";
import {
  SONG_DISPLAY_RETRY_BASE_MS,
  SONG_DISPLAY_RETRY_MAX_MS,
  albumDisplayKey,
  createSongDisplayIndex,
  songDisplayKey,
  type SongDisplayDetailFetcher,
} from "./songDisplayIndex";

/** 构造缺省展示字段的最小曲目 */
const makeTrack = (overrides: Partial<Track> = {}): Track => ({
  id: "1",
  title: "测试歌曲",
  source: "netease",
  artists: [],
  duration: 0,
  ...overrides,
});

/** 可手动结算的异步结果 */
const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** 评分补丁 */
const ratingPatch = (score: number, max = 10): SongDisplayPatch => ({
  rating: { score, max },
});

describe("展示缓存键", () => {
  it("相同 id 在不同来源下互不冲突", () => {
    const netease = makeTrack({ id: "42", source: "netease" });
    const qq = makeTrack({ id: "42", source: "qqmusic" });
    expect(songDisplayKey(netease)).toBe("netease:42");
    expect(songDisplayKey(qq)).toBe("qqmusic:42");
    expect(songDisplayKey(netease)).not.toBe(songDisplayKey(qq));
  });

  it("流媒体纳入服务器与修订代次，插件纳入插件身份", () => {
    const base = { id: "same", source: "streaming" as const };
    expect(songDisplayKey({ ...base, serverId: "s1", serverRevision: 1 })).not.toBe(
      songDisplayKey({ ...base, serverId: "s2", serverRevision: 1 }),
    );
    expect(songDisplayKey({ ...base, serverId: "s1", serverRevision: 1 })).not.toBe(
      songDisplayKey({ ...base, serverId: "s1", serverRevision: 2 }),
    );
    const plugin = { id: "same", source: "plugin" as const };
    expect(
      songDisplayKey({
        ...plugin,
        plugin: { pluginId: "p1", source: "wy", musicInfo: {} as never },
      }),
    ).not.toBe(
      songDisplayKey({
        ...plugin,
        plugin: { pluginId: "p2", source: "wy", musicInfo: {} as never },
      }),
    );
  });

  it("歌曲键与专辑键命名空间分离，缺少专辑 id 时专辑键为空", () => {
    const sameId = makeTrack({ id: "42", album: { id: "42", name: "专辑" } });
    expect(songDisplayKey(sameId)).toBe("netease:42");
    expect(albumDisplayKey(sameId)).toBe("album:netease:42");
    expect(albumDisplayKey(sameId)).not.toBe(songDisplayKey(sameId));
    expect(albumDisplayKey(makeTrack({ album: undefined }))).toBe("");
    expect(albumDisplayKey(makeTrack({ album: { id: "  ", name: "空" } }))).toBe("");
  });
});

describe("按来源与命名空间隔离缓存", () => {
  it("同 id 的网易云与 QQ 曲目各自拿到自己的评分", async () => {
    const song = vi.fn<SongDisplayDetailFetcher>(async (request) =>
      request.source === "netease"
        ? { patch: { rating: { score: 8.8, max: 10 } } }
        : { patch: { rating: { score: 77, max: 100 } } },
    );
    const index = createSongDisplayIndex({ loaders: { song } });
    const netease = makeTrack({ id: "42", source: "netease" });
    const qq = makeTrack({ id: "42", source: "qqmusic" });
    await Promise.all([index.ensure(netease), index.ensure(qq)]);
    expect(index.getDisplay(netease).ratingText).toBe("8.8");
    expect(index.getDisplay(qq).ratingText).toBe("77%");
    expect(index.size()).toBe(2);
  });

  it("专辑补丁只作用于同专辑曲目，不串到同 id 的歌曲条目", async () => {
    const song = vi.fn<SongDisplayDetailFetcher>(async () => ({
      patch: {
        rating: { score: 9, max: 10 },
        facets: [{ key: "genre", label: "风格", values: ["摇滚"] }],
      },
    }));
    const album = vi.fn<SongDisplayDetailFetcher>(async (request) => ({
      patch: { album: { id: request.id, name: "专辑", cover: `album-${request.id}.jpg` } },
    }));
    const index = createSongDisplayIndex({ loaders: { song, album } });
    const withAlbum = makeTrack({
      id: "100",
      rating: 9,
      facets: [{ key: "genre", label: "风格", values: ["摇滚"] }],
      album: { id: "42", name: "专辑" },
    });
    const otherSong = makeTrack({
      id: "42",
      rating: 8,
      facets: [{ key: "genre", label: "风格", values: ["流行"] }],
    });
    await index.ensure(withAlbum);
    expect(album).toHaveBeenCalledTimes(1);
    expect(album.mock.calls[0]?.[0]).toMatchObject({ source: "netease", id: "42" });
    expect(index.getDisplay(withAlbum).cover).toBe("album-42.jpg");
    expect(index.getDisplay(otherSong).cover).toBeUndefined();
    expect(index.getDisplay(otherSong).ratingText).toBe("8.0");
    await index.ensure(otherSong);
    expect(song).not.toHaveBeenCalled();
    expect(album).toHaveBeenCalledTimes(1);
  });

  it("嵌套专辑补丁不丢弃基础专辑或专辑补丁中已有的封面", async () => {
    const song = vi.fn<SongDisplayDetailFetcher>(async () => ({
      patch: {
        rating: { score: 8, max: 10 },
        album: {
          id: "a1",
          name: "专辑",
          cover: undefined,
          coverOriginal: "song-original.jpg",
          year: 2020,
        },
      },
    }));
    const album = vi.fn<SongDisplayDetailFetcher>(async () => ({
      patch: { album: { id: "a1", name: "专辑", cover: "album-cover.jpg" } },
    }));
    const index = createSongDisplayIndex({ loaders: { song, album } });
    const track = makeTrack({ id: "100", album: { id: "a1", name: "专辑", year: 2019 } });
    await index.ensure(track);
    const display = index.getDisplay(track);
    expect(display.cover).toBe("album-cover.jpg");
    expect(display.ratingText).toBe("8.0");
    expect(display.facetsText).toBe("暂无");
    expect(display.coverCandidates).toEqual(["album-cover.jpg", "song-original.jpg"]);
    expect(index.getDisplay(track, "original").cover).toBe("song-original.jpg");
  });
});

describe("并发去重与响应式更新", () => {
  it("同曲目的并发 ensure 共享一次请求，响应式派生随补丁更新", async () => {
    const pending: Array<{
      request: { source: string; id: string };
      deferred: ReturnType<typeof createDeferred<SongDetailResolution>>;
    }> = [];
    const song = vi.fn<SongDisplayDetailFetcher>((request) => {
      const deferred = createDeferred<SongDetailResolution>();
      pending.push({ request, deferred });
      return deferred.promise;
    });
    const index = createSongDisplayIndex({ loaders: { song } });
    const track = makeTrack({ id: "100" });
    const view = computed(() => index.getDisplay(track));
    const first = index.ensure(track);
    const second = index.ensure(track);
    expect(song).toHaveBeenCalledTimes(1);
    expect(index.isLoading(track)).toBe(true);
    expect(index.isLoading(track, "song")).toBe(true);
    expect(index.isLoading(track, "album")).toBe(false);
    expect(view.value.ratingText).toBe("暂无");
    expect(view.value.facetsText).toBe("暂无");

    pending[0]!.deferred.resolve({
      patch: {
        rating: { score: 9.1, max: 10 },
        facets: [{ key: "genre", label: "风格", values: ["流行"] }],
      },
    });
    await Promise.all([first, second]);
    expect(song).toHaveBeenCalledTimes(1);
    expect(view.value.ratingText).toBe("9.1");
    expect(view.value.facetsText).toBe("风格：流行");
    expect(index.isLoading(track)).toBe(false);

    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(1);
  });

  it("列表项切换到新绑定后只展示新曲目，迟到的旧请求不会覆盖", async () => {
    const pending = new Map<string, ReturnType<typeof createDeferred<SongDetailResolution>>>();
    const song = vi.fn<SongDisplayDetailFetcher>((request) => {
      const deferred = createDeferred<SongDetailResolution>();
      pending.set(request.id, deferred);
      return deferred.promise;
    });
    const index = createSongDisplayIndex({ loaders: { song } });
    const trackA = makeTrack({ id: "A" });
    const trackB = makeTrack({ id: "B" });
    const current = ref(trackA);
    const view = computed(() => index.getDisplay(current.value));

    const first = index.ensure(current.value);
    current.value = trackB;
    const second = index.ensure(current.value);
    pending.get("B")!.resolve({ patch: ratingPatch(8.2) });
    await second;
    expect(view.value.ratingText).toBe("8.2");

    pending.get("A")!.resolve({ patch: ratingPatch(1.5) });
    await first;
    expect(view.value.ratingText).toBe("8.2");
    expect(index.getDisplay(trackA).ratingText).toBe("1.5");
  });
});

describe("失败缓存与退避", () => {
  it("适配器抛出异常时静默降级，退避期内不重复请求并逐次加倍", async () => {
    let now = 1_000_000;
    const song = vi.fn<SongDisplayDetailFetcher>(async () => {
      throw new Error("离线");
    });
    const index = createSongDisplayIndex({ loaders: { song }, now: () => now });
    const track = makeTrack({ id: "err" });
    await expect(index.ensure(track)).resolves.toBeUndefined();
    expect(song).toHaveBeenCalledTimes(1);
    expect(index.getDisplay(track).ratingText).toBe("暂无");
    expect(index.getDisplay(track).facetsText).toBe("暂无");
    expect(index.isLoading(track)).toBe(false);

    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(1);
    now += SONG_DISPLAY_RETRY_BASE_MS - 1;
    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(1);

    now += 1;
    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(2);
    now += SONG_DISPLAY_RETRY_BASE_MS;
    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(2);
    now += SONG_DISPLAY_RETRY_BASE_MS;
    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(3);

    for (let attempt = 0; attempt < 8; attempt += 1) {
      now += SONG_DISPLAY_RETRY_MAX_MS;
      await index.ensure(track);
    }
    const callsAtCap = song.mock.calls.length;
    now += SONG_DISPLAY_RETRY_MAX_MS - 1;
    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(callsAtCap);
    expect(index.size()).toBe(1);
  });

  it("适配器返回 failed 或缺少补丁也按失败缓存，不产生未处理异常", async () => {
    let now = 0;
    let attempt = 0;
    const song = vi.fn<SongDisplayDetailFetcher>(async () => {
      attempt += 1;
      if (attempt === 1) return { failed: true };
      if (attempt === 2) return {};
      return { patch: ratingPatch(7.4) };
    });
    const index = createSongDisplayIndex({ loaders: { song }, now: () => now });
    const track = makeTrack({ id: "retry" });
    await index.ensure(track);
    expect(index.getDisplay(track).ratingText).toBe("暂无");
    now += SONG_DISPLAY_RETRY_BASE_MS;
    await index.ensure(track);
    expect(index.getDisplay(track).ratingText).toBe("暂无");
    now += SONG_DISPLAY_RETRY_BASE_MS * 2;
    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(3);
    expect(index.getDisplay(track).ratingText).toBe("7.4");

    now += SONG_DISPLAY_RETRY_MAX_MS * 10;
    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(3);
  });

  it("失败状态可观测，手动 refresh 忽略退避并在成功后清除失败", async () => {
    const now = 0;
    let attempt = 0;
    let finish!: (value: SongDetailResolution) => void;
    const song = vi.fn<SongDisplayDetailFetcher>(() => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error("离线"));
      if (attempt === 2) return Promise.resolve({ failed: true });
      return new Promise<SongDetailResolution>((resolve) => {
        finish = resolve;
      });
    });
    const index = createSongDisplayIndex({ loaders: { song }, now: () => now });
    const track = makeTrack({ id: "manual" });
    expect(index.hasFailure(track)).toBe(false);

    await index.ensure(track);
    expect(index.hasFailure(track)).toBe(true);
    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(1);

    await index.refresh(track);
    expect(song).toHaveBeenCalledTimes(2);
    expect(index.hasFailure(track)).toBe(true);

    const retrying = index.refresh(track);
    expect(song).toHaveBeenCalledTimes(3);
    expect(index.isLoading(track)).toBe(true);
    expect(index.hasFailure(track)).toBe(false);
    finish({ patch: ratingPatch(6.5) });
    await retrying;
    expect(index.hasFailure(track)).toBe(false);
    expect(index.isLoading(track)).toBe(false);
    expect(index.getDisplay(track).ratingText).toBe("6.5");

    await index.ensure(track);
    expect(song).toHaveBeenCalledTimes(3);
  });
});

describe("有界缓存与代次保护", () => {
  it("超过上限时淘汰最久未访问条目，再次访问会重新补全", async () => {
    const song = vi.fn<SongDisplayDetailFetcher>(async (request) => ({
      patch: ratingPatch(Number(request.id)),
    }));
    const index = createSongDisplayIndex({ loaders: { song }, maxEntries: 2 });
    const first = makeTrack({ id: "1" });
    const second = makeTrack({ id: "2" });
    const third = makeTrack({ id: "3" });
    await index.ensure(first);
    await index.ensure(second);
    expect(index.size()).toBe(2);
    expect(index.getDisplay(first).ratingText).toBe("1.0");

    await index.ensure(third);
    expect(index.size()).toBe(2);
    expect(index.getDisplay(second).ratingText).toBe("暂无");
    expect(index.getDisplay(third).ratingText).toBe("3.0");
    expect(index.getDisplay(first).ratingText).toBe("1.0");

    await index.ensure(second);
    expect(song).toHaveBeenCalledTimes(4);
    expect(index.size()).toBe(2);
    expect(index.getDisplay(second).ratingText).toBe("2.0");
    expect(index.getDisplay(first).ratingText).toBe("1.0");
    expect(index.getDisplay(third).ratingText).toBe("暂无");
  });

  it("被淘汰条目的迟到响应不会覆盖重新请求后的新结果", async () => {
    const requests: Array<{
      id: string;
      deferred: ReturnType<typeof createDeferred<SongDetailResolution>>;
    }> = [];
    const song = vi.fn<SongDisplayDetailFetcher>((request) => {
      const deferred = createDeferred<SongDetailResolution>();
      requests.push({ id: request.id, deferred });
      return deferred.promise;
    });
    const index = createSongDisplayIndex({ loaders: { song }, maxEntries: 1 });
    const first = makeTrack({ id: "A" });
    const second = makeTrack({ id: "B" });

    const staleFirst = index.ensure(first);
    const secondLoad = index.ensure(second);
    expect(index.size()).toBe(1);
    requests[1]!.deferred.resolve({ patch: ratingPatch(8) });
    await secondLoad;
    expect(index.getDisplay(second).ratingText).toBe("8.0");

    const freshFirst = index.ensure(first);
    expect(song).toHaveBeenCalledTimes(3);
    expect(index.size()).toBe(1);
    requests[2]!.deferred.resolve({ patch: ratingPatch(9) });
    await freshFirst;
    expect(index.getDisplay(first).ratingText).toBe("9.0");

    requests[0]!.deferred.resolve({ patch: ratingPatch(1) });
    await staleFirst;
    expect(index.getDisplay(first).ratingText).toBe("9.0");
    expect(index.getDisplay(second).ratingText).toBe("暂无");
  });

  it("非在线来源与字段完整的曲目不触发补全", async () => {
    const song = vi.fn<SongDisplayDetailFetcher>(async () => ({ patch: ratingPatch(5) }));
    const album = vi.fn<SongDisplayDetailFetcher>(async () => ({ failed: true }));
    const index = createSongDisplayIndex({ loaders: { song, album } });
    const local = makeTrack({ id: "local-1", source: "local", path: "D:/music/a.flac" });
    const streaming = makeTrack({ id: "remote-1", source: "streaming", serverId: "s1" });
    const plugin = makeTrack({ id: "plugin-1", source: "plugin" });
    const complete = makeTrack({
      id: "complete",
      rating: 8.6,
      facets: [{ key: "genre", label: "风格", values: ["爵士"] }],
      album: { id: "album-1", name: "专辑", cover: "album-cover.jpg" },
    });
    await Promise.all([
      index.ensure(local),
      index.ensure(streaming),
      index.ensure(plugin),
      index.ensure(complete),
    ]);
    expect(song).not.toHaveBeenCalled();
    expect(album).not.toHaveBeenCalled();
    expect(index.size()).toBe(0);
    expect(index.getDisplay(local).ratingText).toBe("暂无");
    expect(index.getDisplay(complete).ratingText).toBe("8.6");
    expect(index.getDisplay(complete).cover).toBe("album-cover.jpg");
  });
});
