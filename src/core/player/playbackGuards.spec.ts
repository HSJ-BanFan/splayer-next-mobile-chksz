import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import type { PlaybackContext, Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  platform: "desktop" as "desktop" | "android",
  load: vi.fn(),
  play: vi.fn(),
  pause: vi.fn(),
  seek: vi.fn(),
  stop: vi.fn(),
  resolve: vi.fn(),
  fmStart: vi.fn(),
  fmNext: vi.fn(),
  fmDislike: vi.fn(),
  installPlayStats: vi.fn(),
  disposePlayStats: vi.fn(),
  onTrackEnded: vi.fn(),
  syncLikeState: vi.fn(),
  onEvent: vi.fn(),
  onEventUnsub: vi.fn(),
  onLyricOffsetChange: vi.fn(),
  onLyricOffsetUnsub: vi.fn(),
  syncQueueIndex: vi.fn(),
  disposeNextTrackPreload: vi.fn(),
  invalidateNextTrackPreload: vi.fn(),
  scheduleNextTrackPreload: vi.fn(),
  installNextTrackPreloadWatchers: vi.fn(),
  favoriteLiked: null as { value: boolean } | null,
  lyricOffsetListener: null as ((payload: { offsetMs: number }) => void) | null,
  settings: {
    preset: { skipKeywordsSongs: false, skipTrackKeywords: [] as string[] },
    player: {
      transitionMode: "none",
      transitionPreference: "standard",
      rememberDeviceVolume: false,
      outputDevice: null as string | null,
      pauseOnDeviceSwitch: false,
      songLevel: "hq",
      allowTrialPlay: false,
    },
    system: {
      player: {
        autoPlay: true,
        rememberLastTrack: true,
        fadeEnabled: false,
        fadeDuration: 0,
        loudnessNormalization: false,
        equalizer: null as { bands: number[]; preamp: number; enabled: boolean } | null,
      },
      cache: { songCache: { enabled: false } },
      lastfm: { enabled: false, loveSync: false },
    },
    lyric: { cjkTransform: "none", autoGenerateWordByWord: false, detectBackgroundLyrics: false },
    locale: "zh-CN",
    syncSystem: vi.fn(async () => undefined),
  },
}));

vi.mock("@/platform/capabilities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/capabilities")>()),
  get platform() {
    return mocks.platform;
  },
}));

vi.mock("localforage", () => ({
  default: {
    createInstance: () => ({
      getItem: async () => null,
      setItem: async () => null,
    }),
  },
}));
vi.mock("@/stores/settings", () => ({ useSettingsStore: () => mocks.settings }));
vi.mock("@/stores/streaming", () => ({
  useStreamingStore: () => ({ init: async () => undefined }),
}));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: () => ({ load: async () => undefined }) }));
vi.mock("@/stores/history", () => ({ useHistoryStore: () => ({ record: vi.fn() }) }));
vi.mock("@/stores/library", () => ({ useLibraryStore: () => ({ applyTrackUpdates: vi.fn() }) }));
vi.mock("./fm", () => ({
  start: mocks.fmStart,
  next: mocks.fmNext,
  dislikeCurrent: mocks.fmDislike,
  hasTracks: vi.fn(() => false),
}));
vi.mock("./stats", () => ({
  installPlayStats: mocks.installPlayStats,
  disposePlayStats: mocks.disposePlayStats,
  onTrackEnded: mocks.onTrackEnded,
  peekLivePlay: vi.fn(() => null),
}));
vi.mock("@/services/audioSource", () => ({ resolveTrackSource: mocks.resolve }));
vi.mock("@/services/nextTrackPreloader", () => ({
  consumePreloadedTrack: () => null,
  peekPreparedTrack: () => null,
  beginPreparedTransition: () => null,
  disposeNextTrackPreload: mocks.disposeNextTrackPreload,
  invalidateNextTrackPreload: mocks.invalidateNextTrackPreload,
  scheduleNextTrackPreload: mocks.scheduleNextTrackPreload,
  installNextTrackPreloadWatchers: mocks.installNextTrackPreloadWatchers,
  finishPreparedTransition: vi.fn(),
}));
vi.mock("@/services/lyric/loader", () => ({
  beginLoad: vi.fn(),
  loadForTrack: vi.fn(async () => undefined),
  watchLyricPreference: vi.fn(),
}));
vi.mock("@/services/coverLoader", () => ({ loadCoverForTrack: vi.fn() }));
vi.mock("@/services/abLoop", () => ({ reset: vi.fn(), checkLoop: vi.fn() }));
vi.mock("@/services/cacheScheduler", () => ({ cancel: vi.fn(), schedule: vi.fn(), tick: vi.fn() }));
vi.mock("@/services/deviceVolume", () => ({
  getDeviceVolume: vi.fn(() => 1),
  setDeviceVolume: vi.fn(),
}));
vi.mock("@/composables/useFavorite", async () => {
  const { ref } = await import("vue");
  const liked = ref(false);
  return {
    useFavorite: () => {
      mocks.favoriteLiked = liked;
      return { isLiked: () => liked.value, toggle: vi.fn(async () => undefined) };
    },
  };
});
vi.mock("@/composables/useToast", () => ({
  toast: { error: vi.fn(), info: vi.fn(), warning: vi.fn(), success: vi.fn() },
}));
vi.mock("@/composables/useDialog", () => ({ dialog: { alert: async () => undefined } }));
vi.mock("@/utils/color", () => ({ extractColorFromUrl: vi.fn() }));
vi.mock("@/i18n", () => ({
  default: { global: { t: (key: string) => key, te: () => true } },
}));

