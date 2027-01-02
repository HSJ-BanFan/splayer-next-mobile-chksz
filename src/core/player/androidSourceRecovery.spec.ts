import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaybackFailure, PlayerApi, Track } from "@shared/types/player";
import type { NativeLoadOptions, NativeLoadResult } from "@/platform/android/plugins/player";
import { ErrorCode } from "@shared/types/errors";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  nativeLoad: vi.fn<(options: NativeLoadOptions) => Promise<NativeLoadResult>>(),
  nativeStop: vi.fn(async () => undefined),
  nativePause: vi.fn(async () => undefined),
  acknowledgeError: vi.fn(async () => undefined),
  nativeHandlers: new Map<string, (payload: unknown) => void>(),
  toast: vi.fn(),
}));

vi.mock("@/apis/netease", () => ({ netease: {}, neteaseCall: mocks.request }));
vi.mock("@/apis/song/qqmusic", () => ({ resolveQQMusicUrl: vi.fn() }));
vi.mock("@/apis/song/kugou", () => ({ resolveKugouUrl: vi.fn() }));
vi.mock("@/platform/capabilities", () => ({ platform: "android" }));
vi.mock("@/stores/user", () => ({
  useUserStore: () => ({ isLoggedIn: true, fetchStatus: async () => true }),
}));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    preset: { skipKeywordsSongs: false, skipTrackKeywords: [] },
    player: { songLevel: "hq", allowTrialPlay: false },
    system: { cache: { songCache: { enabled: false } }, player: { rememberLastTrack: true } },
    lyric: { cjkTransform: "none" },
  }),
}));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: () => ({ list: [] }) }));
vi.mock("@/stores/streaming", () => ({ useStreamingStore: vi.fn() }));
vi.mock("@/stores/history", () => ({ useHistoryStore: () => ({ record: vi.fn() }) }));
vi.mock("@/stores/library", () => ({ useLibraryStore: vi.fn() }));
vi.mock("localforage", () => ({
  default: { createInstance: () => ({ setItem: async () => null }) },
}));
vi.mock("./fm", () => ({}));
vi.mock("./stats", () => ({ installPlayStats: vi.fn(), onTrackEnded: vi.fn() }));
vi.mock("@/services/nextTrackPreloader", () => ({
  consumePreloadedTrack: () => null,
  invalidateNextTrackPreload: vi.fn(),
  scheduleNextTrackPreload: vi.fn(),
}));
vi.mock("@/services/lyric/loader", () => ({
  beginLoad: vi.fn(),
  loadForTrack: vi.fn(),
  watchLyricPreference: vi.fn(),
}));
vi.mock("@/services/coverLoader", () => ({ loadCoverForTrack: vi.fn() }));
vi.mock("@/services/abLoop", () => ({ reset: vi.fn(), checkLoop: vi.fn() }));
vi.mock("@/services/cacheScheduler", () => ({ cancel: vi.fn(), schedule: vi.fn(), tick: vi.fn() }));
vi.mock("@/services/deviceVolume", () => ({ getDeviceVolume: vi.fn(), setDeviceVolume: vi.fn() }));
vi.mock("@/composables/useFavorite", () => ({ useFavorite: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ toast: { error: mocks.toast } }));
vi.mock("@/composables/useDialog", () => ({ dialog: { alert: async () => undefined } }));
vi.mock("@/utils/color", () => ({ extractColorFromUrl: vi.fn() }));
vi.mock("@/i18n", () => ({
  default: { global: { t: (key: string) => key, te: () => true } },
}));
vi.mock("@/platform/android/plugins/player", () => ({
  playerPlugin: {
    load: mocks.nativeLoad,
    stop: mocks.nativeStop,
    pause: mocks.nativePause,
    acknowledgeError: mocks.acknowledgeError,
  },
  onPlayerEvent: (name: string, handler: (payload: unknown) => void) => {
    mocks.nativeHandlers.set(name, handler);
    return () => mocks.nativeHandlers.delete(name);
  },
}));
vi.mock("@/platform/android/plugins/http", () => ({ httpPlugin: { request: vi.fn() } }));
vi.mock("@/platform/android/adapters/nativeNextItem", () => ({
  installNativeNextItemWatchers: vi.fn(),
}));
vi.mock("@/platform/android/adapters/favoriteRecovery", () => ({
  installNativeFavoriteRecovery: vi.fn(),
  replayNativeFavoriteChanges: vi.fn(async () => undefined),
}));
vi.mock("@/platform/android/adapters/streaming", () => ({
  resolveStreamingPlaybackSource: vi.fn(),
  reportStreamingPlayback: vi.fn(),
}));

