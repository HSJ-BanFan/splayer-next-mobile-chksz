import { beforeEach, describe, expect, it, vi } from "vitest";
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
}

const resolveStreamingPlaybackSource = vi.fn(async () => resolvedSource);
const reportStreamingPlayback = vi.fn(async (_source: string, _report: ReportedEvent) => undefined);

vi.mock("./streaming", () => ({
  resolveStreamingPlaybackSource: () => resolveStreamingPlaybackSource(),
  reportStreamingPlayback: (source: string, report: ReportedEvent) =>
    reportStreamingPlayback(source, report),
}));

const playerPlugin = {
  load: vi.fn(async (options: { token: string }) => ({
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
  getStatus: vi.fn(async (): Promise<Record<string, unknown>> => ({
    state: "playing",
    position: 0,
    duration: 180_000,
    volume: 1,
    token: "1",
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

describe("Android 播放适配器的流媒体接线", () => {
  beforeEach(() => {
    // 适配器会读写队列与状态 store，每个用例都给一份干净的 Pinia
    setActivePinia(createPinia());
    vi.clearAllMocks();
    resolveStreamingPlaybackSource.mockResolvedValue(resolvedSource);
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

  it("本地文件不触发流媒体解析", async () => {
    const api = await createApi();
    await api.load("/storage/emulated/0/Music/a.flac");

    expect(resolveStreamingPlaybackSource).not.toHaveBeenCalled();
    expect(reportStreamingPlayback).not.toHaveBeenCalled();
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
  it("音源地址被服务端拒绝时归为可换源的取址失败", async () => {
    playerPlugin.load.mockRejectedValueOnce(
      new Error("[HttpStatus:403] ERROR_CODE_IO_BAD_HTTP_STATUS: Source error"),
    );
    const api = await createApi();
    const result = await api.load("https://m/dead.mp3");

    expect(result.success).toBe(false);
    expect(result.success === false ? result.error : "").toBe(ErrorCode.MEDIA_URL_REJECTED);
  });

  it("中文载入超时归类为 NETWORK_TIMEOUT 而非通用 PLAYBACK_FAILED", async () => {
    playerPlugin.load.mockRejectedValueOnce(new Error("载入超时"));
    const api = await createApi();
    const result = await api.load("https://m/slow.mp3");

    expect(result.success).toBe(false);
    expect(result.success === false ? result.error : "").toBe(ErrorCode.NETWORK_TIMEOUT);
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
    await Promise.resolve();
    await Promise.resolve();
    // 同一报错再次回前台不重复补发
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    await Promise.resolve();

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

  it("后台原生自动切歌后又在新曲断流，回前台对账先补切歌再补发新曲 sourceError", async () => {
    const nextTrack: Track = {
      ...queueTrack,
      id: "track-2",
      title: "Second Song",
      duration: 210_000,
    };
    const api = await createAdoptApi([queueTrack, nextTrack]);
    await api.load("https://m/song-1.mp3", { meta: queueTrack });

    const events: unknown[] = [];
    api.onEvent((event) => {
      if (event.type === "trackAdvanced" || event.type === "sourceError") events.push(event);
    });

    // 原生侧已自动切到 track-2，因此 native.token 也切换成了 "track-2"（与旧 activeToken "1" 不同）
    playerPlugin.getStatus.mockResolvedValue({
      state: "idle",
      position: 0,
      duration: 210_000,
      volume: 1,
      token: "track-2",
      currentMediaId: "track-2",
      lastError: {
        message: "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED: Connection reset",
        position: 12_000,
        token: "track-2",
      },
    });

    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    await Promise.resolve();

    expect(events).toEqual([
      { type: "trackAdvanced", data: { mediaId: "track-2", repeat: false } },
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
        currentMediaId: queueTrack.id,
      });
      nativeHandlers.get("networkAvailable")?.({ source: "onAvailable" });
      await Promise.resolve();
      expect(onlineFired).toBe(1);
      expect(playerPlugin.getStatus).toHaveBeenCalled();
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
    await Promise.resolve();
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
      token: "track-1",
      currentMediaId: "track-1",
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([]);

    // 场景 3：getStatus 在途时已完成一次原生切歌（代次变化），迟到旧快照同样不得回滚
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

    nativeHandlers.get("trackAdvanced")?.({ mediaId: "track-2", reason: "auto" });
    events.length = 0;
    resolveStatus({
      state: "stopped",
      position: 200_000,
      duration: 200_000,
      volume: 1,
      token: "track-1",
      currentMediaId: "track-1",
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([]);
  });
});