const makeTrack = (id: string, title = id): Track => ({
  id,
  title,
  source: "local",
  path: `C:/music/${id}.flac`,
  artists: [{ name: "测试歌手" }],
  duration: 10000,
});

const makeStreamingTrack = (id: string, title = id): Track => ({
  id,
  title,
  source: "streaming",
  serverId: "server-1",
  serverRevision: 2,
  path: `https://media.example/${id}.mp3`,
  artists: [{ name: "测试歌手" }],
  duration: 10000,
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

const installWindowApi = () => {
  Object.assign(window, {
    api: {
      player: {
        load: mocks.load,
        play: mocks.play,
        pause: mocks.pause,
        seek: mocks.seek,
        stop: mocks.stop,
        readTrackDetail: vi.fn(async () => null),
        transitionPrepared: vi.fn(),
        setVolume: vi.fn(async () => ({ success: true })),
        setSpeed: vi.fn(async () => ({ success: true })),
        setPitch: vi.fn(async () => ({ success: true })),
        setPitchSync: vi.fn(async () => ({ success: true })),
        getOutputDevices: vi.fn(async () => ({ success: true, data: [] })),
        setOutputDevice: vi.fn(async () => ({ success: true })),
        setFadeDuration: vi.fn(async () => ({ success: true })),
        setNormalizationEnabled: vi.fn(async () => ({ success: true })),
        setEqualizerBands: vi.fn(async () => ({ success: true })),
        setPreampGain: vi.fn(async () => ({ success: true })),
        setEqualizerEnabled: vi.fn(async () => ({ success: true })),
        setPauseOnDeviceSwitch: vi.fn(async () => ({ success: true })),
        syncQueueIndex: mocks.syncQueueIndex,
        syncPlayMode: vi.fn(),
        syncLikeState: mocks.syncLikeState,
        onEvent: mocks.onEvent,
        adoptNativeSession: vi.fn(async () => null),
      },
      nowPlaying: {
        onLyricOffsetChange: mocks.onLyricOffsetChange,
        requestSnapshot: vi.fn(async () => ({ lyricOffsetMs: 150 })),
        update: vi.fn(),
      },
      stats: { recordPlay: vi.fn() },
      library: { writeTags: vi.fn(async () => []) },
      download: { lookup: vi.fn(async () => null) },
    },
  });
};

beforeEach(() => {
  mocks.platform = "desktop";
  vi.useFakeTimers();
  vi.resetAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  mocks.settings.preset.skipKeywordsSongs = false;
  mocks.settings.preset.skipTrackKeywords = [];
  mocks.favoriteLiked = null;
  mocks.lyricOffsetListener = null;
  mocks.resolve.mockImplementation(async (track: Track) => ({
    source: track.path ?? `resolved://${track.id}`,
    provider: "local",
    fromCache: false,
  }));
  mocks.load.mockResolvedValue({
    success: true,
    data: {
      generation: 1,
      mediaInfo: { title: "引擎标题", artists: [], duration: 10000 },
      detail: {},
    },
  });
  mocks.play.mockResolvedValue({ success: true });
  mocks.pause.mockResolvedValue({ success: true });
  mocks.seek.mockResolvedValue({ success: true });
  mocks.stop.mockResolvedValue({ success: true });
  mocks.fmStart.mockResolvedValue(null);
  mocks.fmNext.mockResolvedValue(null);
  mocks.fmDislike.mockResolvedValue(null);
  mocks.onEvent.mockReturnValue(mocks.onEventUnsub);
  mocks.onLyricOffsetChange.mockImplementation(
    (listener: (payload: { offsetMs: number }) => void) => {
      mocks.lyricOffsetListener = listener;
      return mocks.onLyricOffsetUnsub;
    },
  );
  installWindowApi();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const boot = async () => {
  vi.resetModules();
  const { createPinia, setActivePinia } = await import("pinia");
  setActivePinia(createPinia());
  const status = (await import("@/stores/status")).useStatusStore();
  const queue = await import("@/stores/queue");
  const media = (await import("@/stores/media")).useMediaStore();
  const autoClose = await import("@/services/autoClose");
  const playback = await import("@/services/playback");
  const player = await import("./index");
  return { status, queue, media, autoClose, playback, player };
};

const prepareCurrent = async (
  ctx: Awaited<ReturnType<typeof boot>>,
  track: Track,
  playing = true,
) => {
  ctx.queue.setQueue([track]);
  ctx.status.playIndex = 0;
  ctx.status.currentSource = track.path ?? null;
  ctx.status.state = playing ? "playing" : "paused";
  ctx.status.duration = track.duration ?? 10000;
  ctx.status.position = 2000;
  ctx.playback.setDuration(track.duration ?? 10000);
  ctx.playback.setCurrentTime(2000, { force: true });
  ctx.playback.setPlaying(playing);
  ctx.media.setTrack(track);
};

describe("语音临时暂停的核心撤销入口", () => {
  it.each(["pause", "stop", "play", "invalidatePlaybackOperation"] as const)(
    "%s 撤销当前预览，旧结束不能恢复",
    async (command) => {
      const ctx = await boot();
      await prepareCurrent(ctx, makeTrack("voice-owner"));
      const begin = vi.fn(async () => ({
        success: true,
        data: { accepted: true, ownsPause: true, state: "paused" as const },
      }));
      const end = vi.fn(async () => ({ success: true, data: { state: "paused" as const } }));
      Object.assign(window.api.player, { beginPreview: begin, endPreview: end });
      const invalidated = vi.fn();
      const unsubscribe = ctx.player.onPlaybackPreviewInvalidated(invalidated);
      expect(await ctx.player.beginPlaybackPreview("voice-test")).toBe(true);
      await ctx.player[command]();
      await ctx.player.endPlaybackPreview("voice-test", true);
      expect(invalidated).toHaveBeenCalledExactlyOnceWith("voice-test");
      expect(end).toHaveBeenCalledExactlyOnceWith("voice-test", false);
      unsubscribe();
    },
  );
});

describe("playFrom 与点播的同曲判定", () => {
  it("Android 自动换曲不提前停止已持有焦点的服务", async () => {
    const ctx = await boot();
    mocks.platform = "android";
    const first = makeTrack("owned-first", "已持有焦点");
    const second = makeTrack("owned-next", "自动下一首");
    await ctx.player.playFrom([first, second], { startIndex: 0 });
    await ctx.player.nextTrack(true, false);
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(mocks.load).toHaveBeenLastCalledWith(
      second.path,
      expect.objectContaining({ userInitiated: false }),
    );
  });
  it("自动载入等待中手动播放只授权本次完成，保持一次操作即可恢复", async () => {
    const ctx = await boot();
    const track = makeTrack("pending", "等待中的歌曲");
    let finish!: (value: unknown) => void;
    mocks.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const loading = ctx.player.load(track.path!, true, track);
    await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(1));
    await ctx.player.play();
    expect(mocks.play).not.toHaveBeenCalled();
    finish({
      success: true,
      data: {
        generation: 1,
        mediaInfo: { duration: 10000 },
        detail: {},
        playback: { state: "paused", position: 0, speed: 1, timestamp: Date.now() },
      },
    });
    await loading;
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(mocks.play).toHaveBeenLastCalledWith({ userInitiated: true });
  });

  it("自动取址尚未完成时手动播放在暂停载入完成后接管一次", async () => {
    const ctx = await boot();
    const first = makeTrack("resolving-first", "原曲目");
    const second = makeTrack("resolving-next", "等待取址的歌曲");
    await prepareCurrent(ctx, first, false);
    ctx.queue.setQueue([first, second]);
    let finishResolve!: (value: unknown) => void;
    mocks.resolve.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishResolve = resolve;
        }),
    );
    mocks.load.mockResolvedValueOnce({
      success: true,
      data: {
        generation: 1,
        mediaInfo: { duration: 10000 },
        detail: {},
        playback: { state: "paused", position: 0, speed: 1, timestamp: Date.now() },
      },
    });
    mocks.play.mockResolvedValue({ success: true, data: { state: "playing" } });
    const loading = ctx.player.nextTrack(true, false);
    await vi.waitFor(() => expect(mocks.resolve).toHaveBeenCalledOnce());
    expect(mocks.load).not.toHaveBeenCalled();
    await ctx.player.play();
    expect(mocks.play).not.toHaveBeenCalled();
    finishResolve({ source: second.path, provider: "local", fromCache: false });
    await loading;
    expect(mocks.load).toHaveBeenLastCalledWith(
      second.path,
      expect.objectContaining({ userInitiated: false }),
    );
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(mocks.play).toHaveBeenLastCalledWith({ userInitiated: true });
    expect(ctx.status.state).toBe("playing");
  });

  it("自动 Play 和自然重播返回暂停时不保留乐观播放状态", async () => {
    const ctx = await boot();
    const track = makeTrack("blocked", "等待焦点的歌曲");
    await prepareCurrent(ctx, track, false);
    mocks.play.mockResolvedValue({ success: true, data: { state: "paused" } });
    await ctx.player.play(false);
    expect(ctx.status.state).toBe("paused");
    await ctx.player.restartCurrentTrack();
    expect(ctx.status.state).toBe("paused");
    expect(mocks.play).toHaveBeenLastCalledWith({ userInitiated: false });
  });

  it("加载期间的手动播放被暂停取消，完成后不再接管焦点", async () => {
    const ctx = await boot();
    const track = makeTrack("canceled-load", "取消的歌曲");
    let finish!: (value: unknown) => void;
    mocks.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const loading = ctx.player.load(track.path!, true, track);
    await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(1));
    await ctx.player.play();
    await ctx.player.pause();
    finish({
      success: true,
      data: {
        generation: 1,
        mediaInfo: { duration: 10000 },
        detail: {},
        playback: { state: "paused", position: 0, speed: 1, timestamp: Date.now() },
      },
    });
    await loading;
    expect(mocks.play).not.toHaveBeenCalled();
    expect(ctx.status.state).toBe("paused");
  });

  it("加载失败后的自动重试不继承等待中的人工播放授权", async () => {
    const ctx = await boot();
    const track = makeTrack("failed-load", "失败的歌曲");
    let finish!: (value: unknown) => void;
    mocks.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const loading = ctx.player.load(track.path!, true, track, { suppressErrorToast: true });
    await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(1));
    await ctx.player.play();
    finish({ success: false, error: "LOAD_FAILED" });
    await loading;
    mocks.load.mockResolvedValueOnce({
      success: true,
      data: {
        generation: 2,
        mediaInfo: { duration: 10000 },
        detail: {},
        playback: { state: "paused", position: 0, speed: 1, timestamp: Date.now() },
      },
    });
    await ctx.player.load(track.path!, true, track);
    expect(mocks.play).not.toHaveBeenCalled();
    expect(mocks.load).toHaveBeenLastCalledWith(
      track.path,
      expect.objectContaining({ userInitiated: false }),
    );
    expect(ctx.status.state).toBe("paused");
  });
  it("手动点播与播放有授权，自然重播和自动下一首没有授权", async () => {
    const ctx = await boot();
    const first = makeTrack("first", "第一首");
    const second = makeTrack("second", "第二首");
    await ctx.player.playFrom([first, second], { startIndex: 0 });
    expect(mocks.load).toHaveBeenLastCalledWith(
      first.path,
      expect.objectContaining({ userInitiated: true }),
    );
    await ctx.player.play();
    expect(mocks.play).toHaveBeenLastCalledWith({ userInitiated: true });
    await ctx.player.restartCurrentTrack();
    expect(mocks.play).toHaveBeenLastCalledWith({ userInitiated: false });
    await ctx.player.nextTrack(true, false);
    expect(mocks.load).toHaveBeenLastCalledWith(
      second.path,
      expect.objectContaining({ userInitiated: false }),
    );
    await ctx.player.prevTrack();
    expect(mocks.load).toHaveBeenLastCalledWith(
      first.path,
      expect.objectContaining({ userInitiated: true }),
    );
  });
  it("跨源同 id 不复用旧音频，按目标曲目重新加载", async () => {
    const ctx = await boot();
    const local = makeTrack("shared", "本地版本");
    const remote = makeStreamingTrack("shared", "远端版本");
    await prepareCurrent(ctx, local);

    await ctx.player.playFrom([remote], { startIndex: 0 });

    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load.mock.calls[0]?.[0]).toBe(remote.path);
    expect(ctx.media.track?.source).toBe("streaming");
    expect(ctx.media.track?.title).toBe("远端版本");
    expect(ctx.status.state).toBe("playing");
    expect(ctx.queue.queue.value[0]?.source).toBe("streaming");
  });

  it("同源同身份且已在播时复用当前音频，不重复加载", async () => {
    const ctx = await boot();
    const local = makeTrack("same", "当前歌曲");
    await prepareCurrent(ctx, local);

    await ctx.player.playFrom([local], { startIndex: 0 });

    expect(mocks.load).not.toHaveBeenCalled();
    expect(ctx.status.state).toBe("playing");
    expect(ctx.media.track?.id).toBe("same");
  });
});