const tracks: Track[] = ["current", "next"].map((id) => ({
  id,
  title: id,
  source: "netease",
  artists: [{ name: "测试歌手" }],
  duration: 180_000,
}));
const oldUrl = "https://music.example/current-old.mp3";
const freshUrl = "https://music.example/current-fresh.mp3";
let player: typeof import("./index");
let status: ReturnType<typeof import("@/stores/status").useStatusStore>;
let media: ReturnType<typeof import("@/stores/media").useMediaStore>;
let api: PlayerApi;
let unsubscribe: () => void;
let failures: PlaybackFailure[];
let pendingEvents: Promise<void>[];

/**
 * 按原生服务的顺序先发送带代次的错误，再拒绝尚未完成的载入
 * @param options - 本次原生载入参数
 * @param httpStatus - 媒体请求失败的 HTTP 状态
 */
const rejectNativeLoad = (options: NativeLoadOptions, httpStatus: number): never => {
  const message = "[HttpStatus:" + httpStatus + "] ERROR_CODE_IO_BAD_HTTP_STATUS: Source error";
  mocks.nativeHandlers.get("error")!({ message, httpStatus, position: 0, token: options.token });
  throw new Error(message);
};

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  mocks.nativeHandlers.clear();
  failures = [];
  pendingEvents = [];
  const { createPinia, setActivePinia } = await import("pinia");
  setActivePinia(createPinia());
  Object.assign(window, {
    api: {
      player: {},
      download: { lookup: async () => null },
      nowPlaying: { update: vi.fn() },
    },
  });
  mocks.nativeLoad.mockImplementation(async (options) => ({
    state: options.autoPlay === false ? "paused" : "playing",
    duration: 180_000,
    sampleRate: 44_100,
    format: "mp3",
  }));
  mocks.nativeStop.mockResolvedValue(undefined);
  mocks.nativePause.mockResolvedValue(undefined);
  mocks.acknowledgeError.mockResolvedValue(undefined);
  mocks.request
    .mockResolvedValueOnce({ data: [{ url: oldUrl, freeTrialInfo: null }] })
    .mockResolvedValue({ data: [{ url: freshUrl, freeTrialInfo: null }] });
  const queue = await import("@/stores/queue");
  queue.setQueue(tracks);
  status = (await import("@/stores/status")).useStatusStore();
  media = (await import("@/stores/media")).useMediaStore();
  status.state = "idle";
  status.position = 0;
  status.currentSource = null;
  player = await import("./index");
  const events = await import("./events");
  api = (await import("@/platform/android/adapters/playback")).createPlayerApi();
  window.api.player = api;
  unsubscribe = api.onEvent((event) => {
    if (event.type === "sourceError") failures.push(event.data);
    pendingEvents.push(events.handleEvent(event));
  });
});

