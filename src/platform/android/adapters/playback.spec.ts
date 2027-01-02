import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { ErrorCode } from "@shared/types/errors";
import type { Track } from "@shared/types/player";

/** 流媒体解析函数返回的真实地址与鉴权头 */
const resolvedSource = {
  url: "https://media.test/track.mp3",
  headers: { Authorization: "MediaBrowser Token=abc" },
  mediaSourceId: "ms-1",
  sessionId: "session-1",
};

/** 原生侧推送的事件处理器，接管用例要靠它验证会话令牌是否被认下 */
const nativeHandlers = new Map<string, (payload: unknown) => void>();

/** 上报事件里本用例关心的字段 */
interface ReportedEvent {
  event: string;
  reason?: string;
  paused: boolean;
  positionMs?: number;
}

const resolveStreamingPlaybackSource = vi.fn(async () => resolvedSource);
const reportStreamingPlayback = vi.fn(async (_source: string, _report: ReportedEvent) => undefined);

/** 可由新音频用例修改的原生回传快照 */
const nativeAudioStatus = {
  playbackSpeed: 1,
  effectivePitch: 1,
  pitchSemitones: 0,
  pitchSync: true,
  equalizerRequested: false,
  equalizerActive: false,
  equalizerBands: [] as number[],
  equalizerPreamp: 0,
  equalizerCapabilities: undefined as
    | {
        bandCount: number;
        minGainDb: number;
        maxGainDb: number;
        preampMinDb: number;
        preampMaxDb: number;
        centerFrequenciesHz: number[];
      }
    | undefined,
};

vi.mock("./streaming", () => ({
  resolveStreamingPlaybackSource: () => resolveStreamingPlaybackSource(),
  reportStreamingPlayback: (source: string, report: ReportedEvent) =>
    reportStreamingPlayback(source, report),
}));

const playerPlugin = {
  load: vi.fn(async (options: { token: string; autoPlay?: boolean }) => ({
    state: options.autoPlay === false ? "paused" : "playing",
    duration: 180_000,
    sampleRate: 44_100,
    token: options.token,
    format: "mp3",
  })),
  seek: vi.fn(async () => undefined),
  play: vi.fn(async () => undefined),
  pause: vi.fn(async () => undefined),
  stop: vi.fn(async () => undefined),
  extractMetadata: vi.fn(async () => null),
  updateNowPlaying: vi.fn(async (_payload: Record<string, unknown>) => undefined),
  setNotificationLyricTimeline: vi.fn(async (_payload: Record<string, unknown>) => undefined),
  drainLikeChanges: vi.fn(async () => ({})),
  drainFavoriteChanges: vi.fn(async () => ({ changes: [] })),
  ackFavoriteChanges: vi.fn(async () => undefined),
  rejectFavoriteChanges: vi.fn(async () => ({})),
  acknowledgeError: vi.fn(async () => undefined),
  nativeAppendedTracks: vi.fn<
    () => Promise<{
      revision: number;
      pendingCount?: number;
      tracks: Record<string, unknown>[];
    }>
  >(async () => ({ revision: 0, tracks: [] })),
  ackNativeQueueDelta: vi.fn(async () => ({ acked: 0, revision: 0, pendingCount: 0 })),
  setEqualizer: vi.fn(async (settings: { enabled: boolean; bands: number[]; preamp: number }) => {
    nativeAudioStatus.equalizerRequested = settings.enabled;
    nativeAudioStatus.equalizerActive = settings.enabled && settings.bands.length > 0;
    nativeAudioStatus.equalizerBands = settings.enabled ? settings.bands.slice(0, 3) : [];
    nativeAudioStatus.equalizerPreamp = settings.preamp;
    nativeAudioStatus.equalizerCapabilities = {
      bandCount: 3,
      minGainDb: -10,
      maxGainDb: 10,
      preampMinDb: 0,
      preampMaxDb: 12,
      centerFrequenciesHz: [100, 1000, 8000],
    };
    return { ...nativeAudioStatus, state: "playing" };
  }),
  setPlaybackParameters: vi.fn(
    async (options: { speed: number; semitones: number; pitchSync: boolean }) => {
      nativeAudioStatus.playbackSpeed = options.speed;
      nativeAudioStatus.pitchSemitones = options.semitones;
      nativeAudioStatus.pitchSync = options.pitchSync;
      nativeAudioStatus.effectivePitch = options.pitchSync
        ? 2 ** (options.semitones / 12)
        : options.speed;
      return { ...nativeAudioStatus, state: "playing" };
    },
  ),
  getStatus: vi.fn(async (): Promise<Record<string, unknown>> => ({
    state: "playing",
    position: 0,
    duration: 180_000,
    volume: 1,
    token: "1",
    ...nativeAudioStatus,
  })),
};

vi.mock("../plugins/player", () => ({
  playerPlugin,
  onPlayerEvent: (name: string, handler: (payload: unknown) => void) => {
    nativeHandlers.set(name, handler);
    return () => undefined;
  },
}));

vi.mock("../plugins/http", () => ({
  httpPlugin: { request: vi.fn(), clearCookies: vi.fn() },
}));

vi.mock("@/stores/library", () => ({
  useLibraryStore: () => ({
    setLiked: vi.fn(),
    isLiked: vi.fn(() => false),
    mergeNativeLikeChanges: vi.fn(async () => undefined),
  }),
}));

// 原生预置下一项依赖完整 store（settings/status/media），单测里只关心适配器接线
vi.mock("./nativeNextItem", () => ({
  armNativeNextItem: vi.fn(),
  clearNativeNextItem: vi.fn(),
  installNativeNextItemWatchers: vi.fn(),
}));

/**
 * 取一份干净的播放 API
 *
 * 适配器把当前流媒体会话保存在模块作用域，测试之间必须重置模块否则会串味
 * @returns 新建的PlayerApi
 */
const createApi = async () => {
  vi.resetModules();
  const { createPlayerApi } = await import("./playback");
  return createPlayerApi();
};

/** 把原生音频快照还原为默认值，避免用例相互干扰 */
const resetNativeAudioStatus = () => {
  Object.assign(nativeAudioStatus, {
    playbackSpeed: 1,
    effectivePitch: 1,
    pitchSemitones: 0,
    pitchSync: true,
    equalizerRequested: false,
    equalizerActive: false,
    equalizerBands: [],
    equalizerPreamp: 0,
    equalizerCapabilities: undefined,
  });
  playerPlugin.getStatus.mockImplementation(async () => ({
    state: "playing",
    position: 0,
    duration: 180_000,
    volume: 1,
    token: "1",
    ...nativeAudioStatus,
  }));
};