describe("关键词跳过的有界取消与异步代次", () => {
  it("整队都是关键词歌曲时有界跳过并结束队列，不递归也不加载", async () => {
    const ctx = await boot();
    mocks.settings.preset.skipKeywordsSongs = true;
    mocks.settings.preset.skipTrackKeywords = ["跳过"];
    const tracks = ["s1", "s2", "s3"].map((id) => makeTrack(id, `跳过 ${id}`));

    await ctx.player.playFrom(tracks, { startIndex: 0 });

    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.stop).toHaveBeenCalled();
    expect(ctx.status.state).toBe("stopped");
    expect(ctx.media.track).toBeNull();
  });

  it("混合队列跳过关键词项后加载下一个可播曲目", async () => {
    const ctx = await boot();
    mocks.settings.preset.skipKeywordsSongs = true;
    mocks.settings.preset.skipTrackKeywords = ["跳过"];
    const skipped = makeTrack("s1", "跳过 第一首");
    const valid = makeTrack("ok", "可以播放");

    await ctx.player.playFrom([skipped, valid], { startIndex: 0 });

    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load.mock.calls[0]?.[0]).toBe(valid.path);
    expect(ctx.media.track?.id).toBe("ok");
    expect(ctx.status.playIndex).toBe(1);
    expect(ctx.status.state).toBe("playing");
  });

  it("FM 连续关键词跳过等待下一首时，用户新播放取消旧链", async () => {
    const ctx = await boot();
    mocks.settings.preset.skipKeywordsSongs = true;
    mocks.settings.preset.skipTrackKeywords = ["跳过"];
    const pending = deferred<Track>();
    mocks.fmNext
      .mockResolvedValueOnce(makeTrack("fm-skip-1", "跳过 FM1"))
      .mockReturnValueOnce(pending.promise);
    ctx.status.fmMode = true;

    const oldNext = ctx.player.nextTrack(true);
    await flush();
    expect(mocks.fmNext).toHaveBeenCalledTimes(2);

    const valid = makeTrack("user-new", "用户点的新歌");
    await ctx.player.playFrom([valid], { startIndex: 0 });
    pending.resolve(makeTrack("fm-skip-2", "跳过 FM2"));
    await oldNext;

    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load.mock.calls[0]?.[0]).toBe(valid.path);
    expect(ctx.media.track?.id).toBe("user-new");
    expect(ctx.status.fmMode).toBe(false);
  });

  it("FM 开始请求 await 后用户已新播放，旧响应不抢占", async () => {
    const ctx = await boot();
    const pending = deferred<Track>();
    mocks.fmStart.mockReturnValue(pending.promise);

    const oldPlay = ctx.player.playPersonalFm();
    await flush();
    const valid = makeTrack("user-new", "用户点的新歌");
    await ctx.player.playFrom([valid], { startIndex: 0 });
    pending.resolve(makeTrack("fm-old", "过期 FM"));
    await expect(oldPlay).resolves.toBe(false);

    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load.mock.calls[0]?.[0]).toBe(valid.path);
    expect(ctx.media.track?.id).toBe("user-new");
    expect(ctx.status.fmMode).toBe(false);
  });

  it("FM 下一首 await 后用户已新播放，旧响应不抢占", async () => {
    const ctx = await boot();
    const pending = deferred<Track>();
    mocks.fmNext.mockReturnValue(pending.promise);
    ctx.status.fmMode = true;

    const oldNext = ctx.player.nextTrack(true);
    await flush();
    const valid = makeTrack("user-new", "用户点的新歌");
    await ctx.player.playFrom([valid], { startIndex: 0 });
    pending.resolve(makeTrack("fm-old", "过期 FM 下一首"));
    await oldNext;

    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load.mock.calls[0]?.[0]).toBe(valid.path);
    expect(ctx.media.track?.id).toBe("user-new");
    expect(ctx.status.fmMode).toBe(false);
  });

  it("FM 不喜欢 await 后用户已新播放，旧响应不抢占", async () => {
    const ctx = await boot();
    const pending = deferred<Track>();
    mocks.fmDislike.mockReturnValue(pending.promise);
    ctx.status.fmMode = true;

    const oldDislike = ctx.player.dislikeFmTrack();
    await flush();
    const valid = makeTrack("user-new", "用户点的新歌");
    await ctx.player.playFrom([valid], { startIndex: 0 });
    pending.resolve(makeTrack("fm-old", "过期 FM 不喜欢"));
    await oldDislike;

    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load.mock.calls[0]?.[0]).toBe(valid.path);
    expect(ctx.media.track?.id).toBe("user-new");
    expect(ctx.status.fmMode).toBe(false);
  });
});