afterEach(async () => {
  unsubscribe?.();
  await Promise.all(pendingEvents);
  await player?.stop();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("Android 首次加载的 HTTP 错误恢复", () => {
  it.each([401, 403, 410])(
    "错误事件先于载入拒绝时，HTTP %s 仍重新取址并播放新地址",
    async (httpStatus) => {
      mocks.nativeLoad.mockImplementationOnce(async (options) =>
        rejectNativeLoad(options, httpStatus),
      );

      await player.playNow(tracks[0]!);
      await Promise.all(pendingEvents);

      const firstToken = mocks.nativeLoad.mock.calls[0]![0].token;
      expect(failures).toEqual([
        {
          error: ErrorCode.MEDIA_URL_REJECTED,
          httpStatus,
          position: 0,
          generation: Number(firstToken),
        },
      ]);
      expect(mocks.acknowledgeError).toHaveBeenCalledExactlyOnceWith({ token: firstToken });
      expect(mocks.request).toHaveBeenCalledTimes(2);
      expect(mocks.request.mock.calls.map(([, query]) => query.id)).toEqual(["current", "current"]);
      expect(mocks.nativeLoad.mock.calls.map(([options]) => options.url)).toEqual([
        oldUrl,
        freshUrl,
      ]);
      expect(status.currentSource).toBe(freshUrl);
      expect(status.state).toBe("playing");
    },
  );

  it("新地址仍报 403 时同源只重取一次，不建立网络重试循环", async () => {
    (await import("@/stores/queue")).setQueue([tracks[0]!]);
    mocks.nativeLoad.mockImplementation(async (options) => rejectNativeLoad(options, 403));

    await player.playNow(tracks[0]!);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.nativeLoad).toHaveBeenCalledTimes(2);
    expect(failures).toHaveLength(2);
    expect(status.state).toBe("stopped");
  });

  it("普通网络超时不会当成地址被拒而立即重复取址", async () => {
    mocks.nativeLoad.mockImplementationOnce(async (options) => {
      const message = "ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT: timeout";
      mocks.nativeHandlers.get("error")!({ message, position: 0, token: options.token });
      throw new Error(message);
    });

    await player.playNow(tracks[0]!);

    expect(mocks.request).toHaveBeenCalledOnce();
    expect(mocks.nativeLoad).toHaveBeenCalledOnce();
    expect(failures).toEqual([expect.objectContaining({ error: ErrorCode.NETWORK_TIMEOUT })]);
    expect(failures[0]).not.toHaveProperty("httpStatus");
  });

  it("旧曲迟到的 403 事件与载入拒绝不刷新或停止新曲", async () => {
    let rejectOlder!: (error: Error) => void;
    mocks.nativeLoad.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOlder = reject;
        }),
    );
    const older = player.playNow(tracks[0]!);
    await vi.advanceTimersByTimeAsync(0);
    const oldToken = mocks.nativeLoad.mock.calls[0]![0].token;

    await player.playNow(tracks[1]!);
    const message = "[HttpStatus:403] ERROR_CODE_IO_BAD_HTTP_STATUS: Source error";
    mocks.nativeHandlers.get("error")!({ message, httpStatus: 403, position: 0, token: oldToken });
    rejectOlder(new Error(message));
    await older;
    await Promise.all(pendingEvents);

    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls.map(([, query]) => query.id)).toEqual(["current", "next"]);
    expect(mocks.nativeLoad).toHaveBeenCalledTimes(2);
    expect(mocks.acknowledgeError).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
    expect(media.track?.id).toBe("next");
    expect(status.currentSource).toBe(freshUrl);
    expect(status.state).toBe("playing");
  });

  it("403 重取地址期间手动暂停，新地址载入后保持暂停", async () => {
    let finish!: (value: { data: { url: string; freeTrialInfo: null }[] }) => void;
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mocks.nativeLoad.mockImplementationOnce(async (options) => rejectNativeLoad(options, 403));
    const loading = player.playNow(tracks[0]!);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.request).toHaveBeenCalledTimes(2);

    await player.pause();
    finish({ data: [{ url: freshUrl, freeTrialInfo: null }] });
    await loading;

    expect(mocks.nativeLoad).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: freshUrl, autoPlay: false }),
    );
    expect(status.state).toBe("paused");
  });
});