describe("Android 播放适配器的流媒体接线", () => {
  it("自动换源保留原生暂停状态，只有明确点播传递用户授权", async () => {
    const api = await createApi();
    playerPlugin.load.mockResolvedValueOnce({
      state: "paused",
      duration: 180_000,
      sampleRate: 44_100,
      token: "1",
      format: "mp3",
    });
    const automatic = await api.load("streaming://server-a/track-1", { autoPlay: true });
    expect(playerPlugin.load).toHaveBeenLastCalledWith(
      expect.objectContaining({ userInitiated: false }),
    );
    expect(automatic.data?.playback?.state).toBe("paused");
    expect(reportStreamingPlayback).toHaveBeenCalledWith(
      "streaming://server-a/track-1",
      expect.objectContaining({ event: "start", paused: true }),
    );
    await api.load("streaming://server-a/track-1", { autoPlay: true, userInitiated: true });
    expect(playerPlugin.load).toHaveBeenLastCalledWith(
      expect.objectContaining({ userInitiated: true }),
    );
    await api.play();
    expect(playerPlugin.play).toHaveBeenLastCalledWith({ userInitiated: false });
    await api.play({ userInitiated: true });
    expect(playerPlugin.play).toHaveBeenLastCalledWith({ userInitiated: true });
  });
  beforeEach(() => {
    // 适配器会读写队列与状态 store，每个用例都给一份干净的 Pinia
    setActivePinia(createPinia());
    vi.clearAllMocks();
    resolveStreamingPlaybackSource.mockResolvedValue(resolvedSource);
    resetNativeAudioStatus();
  });

  it("装载前把 streaming:// 换成真实地址并透传鉴权头", async () => {
    const api = await createApi();
    const result = await api.load("streaming://server-a/track-1", { autoPlay: false });

    expect(result.success).toBe(true);
    expect(resolveStreamingPlaybackSource).toHaveBeenCalledOnce();
    expect(playerPlugin.load).toHaveBeenCalledWith(
      expect.objectContaining({
        url: resolvedSource.url,
        headers: resolvedSource.headers,
        autoPlay: false,
      }),
    );
    expect(reportStreamingPlayback).toHaveBeenCalledWith(
      "streaming://server-a/track-1",
      expect.objectContaining({
        event: "start",
        sessionId: "session-1",
        mediaSourceId: "ms-1",
        paused: true,
      }),
    );
  });

  it("暂停、恢复与停止各自上报对应事件", async () => {
    const api = await createApi();
    await api.load("streaming://server-a/track-1", { autoPlay: true });
    await api.pause();
    await api.play();
    await api.stop();

    const events = reportStreamingPlayback.mock.calls.map((call) => {
      const report = call[1];
      return `${report.event}:${report.reason ?? "-"}:${report.paused}`;
    });
    expect(events).toEqual([
      "start:-:false",
      "progress:Pause:true",
      "progress:Unpause:false",
      "stop:-:true",
    ]);
  });

  it("解析失败时不装载原生播放器并返回失败", async () => {
    resolveStreamingPlaybackSource.mockRejectedValue(new Error("流媒体账号或地址已更新"));
    const api = await createApi();
    const result = await api.load("streaming://server-a/track-1");

    expect(result.success).toBe(false);
    expect(result.success === false ? result.error : "").toBe("流媒体账号或地址已更新");
    expect(playerPlugin.load).not.toHaveBeenCalled();
  });

  it("旧装载的流媒体解析迟到时，不启动旧会话也不改新会话的归属", async () => {
    let finishOlder: ((value: typeof resolvedSource) => void) | undefined;
    const olderResolve = new Promise<typeof resolvedSource>((resolve) => {
      finishOlder = resolve;
    });
    resolveStreamingPlaybackSource
      .mockImplementationOnce(() => olderResolve)
      .mockResolvedValueOnce({ ...resolvedSource, sessionId: "session-new" });
    const api = await createApi();

    const older = api.load("streaming://server-a/old", { autoPlay: false });
    await vi.waitFor(() => expect(resolveStreamingPlaybackSource).toHaveBeenCalledTimes(1));
    const newer = await api.load("streaming://server-a/new", { autoPlay: false });
    expect(newer.success).toBe(true);
    finishOlder?.(resolvedSource);

    await expect(older).resolves.toMatchObject({
      success: false,
      error: ErrorCode.LOAD_SUPERSEDED,
    });
    expect(playerPlugin.load).toHaveBeenCalledOnce();
    expect(reportStreamingPlayback).toHaveBeenCalledOnce();
    expect(reportStreamingPlayback).toHaveBeenCalledWith(
      "streaming://server-a/new",
      expect.objectContaining({ event: "start", sessionId: "session-new" }),
    );
  });

  it("原生装载返回前被新装载取代时，旧结果不启用旧会话", async () => {
    let finishLoad:
      | ((value: {
          state: string;
          duration: number;
          sampleRate: number;
          token: string;
          format: string;
        }) => void)
      | undefined;
    const olderLoad = new Promise<{
      state: string;
      duration: number;
      sampleRate: number;
      token: string;
      format: string;
    }>((resolve) => {
      finishLoad = resolve;
    });
    playerPlugin.load.mockImplementationOnce(() => olderLoad);
    const api = await createApi();

    const older = api.load("streaming://server-a/old", { autoPlay: false });
    await vi.waitFor(() => expect(playerPlugin.load).toHaveBeenCalledTimes(1));
    const newer = await api.load("streaming://server-a/new", { autoPlay: false });
    expect(newer.success).toBe(true);
    finishLoad?.({
      state: "paused",
      duration: 180_000,
      sampleRate: 44_100,
      token: "old",
      format: "mp3",
    });

    await expect(older).resolves.toMatchObject({
      success: false,
      error: ErrorCode.LOAD_SUPERSEDED,
    });
    await api.stop();
    const events = reportStreamingPlayback.mock.calls.map(([source, report]) => ({
      source,
      event: report.event,
    }));
    expect(events).toEqual([
      { source: "streaming://server-a/new", event: "start" },
      { source: "streaming://server-a/new", event: "stop" },
    ]);
  });

  it("本地文件不触发流媒体解析", async () => {
    const api = await createApi();
    await api.load("/storage/emulated/0/Music/a.flac");

    expect(resolveStreamingPlaybackSource).not.toHaveBeenCalled();
    expect(reportStreamingPlayback).not.toHaveBeenCalled();
    expect(playerPlugin.load).toHaveBeenCalledWith(
      expect.objectContaining({ url: "file:///storage/emulated/0/Music/a.flac" }),
    );
  });

  it("加载歌曲缓存 _capacitor_file_ 地址时直接传入原生 file:// URI", async () => {
    const api = await createApi();
    await api.load("https://localhost/_capacitor_file_/data/user/0/cache/songs/song-1 #2.mp3");

    expect(playerPlugin.load).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "file:///data/user/0/cache/songs/song-1%20%232.mp3",
      }),
    );
  });

  it("在线曲目推送锁屏信息时不把空封面路径写成有效文件路径", async () => {
    vi.useFakeTimers();
    try {
      const { createNowPlayingApi } = await import("./playback");
      const api = createNowPlayingApi();
      const track: Track = {
        id: "online-track",
        title: "在线曲目",
        source: "netease",
        artists: [{ name: "歌手" }],
        duration: 180_000,
        cover: "https://cover.test/track.jpg",
      };
      api.update({ track, lyric: [], source: {} as never });
      await vi.advanceTimersByTimeAsync(300);

      expect(playerPlugin.updateNowPlaying).toHaveBeenCalledWith(
        expect.objectContaining({
          coverPath: null,
          coverUrl: "https://cover.test/track.jpg",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("原生播放失败归类", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    resetNativeAudioStatus();
  });

  it.each([401, 403, 410])("音源返回 HTTP %s 时保留状态码供核心重新取址", async (httpStatus) => {
    playerPlugin.load.mockRejectedValueOnce(
      new Error(`[HttpStatus:${httpStatus}] ERROR_CODE_IO_BAD_HTTP_STATUS: Source error`),
    );
    const api = await createApi();
    const result = await api.load("https://m/dead.mp3");

    expect(result).toEqual({ success: false, error: ErrorCode.MEDIA_URL_REJECTED, httpStatus });
  });

  it("中文载入超时归类为 NETWORK_TIMEOUT 而非通用 PLAYBACK_FAILED", async () => {
    playerPlugin.load.mockRejectedValueOnce(new Error("载入超时"));
    const api = await createApi();
    const result = await api.load("https://m/slow.mp3");

    expect(result.success).toBe(false);
    expect(result.success === false ? result.error : "").toBe(ErrorCode.NETWORK_TIMEOUT);
    expect(result).not.toHaveProperty("httpStatus");
  });

  it("HTTP 410 归类为直链失效，ExoPlayer 网络断流归类为 NETWORK_ERROR", async () => {
    const api = await createApi();
    await api.load("https://m/song.mp3");
    const errors: unknown[] = [];
    api.onEvent((event) => {
      if (event.type === "sourceError") errors.push(event.data);
    });

    nativeHandlers.get("error")?.({
      message: "[HttpStatus:410] ERROR_CODE_IO_BAD_HTTP_STATUS: Gone",
      httpStatus: 410,
      position: 54_321,
      token: "1",
    });
    nativeHandlers.get("error")?.({
      message: "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED: Connection reset",
      position: 61_000,
      token: "1",
    });

    expect(errors).toEqual([
      expect.objectContaining({
        error: ErrorCode.MEDIA_URL_REJECTED,
        httpStatus: 410,
        position: 54_321,
      }),
      expect.objectContaining({
        error: ErrorCode.NETWORK_ERROR,
        position: 61_000,
      }),
    ]);
  });

  it("收到原生 error 事件时立即确认接管，取消原生兜底跳下一首倒计时", async () => {
    const api = await createApi();
    await api.load("https://m/song.mp3");

    nativeHandlers.get("error")?.({
      message: "[HttpStatus:410] ERROR_CODE_IO_BAD_HTTP_STATUS: Gone",
      httpStatus: 410,
      position: 54_321,
      token: "1",
    });

    expect(playerPlugin.acknowledgeError).toHaveBeenCalledWith({ token: "1" });
  });

  it("后台冻结漏收 error 事件时，回前台对账从快照 lastError 补发一次 sourceError", async () => {
    const api = await createApi();
    await api.load("https://m/song.mp3");
    const errors: unknown[] = [];
    api.onEvent((event) => {
      if (event.type === "sourceError") errors.push(event.data);
    });

    playerPlugin.getStatus.mockResolvedValue({
      state: "idle",
      position: 0,
      duration: 180_000,
      volume: 1,
      token: "1",
      lastError: {
        message: "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED: Socket closed",
        position: 48_000,
        token: "1",
      },
    });

    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    // 同一报错再次回前台不重复补发
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(errors).toEqual([
      expect.objectContaining({
        error: ErrorCode.NETWORK_ERROR,
        position: 48_000,
      }),
    ]);
  });
});

describe("页面重建后接管原生会话", () => {
  beforeEach(() => {
    nativeHandlers.clear();
    vi.clearAllMocks();
    resetNativeAudioStatus();
    vi.stubGlobal("api", {
      player: {
        drainNativeLikeChanges: vi.fn(async () => undefined),
        replayNativeFavoriteChanges: vi.fn(async () => undefined),
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * 重置模块后取一份新的播放 API，并装好队列与 Pinia
   *
   * 适配器把会话保存在模块作用域，接管用例必须拿到重置后的实例；
   * 队列与 store 模块也要在同一轮里导入，否则读到的是重置前的空队列
   * @param items - 队列内容
   * @returns 重建后的播放 API
   */
  const createAdoptApi = async (items: Track[]) => {
    vi.resetModules();
    const { createPinia: create, setActivePinia: activate } = await import("pinia");
    activate(create());
    const { setQueue } = await import("@/stores/queue");
    setQueue(items);
    const { createPlayerApi } = await import("./playback");
    return createPlayerApi();
  };

  const queueTrack: Track = {
    id: "track-1",
    title: "第一首",
    source: "netease",
    artists: [{ name: "测试歌手" }],
    duration: 200_000,
  };

  it("原生仍在播放时接管状态，不停止也不重新装载，并认下会话令牌", async () => {
    playerPlugin.getStatus.mockResolvedValueOnce({
      state: "playing",
      position: 32_000,
      duration: 200_000,
      volume: 1,
      token: "9",
      currentMediaId: queueTrack.id,
    });
    const api = await createAdoptApi([queueTrack]);
    const positions: unknown[] = [];
    api.onEvent((event) => {
      if (event.type === "position") positions.push(event.data);
    });

    const adopted = await api.adoptNativeSession?.();

    expect(adopted).toMatchObject({ state: "playing", position: 32_000, duration: 200_000 });
    expect(playerPlugin.stop).not.toHaveBeenCalled();
    expect(playerPlugin.load).not.toHaveBeenCalled();
    // 接管后同一会话的进度推送必须被采纳，否则界面的进度条会冻在重建前的位置
    nativeHandlers.get("position")?.({ position: 45_000, duration: 200_000, token: "9" });
    expect(positions).toEqual([{ position: 45_000, duration: 200_000 }]);
  });

  it("原生后台切歌时先按旧进度结束流媒体会话", async () => {
    reportStreamingPlayback.mockClear();
    playerPlugin.load.mockClear();
    const second: Track = { ...queueTrack, id: "track-2", title: "第二首" };
    const api = await createAdoptApi([queueTrack, second]);
    await api.load("streaming://server-a/track-1", { autoPlay: true });
    const loadedToken = playerPlugin.load.mock.calls[0][0].token;
    nativeHandlers.get("position")?.({
      position: 42_500,
      duration: 200_000,
      token: loadedToken,
    });
    const { getPlaybackOccurrenceSnapshot } = await import("./playbackOccurrence");
    const nextKey = getPlaybackOccurrenceSnapshot().keys[1];
    playerPlugin.getStatus.mockResolvedValueOnce({
      state: "playing",
      position: 300,
      duration: 200_000,
      volume: 1,
      token: nextKey,
      currentMediaId: nextKey,
      queueIndex: 1,
      currentTrackId: second.id,
      itemKey: second.id,
    });

    nativeHandlers.get("trackAdvanced")?.({
      mediaId: nextKey,
      reason: "auto",
      itemKey: second.id,
      trackId: second.id,
      queueIndex: 1,
    });

    await vi.waitFor(() => expect(reportStreamingPlayback).toHaveBeenCalledTimes(2));
    expect(reportStreamingPlayback.mock.calls.at(-1)?.[1]).toMatchObject({
      event: "stop",
      paused: true,
      positionMs: 42_500,
    });
  });

  it("原生没有媒体项时放弃接管，交给渲染层冷启动", async () => {
    playerPlugin.getStatus.mockResolvedValueOnce({
      state: "idle",
      position: 0,
      duration: 0,
      volume: 1,
      token: "",
    });
    const api = await createAdoptApi([queueTrack]);

    await expect(api.adoptNativeSession?.()).resolves.toBeNull();
    expect(playerPlugin.load).not.toHaveBeenCalled();
    expect(playerPlugin.stop).not.toHaveBeenCalled();
  });

  it("暂停后按淡出时长回读原生状态，界面不会停在本地乐观的暂停上", async () => {
    vi.useFakeTimers();
    try {
      playerPlugin.getStatus.mockResolvedValueOnce({
        state: "playing",
        position: 32_000,
        duration: 200_000,
        volume: 1,
        token: "9",
        currentMediaId: queueTrack.id,
      });
      const api = await createAdoptApi([queueTrack]);
      const states: unknown[] = [];
      api.onEvent((event) => {
        if (event.type === "status") states.push(event.data.state);
      });
      await api.adoptNativeSession?.();

      // 原生暂停要等淡出走完，这期间快照仍是 playing，回读必须晚于淡出
      playerPlugin.getStatus.mockResolvedValue({
        state: "paused",
        position: 33_000,
        duration: 200_000,
        volume: 1,
        token: "9",
        currentMediaId: queueTrack.id,
      });
      await api.pause();
      await vi.advanceTimersByTimeAsync(300);

      expect(playerPlugin.getStatus).toHaveBeenCalledTimes(2);
      expect(states[states.length - 1]).toBe("paused");
    } finally {
      vi.useRealTimers();
    }
  });

  it("后台原生自动切歌后又在新曲断流，回前台对账先补切歌再补发一次新曲 sourceError", async () => {
    const nextTrack: Track = {
      ...queueTrack,
      id: "track-2",
      title: "Second Song",
      duration: 210_000,
    };
    const api = await createAdoptApi([queueTrack, nextTrack]);
    await api.load("https://m/song-1.mp3", { meta: queueTrack });
    const { getPlaybackOccurrenceSnapshot } = await import("./playbackOccurrence");
    const nextKey = getPlaybackOccurrenceSnapshot().keys[1];

    const events: unknown[] = [];
    api.onEvent((event) => {
      if (event.type === "trackAdvanced" || event.type === "sourceError") events.push(event);
    });

    // 原生侧已自动切到 nextKey 并在后台断流停在 idle
    playerPlugin.getStatus.mockResolvedValue({
      state: "idle",
      position: 0,
      duration: 210_000,
      volume: 1,
      token: nextKey,
      currentMediaId: nextKey,
      queueIndex: 1,
      currentTrackId: nextTrack.id,
      itemKey: nextTrack.id,
      lastError: {
        message: "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED: Connection reset",
        position: 12_000,
        token: nextKey,
      },
    });

    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(events).toHaveLength(2));
    // 再次回前台对账同一 lastError 不能重复补发 sourceError
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events).toEqual([
      expect.objectContaining({
        type: "trackAdvanced",
        data: expect.objectContaining({
          mediaId: nextKey,
          repeat: false,
          queueIndex: 1,
          trackId: "track-2",
        }),
      }),
      expect.objectContaining({
        type: "sourceError",
        data: expect.objectContaining({
          error: ErrorCode.NETWORK_ERROR,
          position: 12_000,
        }),
      }),
    ]);
  });

  it("原生 stateChanged 携带报错退回 idle 时标记 terminal，networkAvailable 桥接 online 并对账", async () => {
    const api = await createAdoptApi([queueTrack]);
    await api.load("https://m/song-1.mp3", { meta: queueTrack });

    const statuses: Array<{ state: string; terminal?: boolean }> = [];
    api.onEvent((event) => {
      if (event.type === "status") {
        statuses.push({ state: event.data.state, terminal: event.terminal });
      }
    });

    nativeHandlers.get("stateChanged")?.({
      state: "idle",
      position: 10_000,
      duration: 200_000,
      volume: 1,
      token: "1",
      lastError: {
        message: "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED",
        position: 10_000,
        token: "1",
      },
    });
    expect(statuses[statuses.length - 1]).toEqual({ state: "idle", terminal: true });

    let onlineFired = 0;
    const onOnline = () => {
      onlineFired += 1;
    };
    window.addEventListener("online", onOnline);
    try {
      playerPlugin.getStatus.mockResolvedValueOnce({
        state: "playing",
        position: 10_500,
        duration: 200_000,
        volume: 1,
        token: "1",
        currentMediaId: "1",
      });
      nativeHandlers.get("networkAvailable")?.({ source: "onAvailable" });
      await vi.waitFor(() => expect(playerPlugin.getStatus).toHaveBeenCalled());
      expect(onlineFired).toBe(1);
    } finally {
      window.removeEventListener("online", onOnline);
    }
  });

  it("回前台对账遇到 loadTrack 进行中（trackLoading=true）或快照在途代次已变时，不得回滚取消新曲", async () => {
    const nextTrack: Track = {
      ...queueTrack,
      id: "track-2",
      title: "Second Song",
      duration: 210_000,
    };
    const api = await createAdoptApi([queueTrack, nextTrack]);
    const { useStatusStore } = await import("@/stores/status");
    const status = useStatusStore();
    await api.load("https://m/song-1.mp3", { meta: queueTrack });

    const events: unknown[] = [];
    api.onEvent((event) => {
      if (event.type === "trackAdvanced" || event.type === "ended" || event.type === "status") {
        events.push(event);
      }
    });

    // 场景 1：getStatus 发起前核心层已进入 trackLoading，直接跳过对账
    status.trackLoading = true;
    playerPlugin.getStatus.mockClear();
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(playerPlugin.getStatus).not.toHaveBeenCalled();

    // 场景 2：getStatus 在途时核心层切入 trackLoading，返回旧曲 stopped 快照必须被丢弃
    status.trackLoading = false;
    playerPlugin.getStatus.mockClear();
    let resolveStatus!: (value: Record<string, unknown>) => void;
    playerPlugin.getStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    );
    document.dispatchEvent(new Event("visibilitychange"));
    expect(playerPlugin.getStatus).toHaveBeenCalled();

    status.trackLoading = true;
    resolveStatus({
      state: "stopped",
      position: 200_000,
      duration: 200_000,
      volume: 1,
      token: "1",
      currentMediaId: "1",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual([]);

    // 场景 3：getStatus 在途时已发起新曲装载（generation/activeToken/metaId 变化），迟到旧快照同样不得回滚
    status.trackLoading = false;
    playerPlugin.getStatus.mockClear();
    playerPlugin.getStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    );
    document.dispatchEvent(new Event("visibilitychange"));
    expect(playerPlugin.getStatus).toHaveBeenCalled();

    await api.load("https://m/song-2.mp3", { meta: nextTrack });
    events.length = 0;
    resolveStatus({
      state: "stopped",
      position: 200_000,
      duration: 200_000,
      volume: 1,
      token: "1",
      currentMediaId: "1",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual([]);
  });

  it("接管重复曲目时按原生 queueIndex 对齐到第二个 A，不落回队列首个", async () => {
    const first: Track = { ...queueTrack, id: "dup-a", title: "A" };
    const second: Track = { ...queueTrack, id: "dup-a", title: "A" };
    const other: Track = { ...queueTrack, id: "dup-b", title: "B" };
    playerPlugin.getStatus.mockResolvedValueOnce({
      state: "playing",
      position: 12_000,
      duration: 200_000,
      volume: 1,
      token: "occ:stale-1:1",
      currentMediaId: "occ:stale-1:1",
      queueIndex: 1,
      currentTrackId: "dup-a",
      itemKey: "dup-a",
    });
    const api = await createAdoptApi([first, second, other]);
    const advanced: Array<{ queueIndex?: number; trackId?: string }> = [];
    api.onEvent((event) => {
      if (event.type === "trackAdvanced") advanced.push(event.data);
    });

    await api.adoptNativeSession?.();

    expect(advanced).toEqual([expect.objectContaining({ queueIndex: 1, trackId: "dup-a" })]);
    // 原生后续推进到 B 时按它自己报的 queueIndex 对齐，而不是拿同 id 的 A 去猜
    advanced.length = 0;
    const { getPlaybackOccurrenceSnapshot } = await import("./playbackOccurrence");
    const nextKey = getPlaybackOccurrenceSnapshot().keys[2];
    playerPlugin.getStatus.mockResolvedValue({
      state: "playing",
      position: 0,
      duration: 200_000,
      volume: 1,
      token: nextKey,
      currentMediaId: nextKey,
      itemKey: "dup-b",
      currentTrackId: "dup-b",
      queueIndex: 2,
    });
    nativeHandlers.get("trackAdvanced")?.({
      mediaId: nextKey,
      reason: "auto",
      itemKey: "dup-b",
      trackId: "dup-b",
      queueIndex: 2,
    });
    await vi.waitFor(() => {
      expect(advanced).toEqual([expect.objectContaining({ queueIndex: 2, trackId: "dup-b" })]);
    });
  });

  it("回前台合并排队切歌并直接对齐最新曲目，后续切歌与单曲重播仍被采纳", async () => {
    const tracks = ["bg-a", "bg-b", "bg-c", "bg-d", "bg-e"].map((id, index) => ({
      ...queueTrack,
      id,
      title: `曲目${index}`,
    }));
    let nativeSnapshot: Record<string, unknown> = {
      state: "playing",
      position: 1_000,
      duration: 200_000,
      volume: 1,
      token: "root",
      currentMediaId: "root",
      queueIndex: 0,
      currentTrackId: tracks[0].id,
      itemKey: tracks[0].id,
    };
    playerPlugin.getStatus.mockImplementation(async () => ({ ...nativeSnapshot }));
    const api = await createAdoptApi(tracks);
    const advances: Array<{
      mediaId: string;
      queueIndex?: number;
      trackId?: string;
      repeat: boolean;
    }> = [];
    api.onEvent((event) => {
      if (event.type === "trackAdvanced") {
        advances.push(event.data as (typeof advances)[number]);
      }
    });
    await api.adoptNativeSession?.();
    const { getPlaybackOccurrenceSnapshot } = await import("./playbackOccurrence");
    const keys = [...getPlaybackOccurrenceSnapshot().keys];
    advances.length = 0;

    /** 模拟原生把当前播放推进到指定队列项 */
    const moveNativeTo = (index: number) => {
      nativeSnapshot = {
        ...nativeSnapshot,
        token: keys[index],
        currentMediaId: keys[index],
        queueIndex: index,
        currentTrackId: tracks[index].id,
        itemKey: tracks[index].id,
      };
    };
    /** 模拟 WebView 解冻后才送达的原生切歌事件 */
    const deliverAdvance = (index: number, reason = "auto") => {
      nativeHandlers.get("trackAdvanced")?.({
        mediaId: keys[index],
        reason,
        itemKey: tracks[index].id,
        trackId: tracks[index].id,
        queueIndex: index,
      });
    };

    // 原生后台已经从 A 走到 D，冻结的页面在回前台时才集中收到三次切歌
    moveNativeTo(3);
    deliverAdvance(1);
    deliverAdvance(2);
    deliverAdvance(3);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(advances).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(advances).toEqual([
      expect.objectContaining({ mediaId: keys[3], queueIndex: 3, trackId: "bg-d", repeat: false }),
    ]);

    // 回前台之后的新切歌不能被当成陈旧事件丢掉
    moveNativeTo(4);
    deliverAdvance(4);
    await vi.waitFor(() => expect(advances).toHaveLength(2));
    expect(advances[1]).toEqual(
      expect.objectContaining({ mediaId: keys[4], queueIndex: 4, trackId: "bg-e", repeat: false }),
    );

    // 单曲循环的 mediaId 不换，仍需把重播交给队列逻辑；完成确认后不能再补发一次
    deliverAdvance(4, "repeat");
    await vi.waitFor(() => expect(advances).toHaveLength(3));
    expect(advances[2]).toEqual(
      expect.objectContaining({ mediaId: keys[4], queueIndex: 4, trackId: "bg-e", repeat: true }),
    );
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(advances).toHaveLength(3);
  });

  it("原生状态回读期间到达的新切歌会触发下一轮对齐，不被合并吞掉", async () => {
    const tracks = ["race-a", "race-b", "race-c"].map((id, index) => ({
      ...queueTrack,
      id,
      title: `竞态曲目${index}`,
    }));
    let nativeSnapshot: Record<string, unknown> = {
      state: "playing",
      position: 1_000,
      duration: 200_000,
      volume: 1,
      token: "root",
      currentMediaId: "root",
      queueIndex: 0,
      currentTrackId: tracks[0].id,
      itemKey: tracks[0].id,
    };
    playerPlugin.getStatus.mockImplementation(async () => ({ ...nativeSnapshot }));
    const api = await createAdoptApi(tracks);
    const advances: Array<{ mediaId: string; queueIndex?: number }> = [];
    api.onEvent((event) => {
      if (event.type === "trackAdvanced") advances.push(event.data);
    });
    await api.adoptNativeSession?.();
    const { getPlaybackOccurrenceSnapshot } = await import("./playbackOccurrence");
    const keys = [...getPlaybackOccurrenceSnapshot().keys];
    advances.length = 0;

    nativeSnapshot = {
      ...nativeSnapshot,
      token: keys[1],
      currentMediaId: keys[1],
      queueIndex: 1,
      currentTrackId: tracks[1].id,
      itemKey: tracks[1].id,
    };
    let resolvePendingStatus: (snapshot: Record<string, unknown>) => void = () => undefined;
    playerPlugin.getStatus.mockImplementationOnce(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolvePendingStatus = resolve;
        }),
    );
    document.dispatchEvent(new Event("visibilitychange"));

    // 第一轮回读还停在 B 时，前台已经正常走到 C，新事件必须在 B 对齐后生效
    nativeSnapshot = {
      ...nativeSnapshot,
      token: keys[2],
      currentMediaId: keys[2],
      queueIndex: 2,
      currentTrackId: tracks[2].id,
      itemKey: tracks[2].id,
    };
    nativeHandlers.get("trackAdvanced")?.({
      mediaId: keys[2],
      reason: "auto",
      itemKey: tracks[2].id,
      trackId: tracks[2].id,
      queueIndex: 2,
    });
    resolvePendingStatus({
      state: "playing",
      position: 20_000,
      duration: 200_000,
      volume: 1,
      token: keys[1],
      currentMediaId: keys[1],
      queueIndex: 1,
      currentTrackId: tracks[1].id,
      itemKey: tracks[1].id,
    });

    await vi.waitFor(() => expect(advances).toHaveLength(2));
    expect(advances).toEqual([
      expect.objectContaining({ mediaId: keys[1], queueIndex: 1 }),
      expect.objectContaining({ mediaId: keys[2], queueIndex: 2 }),
    ]);
  });

  it("回前台丢弃积压的过期进度与状态帧，直接落到当前曲目真实进度", async () => {
    const tracks = ["lag-a", "lag-b", "lag-c", "lag-d", "lag-e"].map((id, index) => ({
      ...queueTrack,
      id,
      title: `积压曲目${index}`,
    }));
    let nativeSnapshot: Record<string, unknown> = {
      state: "playing",
      position: 1_000,
      duration: 200_000,
      volume: 1,
      token: "root",
      currentMediaId: "root",
      queueIndex: 0,
      currentTrackId: tracks[0].id,
      itemKey: tracks[0].id,
    };
    playerPlugin.getStatus.mockImplementation(async () => ({ ...nativeSnapshot }));
    const api = await createAdoptApi(tracks);
    const positions: unknown[] = [];
    const states: unknown[] = [];
    const statusPositions: number[] = [];
    const advances: Array<{ mediaId: string; queueIndex?: number; trackId?: string }> = [];
    api.onEvent((event) => {
      if (event.type === "position") positions.push(event.data);
      if (event.type === "status") {
        states.push(event.data.state);
        statusPositions.push(event.data.position);
      }
      if (event.type === "trackAdvanced") advances.push(event.data);
    });
    await api.adoptNativeSession?.();
    const { getPlaybackOccurrenceSnapshot } = await import("./playbackOccurrence");
    const keys = [...getPlaybackOccurrenceSnapshot().keys];
    positions.length = 0;
    states.length = 0;
    statusPositions.length = 0;
    advances.length = 0;

    // 页面冻结了一分钟，这期间原生已唱完前四首并推进到最后一首的 128.4 秒处
    const frozenAt = Date.now() - 60_000;
    const moveNativeTo = (index: number, position: number) => {
      nativeSnapshot = {
        ...nativeSnapshot,
        position,
        token: keys[index],
        currentMediaId: keys[index],
        queueIndex: index,
        currentTrackId: tracks[index].id,
        itemKey: tracks[index].id,
      };
    };
    moveNativeTo(4, 128_400);
    // WebView 解冻后先集中送达冻结前仍在播的旧曲状态与一长串历史进度
    nativeHandlers.get("stateChanged")?.({
      state: "buffering",
      position: 1_200,
      duration: 200_000,
      volume: 1,
      token: "root",
      emittedAt: frozenAt,
    });
    for (let step = 0; step < 60; step += 1) {
      nativeHandlers.get("position")?.({
        position: 2_000 + step * 200,
        duration: 200_000,
        token: "root",
        emittedAt: frozenAt + step * 200,
      });
    }
    // 后台切歌事件与中间曲目的位置帧同样积压，最终快照才是当前真值
    for (let index = 1; index <= 4; index += 1) {
      nativeHandlers.get("trackAdvanced")?.({
        mediaId: keys[index],
        reason: "auto",
        itemKey: tracks[index].id,
        trackId: tracks[index].id,
        queueIndex: index,
      });
      if (index < 4) {
        nativeHandlers.get("position")?.({
          position: 150_000,
          duration: 200_000,
          token: keys[index],
          emittedAt: frozenAt + 20_000 + index * 1_000,
        });
      }
    }
    await vi.waitFor(() => expect(advances).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 旧进度一帧都不能流出；只宣告最终曲目，并立即给出它的真实进度
    expect(states.every((state) => state === "playing")).toBe(true);
    expect(statusPositions).not.toContain(1_200);
    expect(statusPositions.every((position) => position === 0 || position === 128_400)).toBe(true);
    expect(positions).toEqual([{ position: 128_400, duration: 200_000 }]);
    expect(advances).toEqual([
      expect.objectContaining({ mediaId: keys[4], queueIndex: 4, trackId: "lag-e" }),
    ]);

    // 回到前台后的实时推送照常采纳，进度条继续正常前进与响应状态变化
    nativeHandlers.get("position")?.({
      position: 128_600,
      duration: 200_000,
      token: keys[4],
      emittedAt: Date.now(),
    });
    nativeHandlers.get("stateChanged")?.({
      state: "paused",
      position: 128_700,
      duration: 200_000,
      volume: 1,
      token: keys[4],
      emittedAt: Date.now(),
    });
    expect(positions[positions.length - 1]).toEqual({ position: 128_600, duration: 200_000 });
    expect(states[states.length - 1]).toBe("paused");
    expect(statusPositions[statusPositions.length - 1]).toBe(128_700);
  });

  it("冻结期间同曲暂停时，过期状态帧被丢弃仍会回读并落定暂停", async () => {
    const tracks = ["hold-a", "hold-b"].map((id, index) => ({
      ...queueTrack,
      id,
      title: `暂停曲目${index}`,
    }));
    let nativeSnapshot: Record<string, unknown> = {
      state: "playing",
      position: 42_000,
      duration: 200_000,
      volume: 1,
      token: "root",
      currentMediaId: "root",
      queueIndex: 0,
      currentTrackId: tracks[0].id,
      itemKey: tracks[0].id,
    };
    playerPlugin.getStatus.mockImplementation(async () => ({ ...nativeSnapshot }));
    const api = await createAdoptApi(tracks);
    const states: string[] = [];
    const statusPositions: number[] = [];
    api.onEvent((event) => {
      if (event.type === "status") {
        states.push(event.data.state);
        statusPositions.push(event.data.position);
      }
    });
    await api.adoptNativeSession?.();
    states.length = 0;
    statusPositions.length = 0;

    // 冻结期间原生已同曲暂停；积压帧到达时先被时间戳过滤，但会触发快照回读
    nativeSnapshot = { ...nativeSnapshot, state: "paused", position: 43_210 };
    nativeHandlers.get("stateChanged")?.({
      ...nativeSnapshot,
      token: "root",
      emittedAt: Date.now() - 60_000,
    });
    await vi.waitFor(() => expect(states.at(-1)).toBe("paused"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(statusPositions.at(-1)).toBe(43_210);

    // 不依赖 visibilitychange 已恢复；真实回前台重复触发也不改变暂停态
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(states.at(-1)).toBe("paused");
    expect(statusPositions.at(-1)).toBe(43_210);
  });

  it("冻结期间切到新曲并暂停，积压切歌事件回读后落定为暂停", async () => {
    const tracks = ["resume-a", "resume-b"].map((id, index) => ({
      ...queueTrack,
      id,
      title: `恢复曲目${index}`,
    }));
    let nativeSnapshot: Record<string, unknown> = {
      state: "playing",
      position: 1_000,
      duration: 200_000,
      volume: 1,
      token: "root",
      currentMediaId: "root",
      queueIndex: 0,
      currentTrackId: tracks[0].id,
      itemKey: tracks[0].id,
    };
    playerPlugin.getStatus.mockImplementation(async () => ({ ...nativeSnapshot }));
    const api = await createAdoptApi(tracks);
    const states: string[] = [];
    const statusPositions: number[] = [];
    const positions: unknown[] = [];
    const advances: unknown[] = [];
    api.onEvent((event) => {
      if (event.type === "status") {
        states.push(event.data.state);
        statusPositions.push(event.data.position);
      }
      if (event.type === "position") positions.push(event.data);
      if (event.type === "trackAdvanced") advances.push(event.data);
    });
    await api.adoptNativeSession?.();
    states.length = 0;
    statusPositions.length = 0;
    positions.length = 0;
    advances.length = 0;
    const { getPlaybackOccurrenceSnapshot } = await import("./playbackOccurrence");
    const keys = [...getPlaybackOccurrenceSnapshot().keys];

    // 只积压一条切歌事件，回读快照时原生已在新曲暂停，没有后续事件可再纠正
    nativeSnapshot = {
      ...nativeSnapshot,
      state: "paused",
      position: 25_300,
      token: keys[1],
      currentMediaId: keys[1],
      queueIndex: 1,
      currentTrackId: tracks[1].id,
      itemKey: tracks[1].id,
    };
    nativeHandlers.get("trackAdvanced")?.({
      mediaId: keys[1],
      reason: "auto",
      itemKey: tracks[1].id,
      trackId: tracks[1].id,
      queueIndex: 1,
    });
    await vi.waitFor(() => expect(advances).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(advances).toEqual([
      expect.objectContaining({ mediaId: keys[1], queueIndex: 1, trackId: "resume-b" }),
    ]);
    expect(states).toEqual(["playing", "paused"]);
    expect(statusPositions.at(-1)).toBe(25_300);
    expect(positions).toEqual([{ position: 25_300, duration: 200_000 }]);
  });

  it("回读在途时叠加的切歌信号会再对齐一轮，快照已暂停时不留在播放态", async () => {
    const tracks = ["loop-a", "loop-b"].map((id, index) => ({
      ...queueTrack,
      id,
      title: `叠加曲目${index}`,
    }));
    let nativeSnapshot: Record<string, unknown> = {
      state: "playing",
      position: 1_000,
      duration: 200_000,
      volume: 1,
      token: "root",
      currentMediaId: "root",
      queueIndex: 0,
      currentTrackId: tracks[0].id,
      itemKey: tracks[0].id,
    };
    playerPlugin.getStatus.mockImplementation(async () => ({ ...nativeSnapshot }));
    const api = await createAdoptApi(tracks);
    const states: string[] = [];
    const positions: unknown[] = [];
    const advances: unknown[] = [];
    api.onEvent((event) => {
      if (event.type === "status") states.push(event.data.state);
      if (event.type === "position") positions.push(event.data);
      if (event.type === "trackAdvanced") advances.push(event.data);
    });
    await api.adoptNativeSession?.();
    states.length = 0;
    positions.length = 0;
    advances.length = 0;
    const { getPlaybackOccurrenceSnapshot } = await import("./playbackOccurrence");
    const keys = [...getPlaybackOccurrenceSnapshot().keys];
    const pausedSnapshot = {
      ...nativeSnapshot,
      state: "paused",
      position: 31_000,
      token: keys[1],
      currentMediaId: keys[1],
      queueIndex: 1,
      currentTrackId: tracks[1].id,
      itemKey: tracks[1].id,
    };
    nativeSnapshot = pausedSnapshot;
    let resolvePending: ((snapshot: Record<string, unknown>) => void) | undefined;
    playerPlugin.getStatus.mockImplementationOnce(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolvePending = resolve;
        }),
    );
    const signal = {
      mediaId: keys[1],
      reason: "auto",
      itemKey: tracks[1].id,
      trackId: tracks[1].id,
      queueIndex: 1,
    };
    nativeHandlers.get("trackAdvanced")?.(signal);
    // 第一轮回读还没返回，队列里又送达一条切歌信号，必须标脏再对齐
    nativeHandlers.get("trackAdvanced")?.(signal);
    expect(resolvePending).toBeTypeOf("function");
    resolvePending?.({ ...pausedSnapshot });
    await vi.waitFor(() => expect(advances.length).toBeGreaterThanOrEqual(1));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(advances).toHaveLength(1);
    expect(states.at(-1)).toBe("paused");
    expect(positions.at(-1)).toEqual({ position: 31_000, duration: 200_000 });
  });

  it("后台原生 JIT 连续推进 25 首后解锁回前台，resyncFromNative 准确对齐且不重新 load", async () => {
    const tracks: Track[] = Array.from({ length: 40 }, (_, index) => ({
      id: `netease-${10_000 + index}`,
      title: `后台长连播曲目 ${index}`,
      source: "netease",
      artists: [{ name: `歌手 ${index}` }],
      album: { name: `专辑 ${index}` },
      duration: 210_000 + index * 1_000,
    }));
    const api = await createAdoptApi(tracks);
    const { useStatusStore } = await import("@/stores/status");
    const { getPlaybackOccurrenceSnapshot } = await import("./playbackOccurrence");
    const { trackIdentity } = await import("@/utils/track/identity");
    useStatusStore().playIndex = 0;

    await api.load("https://m801.music.126.net/10000.flac", {
      autoPlay: true,
      meta: tracks[0],
    });
    expect(playerPlugin.load).toHaveBeenCalledTimes(1);

    const { keys } = getPlaybackOccurrenceSnapshot();
    const targetIndex = 25;
    const targetTrack = tracks[targetIndex];
    const targetMediaId = keys[targetIndex];
    expect(targetMediaId).toBeTruthy();

    // 模拟 WebView 冻结期间原生 JIT 自行推进了 25 首，渲染层没有收到任何中间事件
    const advances: Array<{ mediaId: string; queueIndex?: number; trackId?: string }> = [];
    const positions: Array<{ position: number; duration: number }> = [];
    api.onEvent((event) => {
      if (event.type === "trackAdvanced") advances.push(event.data);
      if (event.type === "position") positions.push(event.data);
    });

    // 前面用例重置模块后仍会遗留 visibilitychange 监听，使用持久快照避免一次性返回值被旧实例抢先消费
    playerPlugin.getStatus.mockResolvedValue({
      state: "playing",
      position: 63_500,
      duration: targetTrack.duration,
      volume: 1,
      token: targetMediaId,
      currentMediaId: targetMediaId,
      queueIndex: targetIndex,
      currentTrackId: targetTrack.id,
      itemKey: trackIdentity(targetTrack),
    });

    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(advances).toHaveLength(1));

    expect(advances[0]).toEqual({
      mediaId: targetMediaId,
      repeat: false,
      queueIndex: targetIndex,
      trackId: targetTrack.id,
    });
    expect(positions.at(-1)).toEqual({
      position: 63_500,
      duration: targetTrack.duration,
    });
    // 回前台对齐绝不能触发二次 load 或回滚到第 0 首
    expect(playerPlugin.load).toHaveBeenCalledTimes(1);
  });

  it("回前台先落地未确认原生追加曲目并直接对齐到该曲，不重新 load", async () => {
    const baseTracks: Track[] = [
      {
        id: "1000",
        source: "netease",
        title: "当前曲",
        artists: [{ id: "1", name: "歌手" }],
        album: { id: "2", name: "专辑" },
        duration: 200_000,
      },
      {
        id: "1001",
        source: "netease",
        title: "下一首",
        artists: [{ id: "1", name: "歌手" }],
        album: { id: "2", name: "专辑" },
        duration: 200_000,
      },
    ];
    const api = await createAdoptApi(baseTracks);
    const { queue, queueEntries, setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { resolvePlaybackQueueIndex } = await import("./playbackOccurrence");
    const heartContext = {
      provider: "netease",
      originType: "playlist",
      originId: "pl-1",
      heartMode: true,
    } as const;
    setQueue(baseTracks, heartContext);
    const status = useStatusStore();
    status.playIndex = 0;
    status.heartMode = true;
    status.heartModeWantMore = true;

    await api.load("https://m801.music.126.net/1000.flac", {
      autoPlay: true,
      meta: baseTracks[0],
    });
    expect(playerPlugin.load).toHaveBeenCalledTimes(1);

    playerPlugin.nativeAppendedTracks.mockResolvedValue({
      revision: 3,
      pendingCount: 1,
      tracks: [
        {
          revision: 3,
          mediaId: "occ:nh-resync:2",
          itemKey: "netease||0|||2001",
          trackId: "2001",
          queueIndex: 2,
          moreRcmd: true,
          algorithm: "Alg_2001",
          track: {
            id: "2001",
            source: "netease",
            title: "后台追加曲",
            artists: [{ id: "1", name: "歌手" }],
            album: { id: "2", name: "专辑", cover: "https://cover.test/new.jpg" },
            duration: 210_000,
            moreRcmd: true,
            algorithm: "Alg_2001",
          },
        },
      ],
    });
    playerPlugin.ackNativeQueueDelta.mockResolvedValue({ acked: 1, revision: 3, pendingCount: 0 });
    playerPlugin.getStatus.mockResolvedValue({
      state: "playing",
      position: 15_000,
      duration: 210_000,
      volume: 1,
      token: "occ:nh-resync:2",
      currentMediaId: "occ:nh-resync:2",
      queueIndex: 2,
      currentTrackId: "2001",
      itemKey: "netease||0|||2001",
    });

    const advances: Array<{ mediaId: string; queueIndex?: number; trackId?: string }> = [];
    const positions: Array<{ position: number; duration: number }> = [];
    api.onEvent((event) => {
      if (event.type === "trackAdvanced") advances.push(event.data);
      if (event.type === "position") positions.push(event.data);
    });
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));

    await vi.waitFor(() => expect(advances).toHaveLength(1));
    expect(advances[0]).toEqual({
      mediaId: "occ:nh-resync:2",
      repeat: false,
      queueIndex: 2,
      trackId: "2001",
    });
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "1001", "2001"]);
    expect(queueEntries.value[2].context).toEqual(heartContext);
    expect(queue.value[2]).toMatchObject({
      title: "后台追加曲",
      moreRcmd: true,
      algorithm: "Alg_2001",
    });
    expect(
      resolvePlaybackQueueIndex(queue.value, {
        mediaId: "occ:nh-resync:2",
        queueIndex: 2,
        trackId: "2001",
      }),
    ).toBe(2);
    expect(positions.at(-1)).toEqual({ position: 15_000, duration: 210_000 });
    expect(playerPlugin.load).toHaveBeenCalledTimes(1);
    expect(playerPlugin.ackNativeQueueDelta).toHaveBeenCalledWith({ revision: 3 });
  });
  it("六条后台增量含三条重复曲目，前台只追加三首并按新曲 mediaId 对齐下标", async () => {
    const baseTracks: Track[] = Array.from({ length: 151 }, (_, index) => ({
      id: String(1000 + index),
      source: "netease",
      title: `原队列曲目 ${index}`,
      artists: [{ name: "歌手" }],
      duration: 200_000,
    }));
    const api = await createAdoptApi(baseTracks);
    const { queue, setQueue } = await import("@/stores/queue");
    const { useStatusStore } = await import("@/stores/status");
    const { resolvePlaybackQueueIndex } = await import("./playbackOccurrence");
    setQueue(baseTracks, {
      provider: "netease",
      originType: "playlist",
      originId: "pl-1",
      heartMode: true,
    });
    const status = useStatusStore();
    status.playIndex = 148;
    status.heartMode = true;
    status.heartModeWantMore = true;
    await api.load("https://m801.music.126.net/1148.flac", {
      autoPlay: true,
      meta: baseTracks[148],
    });
    const deltaIds = ["2001", "1000", "1075", "2002", "2003", "1140"];
    playerPlugin.nativeAppendedTracks.mockResolvedValue({
      revision: 6,
      tracks: deltaIds.map((id, index) => ({
        revision: index + 1,
        mediaId: `occ:nh-six:${151 + index}`,
        itemKey: `netease||0|||${id}`,
        trackId: id,
        queueIndex: 151 + index,
        track: { id, source: "netease", title: `后台曲目 ${id}`, artists: [], duration: 210_000 },
      })),
    });
    playerPlugin.getStatus.mockResolvedValue({
      state: "paused",
      position: 97_485,
      duration: 210_000,
      volume: 1,
      token: "occ:nh-six:154",
      currentMediaId: "occ:nh-six:154",
      queueIndex: 154,
      currentTrackId: "2002",
      itemKey: "netease||0|||2002",
    });
    const advances: Array<{ mediaId: string; queueIndex?: number; trackId?: string }> = [];
    const positions: Array<{ position: number; duration: number }> = [];
    api.onEvent((event) => {
      if (event.type === "trackAdvanced") advances.push(event.data);
      if (event.type === "position") positions.push(event.data);
    });

    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(advances).toHaveLength(1));

    expect(queue.value).toHaveLength(baseTracks.length + 3);
    expect(queue.value.slice(151).map((item) => item.id)).toEqual(["2001", "2002", "2003"]);
    expect(advances[0]).toEqual({
      mediaId: "occ:nh-six:154",
      repeat: false,
      queueIndex: 152,
      trackId: "2002",
    });
    expect(
      resolvePlaybackQueueIndex(queue.value, {
        mediaId: "occ:nh-six:154",
        queueIndex: 154,
        trackId: "2002",
      }),
    ).toBe(152);
    expect(positions.at(-1)).toEqual({ position: 97_485, duration: 210_000 });
    expect(playerPlugin.load).toHaveBeenCalledTimes(1);
    expect(playerPlugin.ackNativeQueueDelta).toHaveBeenCalledWith({ revision: 6 });
  });
});

describe("Android 播放适配器的真实音频参数", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    resetNativeAudioStatus();
  });

  it("均衡器开关与增益逐次下发给当前播放器，并回报设备裁剪后的频段", async () => {
    const api = await createApi();
    const enabled = await api.setEqualizerEnabled(true);
    expect(enabled.success).toBe(true);
    expect(playerPlugin.setEqualizer).toHaveBeenLastCalledWith({
      enabled: true,
      bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      preamp: 0,
    });

    const tuned = await api.setEqualizerBands([3, -2, 5, 9]);
    expect(tuned.success).toBe(true);
    const info = await api.getStreamInfo();
    expect(info.data?.isEqualizerActive).toBe(true);
    expect(info.data?.equalizerBands).toEqual([3, -2, 5]);
    expect(info.data?.equalizerCapabilities?.bandCount).toBe(3);

    const preamp = await api.setPreampGain(6);
    expect(preamp.success).toBe(true);
    expect((await api.getStreamInfo()).data?.equalizerPreamp).toBe(6);
    expect((await api.setPreampGain(-1)).success).toBe(false);
    expect((await api.setEqualizerBands([3, -2, 25])).success).toBe(false);
  });

  it("均衡器下发失败时回滚缓存并返回失败，不沿用旧频段", async () => {
    const api = await createApi();
    expect((await api.setEqualizerEnabled(true)).success).toBe(true);
    expect((await api.setEqualizerBands([1, 2, 3])).success).toBe(true);
    playerPlugin.setEqualizer.mockImplementationOnce(async () => {
      nativeAudioStatus.equalizerActive = false;
      nativeAudioStatus.equalizerBands = [];
      throw new Error("控制项不可写");
    });

    const result = await api.setEqualizerBands([4, 5, 6]);
    expect(result).toEqual({ success: false, error: "PLAYBACK_FAILED" });
    const info = await api.getStreamInfo();
    expect(info.data?.isEqualizerActive).toBe(false);
    expect(info.data?.equalizerBands).toEqual([]);
    playerPlugin.setEqualizer.mockImplementationOnce(async () => {
      nativeAudioStatus.equalizerRequested = false;
      throw new Error("Equalizer 已释放");
    });
    expect((await api.setEqualizerEnabled(true)).success).toBe(false);
    playerPlugin.setEqualizer.mockImplementationOnce(async () => {
      throw new Error("LoudnessEnhancer 不可写");
    });
    expect((await api.setPreampGain(4)).success).toBe(false);
  });

  it("均衡器未在原生生效时即使请求成功也不假报 active", async () => {
    const api = await createApi();
    playerPlugin.setEqualizer.mockImplementationOnce(async () => {
      nativeAudioStatus.equalizerRequested = true;
      nativeAudioStatus.equalizerActive = false;
      return { ...nativeAudioStatus, state: "idle" };
    });
    const result = await api.setEqualizerEnabled(true);
    expect(result).toEqual({ success: true, data: undefined });
    expect((await api.getStreamInfo()).data?.isEqualizerActive).toBe(false);
  });

  it("移调与同步移调通过原生播放参数生效，速度保持闭环", async () => {
    const api = await createApi();
    expect((await api.setSpeed(1.25)).success).toBe(true);
    expect((await api.setPitch(3)).success).toBe(true);
    expect(playerPlugin.setPlaybackParameters).toHaveBeenLastCalledWith({
      speed: 1.25,
      semitones: 3,
      pitchSync: true,
    });
    let info = await api.getStreamInfo();
    expect(info.data?.isTempoActive).toBe(true);
    expect(info.data?.speed).toBe(1.25);

    expect((await api.setPitchSync(false)).success).toBe(true);
    info = await api.getStreamInfo();
    expect(info.data?.speed).toBe(1.25);
    expect(nativeAudioStatus.pitchSync).toBe(false);
    expect(nativeAudioStatus.effectivePitch).toBe(1.25);
    expect((await api.setPitch(2.5)).success).toBe(false);
    expect((await api.setSpeed(0)).success).toBe(false);
  });

  it("实时移调失败返回失败并保留原生效参数，不谎报新音高", async () => {
    const api = await createApi();
    expect((await api.setPitch(2)).success).toBe(true);
    const before = await api.getStreamInfo();
    playerPlugin.setPlaybackParameters.mockRejectedValueOnce(new Error("AudioTrack 拒绝移调"));
    expect(await api.setPitch(5)).toEqual({ success: false, error: "PLAYBACK_FAILED" });
    const after = await api.getStreamInfo();
    expect(after.data?.isTempoActive).toBe(before.data?.isTempoActive);
    expect(nativeAudioStatus.pitchSemitones).toBe(2);
    expect(playerPlugin.setPlaybackParameters).toHaveBeenLastCalledWith({
      speed: 1,
      semitones: 5,
      pitchSync: true,
    });
  });

  it("响度归一化、设备切换和幻想的输出设备不再返回假成功", async () => {
    const api = await createApi();
    expect((await api.setNormalizationEnabled(true)).success).toBe(false);
    expect((await api.getStreamInfo()).data?.isNormalizationActive).toBe(false);
    expect(await api.getOutputDevices()).toEqual({ success: true, data: [] });
    expect((await api.getDefaultDeviceName()).data).toBeNull();
    expect((await api.getSelectedDeviceName()).data).toBeNull();
    expect((await api.setOutputDevice("anything")).success).toBe(false);
  });

  it("读取原生快照时同步实际速度、音调与均衡器缓存", async () => {
    const api = await createApi();
    nativeAudioStatus.playbackSpeed = 1.6;
    nativeAudioStatus.effectivePitch = 2 ** (1 / 6);
    nativeAudioStatus.pitchSemitones = 2;
    nativeAudioStatus.pitchSync = true;
    nativeAudioStatus.equalizerActive = true;
    nativeAudioStatus.equalizerBands = [3, 2, -1];
    nativeAudioStatus.equalizerPreamp = 5;
    nativeAudioStatus.equalizerCapabilities = {
      bandCount: 3,
      minGainDb: -3,
      maxGainDb: 3,
      preampMinDb: 0,
      preampMaxDb: 12,
      centerFrequenciesHz: [100, 1000, 8000],
    };

    const status = await api.getStatus();
    expect(status.success).toBe(true);
    expect(status.data?.speed).toBe(1.6);
    expect(status.data?.effectivePitch).toBeCloseTo(2 ** (1 / 6));
    expect(status.data?.pitchSemitones).toBe(2);
    expect(status.data?.pitchSync).toBe(true);
    expect(status.data?.equalizerActive).toBe(true);
    expect(status.data?.equalizerBands).toEqual([3, 2, -1]);
    expect(status.data?.equalizerPreamp).toBe(5);
    const info = await api.getStreamInfo();
    expect(info.data?.speed).toBe(1.6);
    expect(info.data?.isTempoActive).toBe(true);
    expect(info.data?.isEqualizerActive).toBe(true);
    expect(info.data?.equalizerBands).toEqual([3, 2, -1]);
    expect(info.data?.equalizerPreamp).toBe(5);
    expect(info.data?.equalizerCapabilities).toEqual(nativeAudioStatus.equalizerCapabilities);
  });

  it("下发通知栏歌词时间轴时透传译文偏好与两种候选文本", async () => {
    const api = await createApi();
    const payload = {
      itemKey: "song-1",
      lines: [
        {
          startTime: 1000,
          endTime: 2000,
          text: "Original",
          translatedText: "译文",
          isBackground: false,
        },
      ],
      offsetMs: 120,
      asTitle: true,
      showTranslation: true,
      version: 1700000000000001,
      preferenceVersion: 1700000000000000,
      source: "renderer" as const,
      preferenceOnly: false,
    };

    await api.setNotificationLyricTimeline?.(payload);
    expect(playerPlugin.setNotificationLyricTimeline).toHaveBeenCalledWith(payload);
  });
});