describe("原生推进的统一曲尾结算", () => {
  it("定时关闭等待曲尾时，原生自动前进暂停并清理定时状态", async () => {
    const ctx = await boot();
    const current = makeTrack("a", "当前");
    const next = makeTrack("b", "下一首");
    ctx.queue.setQueue([current, next]);
    ctx.status.playIndex = 0;
    ctx.status.state = "playing";
    ctx.playback.setDuration(current.duration ?? 10000);
    ctx.playback.setPlaying(true);
    ctx.media.setTrack(current);
    ctx.autoClose.start(1, true);
    vi.advanceTimersByTime(60_000);
    expect(ctx.autoClose.shouldStopAfterCurrentTrack()).toBe(true);
    mocks.onTrackEnded.mockClear();
    mocks.pause.mockClear();

    await ctx.player.adoptNativeAdvance("b", false, 1, "b");

    // 普通列表被定时关闭停在曲尾时同样要为待恢复的同曲建立暂停统计占位
    expect(mocks.onTrackEnded).toHaveBeenCalledWith(false, true);
    expect(mocks.pause).toHaveBeenCalled();
    expect(ctx.status.state).toBe("paused");
    expect(ctx.status.autoClose.enable).toBe(false);
    expect(ctx.status.playIndex).toBe(1);
    expect(ctx.media.track?.id).toBe("b");
    expect(ctx.status.position).toBe(0);
  });

  it("定时关闭等待曲尾时，原生单曲循环不再重播", async () => {
    const ctx = await boot();
    const current = makeTrack("loop", "循环歌曲");
    ctx.queue.setQueue([current]);
    ctx.status.playIndex = 0;
    ctx.status.state = "playing";
    ctx.status.position = 1000;
    ctx.playback.setCurrentTime(1000, { force: true });
    ctx.media.setTrack(current);
    ctx.autoClose.start(1, true);
    vi.advanceTimersByTime(60_000);
    mocks.onTrackEnded.mockClear();
    mocks.pause.mockClear();

    await ctx.player.adoptNativeAdvance("loop", true);

    // 定时关闭拦下循环时仍要结算上一圈，并为待恢复的同曲建立暂停会话
    expect(mocks.onTrackEnded).toHaveBeenCalledWith(false, true);
    expect(mocks.pause).toHaveBeenCalled();
    expect(ctx.status.state).toBe("paused");
    expect(ctx.status.autoClose.enable).toBe(false);
    expect(ctx.status.position).toBe(1000);
  });

  it("无定时关闭到点时，原生单曲循环仍正常结算并从头播放", async () => {
    const ctx = await boot();
    const current = makeTrack("loop", "循环歌曲");
    ctx.queue.setQueue([current]);
    ctx.status.playIndex = 0;
    ctx.status.state = "playing";
    ctx.playback.setDuration(10000);
    ctx.playback.setPlaying(true);
    ctx.media.setTrack(current);
    ctx.autoClose.start(1, true);
    ctx.autoClose.cancel();
    mocks.onTrackEnded.mockClear();
    mocks.pause.mockClear();

    await ctx.player.adoptNativeAdvance("loop", true);

    expect(mocks.onTrackEnded).toHaveBeenCalledWith(true);
    expect(mocks.pause).not.toHaveBeenCalled();
    expect(ctx.status.state).toBe("playing");
    expect(ctx.status.position).toBe(0);
  });
});

describe("定时关闭运行中停播的结果确认", () => {
  const prepareLoop = async (
    ctx: Awaited<ReturnType<typeof boot>>,
    track: Track,
  ): Promise<void> => {
    ctx.queue.setQueue([track]);
    ctx.status.playIndex = 0;
    ctx.status.state = "playing";
    ctx.status.position = 1000;
    ctx.playback.setCurrentTime(1000, { force: true });
    ctx.media.setTrack(track);
  };

  it("立即停 pause 失败保留到期状态与播放，下次入口重试成功后才清理", async () => {
    const ctx = await boot();
    const track = makeTrack("timer", "计时曲");
    await prepareCurrent(ctx, track);
    mocks.pause.mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true });
    ctx.autoClose.start(1, false);
    vi.advanceTimersByTime(60_000);
    await flush();

    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(ctx.status.autoClose.enable).toBe(true);
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(true);
    expect(ctx.status.state).toBe("playing");
    expect(ctx.player.shouldContinuePlayback()).toBe(true);

    // 到期后不再保留每秒 tick，不能形成无界重试
    vi.advanceTimersByTime(60_000);
    await flush();
    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(ctx.status.autoClose.enable).toBe(true);
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(true);

    await ctx.player.play();

    expect(mocks.pause).toHaveBeenCalledTimes(2);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(ctx.status.state).toBe("paused");
    expect(ctx.status.autoClose.enable).toBe(false);
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(false);
    expect(ctx.player.shouldContinuePlayback()).toBe(false);

    await ctx.player.play();

    expect(mocks.play).toHaveBeenCalledTimes(1);
    expect(ctx.status.state).toBe("playing");
  });

  it("等本曲结束到期后 pause 失败保留标记，下一次曲尾重试成功才清理", async () => {
    const ctx = await boot();
    const track = makeTrack("loop", "循环歌曲");
    await prepareLoop(ctx, track);
    ctx.autoClose.start(1, true);
    vi.advanceTimersByTime(60_000);
    mocks.pause.mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true });

    await ctx.player.adoptNativeAdvance("loop", true);
    await flush();

    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(ctx.status.autoClose.enable).toBe(true);
    expect(ctx.autoClose.shouldStopAfterCurrentTrack()).toBe(true);
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(true);
    expect(ctx.status.state).toBe("playing");
    expect(ctx.status.position).toBe(1000);
    expect(ctx.player.shouldContinuePlayback()).toBe(true);

    vi.advanceTimersByTime(60_000);
    await flush();
    expect(mocks.pause).toHaveBeenCalledTimes(1);

    await ctx.player.adoptNativeAdvance("loop", true);
    await flush();

    expect(mocks.pause).toHaveBeenCalledTimes(2);
    expect(ctx.status.autoClose.enable).toBe(false);
    expect(ctx.autoClose.shouldStopAfterCurrentTrack()).toBe(false);
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(false);
    expect(ctx.status.state).toBe("paused");
    expect(ctx.player.shouldContinuePlayback()).toBe(false);
  });

  it("停播确认返回前重复曲尾共享同一次 pause，不提前清理状态", async () => {
    const ctx = await boot();
    const track = makeTrack("loop", "循环歌曲");
    await prepareLoop(ctx, track);
    ctx.autoClose.start(1, true);
    vi.advanceTimersByTime(60_000);
    const pending = deferred<{ success: boolean }>();
    mocks.pause.mockReturnValue(pending.promise);

    const first = ctx.player.adoptNativeAdvance("loop", true);
    await flush();
    expect(mocks.pause).toHaveBeenCalledTimes(1);

    const second = ctx.player.adoptNativeAdvance("loop", true);
    await flush();
    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(ctx.status.autoClose.enable).toBe(true);
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(true);

    pending.resolve({ success: true });
    await Promise.all([first, second]);
    await flush();

    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(ctx.status.autoClose.enable).toBe(false);
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(false);
    expect(ctx.status.state).toBe("paused");
  });

  it("旧停播确认在途时取消并启动新定时器，旧成功结果不会清掉新倒计时", async () => {
    const ctx = await boot();
    const track = makeTrack("timer", "计时曲");
    await prepareCurrent(ctx, track);
    const pending = deferred<{ success: boolean }>();
    mocks.pause.mockReturnValueOnce(pending.promise);
    ctx.autoClose.start(1, false);
    vi.advanceTimersByTime(60_000);
    await flush();
    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(true);

    ctx.autoClose.cancel();
    ctx.autoClose.start(5, true);
    const newEndTime = ctx.status.autoClose.endTime;

    pending.resolve({ success: true });
    await flush();

    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(ctx.status.autoClose.enable).toBe(true);
    expect(ctx.status.autoClose.endTime).toBe(newEndTime);
    expect(ctx.status.autoClose.duration).toBe(5);
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(false);

    vi.advanceTimersByTime(1000);
    await flush();
    expect(ctx.status.autoClose.enable).toBe(true);
    expect(ctx.status.autoClose.remainTime).toBeLessThan(300);
  });
});

describe("队列重复 occurrence 插入", () => {
  const ctxA: PlaybackContext = {
    provider: "netease",
    originId: "playlist-a",
    originType: "playlist",
    originName: "歌单 A",
  };
  const ctxB: PlaybackContext = {
    provider: "netease",
    originId: "playlist-b",
    originType: "playlist",
    originName: "歌单 B",
  };

  it("插入去重区分身份与上下文，不误伤重复歌曲的其他 occurrence", async () => {
    const ctx = await boot();
    const first = makeTrack("dup", "D1");
    const second = makeTrack("dup", "D2");
    const other = makeTrack("other");
    ctx.queue.setQueue([first, second, other], ctxA);
    ctx.queue.updateQueueItem(1, second, ctxB);

    const updated = { ...second, title: "D2 updated" };
    expect(ctx.player.insertToQueue(updated, 2, ctxB)).toBe(2);
    expect(ctx.queue.queueEntries.value.map((item) => item.track.title)).toEqual([
      "D1",
      "other",
      "D2 updated",
    ]);
    expect(ctx.queue.queueEntries.value[0]?.track.title).toBe("D1");
    expect(ctx.queue.queueEntries.value[0]?.context).toEqual(ctxA);
    expect(ctx.queue.queueEntries.value[2]?.context).toEqual(ctxB);

    expect(ctx.player.insertToQueue(makeTrack("dup", "D3"), 99)).toBe(3);
    expect(ctx.queue.queueEntries.value.map((item) => item.track.title)).toEqual([
      "D1",
      "other",
      "D2 updated",
      "D3",
    ]);

    ctx.queue.setQueue([makeTrack("local-only", "Local")], ctxA);
    expect(
      ctx.player.insertManyToQueue(
        [
          makeTrack("local-only", "Local duplicate"),
          makeStreamingTrack("local-only", "Remote same id"),
        ],
        "end",
      ),
    ).toBe(1);
    expect(ctx.queue.queueEntries.value.map((item) => item.track.title)).toEqual([
      "Local",
      "Remote same id",
    ]);
    expect(
      ctx.player.insertManyToQueue(
        [makeStreamingTrack("local-only", "Skip"), makeStreamingTrack("local-only", "Skip")],
        "end",
      ),
    ).toBe(0);
    expect(ctx.queue.queueEntries.value).toHaveLength(2);
  });
});

describe("播放器生命周期清理与定时关闭恢复", () => {
  it("init 安装并恢复订阅，dispose 解绑全部监听且可重新初始化", async () => {
    const ctx = await boot();
    ctx.autoClose.start(1, true);
    ctx.autoClose.suspend();
    expect(ctx.autoClose.shouldStopAfterCurrentTrack()).toBe(false);

    await ctx.player.initPlayer();

    expect(mocks.onEvent).toHaveBeenCalledTimes(1);
    expect(mocks.installPlayStats).toHaveBeenCalledTimes(1);
    expect(mocks.disposePlayStats).toHaveBeenCalledTimes(1);
    expect(mocks.onLyricOffsetChange).toHaveBeenCalledTimes(1);
    expect(mocks.syncLikeState).toHaveBeenLastCalledWith(false);
    expect(mocks.syncQueueIndex).toHaveBeenCalledWith(-1);
    expect(ctx.status.lyricOffsetMs).toBe(150);
    mocks.lyricOffsetListener?.({ offsetMs: 320 });
    expect(ctx.status.lyricOffsetMs).toBe(320);

    mocks.favoriteLiked!.value = true;
    await nextTick();
    expect(mocks.syncLikeState).toHaveBeenLastCalledWith(true);

    vi.advanceTimersByTime(60_000);
    expect(ctx.autoClose.shouldStopAfterCurrentTrack()).toBe(true);

    ctx.player.disposePlayer();

    expect(mocks.disposePlayStats).toHaveBeenCalledTimes(2);
    expect(mocks.disposeNextTrackPreload).toHaveBeenCalledTimes(1);
    expect(mocks.onLyricOffsetUnsub).toHaveBeenCalledTimes(1);
    expect(mocks.onEventUnsub).toHaveBeenCalledTimes(1);
    expect(mocks.syncQueueIndex).toHaveBeenLastCalledWith(-1);
    expect(ctx.autoClose.shouldStopAfterCurrentTrack()).toBe(false);

    mocks.syncLikeState.mockClear();
    mocks.favoriteLiked!.value = false;
    await nextTick();
    expect(mocks.syncLikeState).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    expect(ctx.autoClose.shouldStopAfterCurrentTrack()).toBe(false);

    await ctx.player.initPlayer();
    expect(mocks.onEvent).toHaveBeenCalledTimes(2);
  });
});

describe("冷启动到期立即停的事实保留", () => {
  const expireOnClose = (ctx: Awaited<ReturnType<typeof boot>>) => {
    ctx.status.autoClose.enable = true;
    ctx.status.autoClose.duration = 5;
    ctx.status.autoClose.waitSongEnd = false;
    ctx.status.autoClose.endTime = Date.now() - 1000;
    ctx.autoClose.restore();
  };

  it("自动播放撞上到期立即停时不装载，首次手动播放仍先停播再正常恢复", async () => {
    const ctx = await boot();
    const track = makeTrack("cold-auto", "上次歌曲");
    ctx.queue.setQueue([track]);
    ctx.status.playIndex = 0;
    ctx.status.position = 1500;
    ctx.media.setTrack(track);
    mocks.settings.system.player.autoPlay = true;
    expireOnClose(ctx);

    await ctx.player.restoreLastTrack();

    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(ctx.status.state).toBe("paused");
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(false);
    expect(ctx.status.autoClose.enable).toBe(false);

    await ctx.player.play();

    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load.mock.calls[0]?.[0]).toBe(track.path);
    expect(ctx.status.state).toBe("playing");
    expect(ctx.status.autoClose.enable).toBe(false);
  });

  it("不自动播放时到期事实保留到首次手动播放，消费后再次播放正常", async () => {
    const ctx = await boot();
    const track = makeTrack("cold-manual", "上次歌曲");
    ctx.queue.setQueue([track]);
    ctx.status.playIndex = 0;
    ctx.media.setTrack(track);
    mocks.settings.system.player.autoPlay = false;
    expireOnClose(ctx);

    await ctx.player.restoreLastTrack();

    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.play).not.toHaveBeenCalled();
    expect(ctx.status.state).toBe("paused");
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(true);

    await ctx.player.play();

    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(mocks.play).not.toHaveBeenCalled();
    expect(ctx.status.state).toBe("paused");
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(false);
    expect(ctx.status.autoClose.enable).toBe(false);

    await ctx.player.play();

    expect(mocks.play).toHaveBeenCalledTimes(1);
    expect(ctx.status.state).toBe("playing");
  });

  it("冷启动没有待播曲目时保留到期事实，新增曲目首次播放先被拦截", async () => {
    const ctx = await boot();
    mocks.settings.system.player.autoPlay = true;
    expireOnClose(ctx);

    await ctx.player.restoreLastTrack();

    expect(ctx.status.state).toBe("idle");
    expect(mocks.pause).not.toHaveBeenCalled();
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(true);

    const track = makeTrack("cold-added", "新歌曲");
    ctx.queue.setQueue([track]);
    ctx.status.playIndex = 0;

    await ctx.player.play();

    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(ctx.status.state).toBe("paused");
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(false);

    await ctx.player.play();

    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load.mock.calls[0]?.[0]).toBe(track.path);
    expect(ctx.status.state).toBe("playing");
  });

  it("接管仍在发声的原生会话时暂停失败会保留事实，下一次入口重试落地", async () => {
    const ctx = await boot();
    const track = makeTrack("adopted", "原生歌曲");
    ctx.queue.setQueue([track]);
    ctx.status.playIndex = 0;
    ctx.status.position = 1200;
    ctx.media.setTrack(track);
    Object.assign(window.api.player, {
      adoptNativeSession: vi.fn(async () => ({
        state: "playing" as const,
        position: 1200,
        duration: 10000,
        volume: 1,
        speed: 1,
        isFinished: false,
      })),
    });
    expireOnClose(ctx);
    mocks.pause.mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true });

    await ctx.player.restoreLastTrack();

    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(ctx.status.state).toBe("playing");
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(true);
    expect(ctx.status.autoClose.enable).toBe(true);

    await ctx.player.play();

    expect(mocks.pause).toHaveBeenCalledTimes(2);
    expect(ctx.status.state).toBe("paused");
    expect(ctx.autoClose.hasPendingExpiredStop()).toBe(false);
    expect(ctx.status.autoClose.enable).toBe(false);
    expect(mocks.load).not.toHaveBeenCalled();
  });
});

describe("重载当前曲目作废在途异步请求", () => {
  it("重载后迟到的 FM 开始响应不抢占当前播放", async () => {
    const ctx = await boot();
    const track = makeStreamingTrack("reload-track", "在线歌曲");
    await prepareCurrent(ctx, track);
    const pending = deferred<Track>();
    mocks.fmStart.mockReturnValue(pending.promise);

    const oldFm = ctx.player.playPersonalFm();
    await flush();
    await expect(ctx.player.reloadCurrentTrack(false, 2000)).resolves.toBe(true);
    pending.resolve(makeTrack("fm-stale", "过期 FM"));
    await expect(oldFm).resolves.toBe(false);

    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load.mock.calls[0]?.[0]).toBe(track.path);
    expect(ctx.media.track?.id).toBe("reload-track");
    expect(ctx.status.fmMode).toBe(false);
  });
});
