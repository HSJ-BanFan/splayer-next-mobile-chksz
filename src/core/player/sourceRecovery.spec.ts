import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerEvent, Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  load: vi.fn(),
  play: vi.fn(),
  pause: vi.fn(),
  seek: vi.fn(),
  stop: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@/apis/netease", () => ({ netease: {}, neteaseCall: mocks.request }));
vi.mock("@/apis/song/qqmusic", () => ({ resolveQQMusicUrl: vi.fn() }));
vi.mock("@/apis/song/kugou", () => ({ resolveKugouUrl: vi.fn() }));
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

const tracks: Track[] = ["current", "next", "last"].map((id) => ({
  id,
  title: id,
  source: "netease",
  artists: [{ name: "测试歌手" }],
  duration: 180000,
}));
const oldUrl = "https://music.example/current?token=expired";
const newUrl = "https://music.example/current?token=fresh";
const resumePosition = 42000;
const sourceFailure = {
  type: "sourceError",
  data: { error: "MEDIA_URL_EXPIRED", position: resumePosition, generation: 1, httpStatus: 403 },
} satisfies PlayerEvent;

let player: typeof import("./index");
let events: typeof import("./events");
let playback: typeof import("@/services/playback");
let status: ReturnType<typeof import("@/stores/status").useStatusStore>;
let media: ReturnType<typeof import("@/stores/media").useMediaStore>;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  const { createPinia, setActivePinia } = await import("pinia");
  setActivePinia(createPinia());
  Object.assign(window, {
    api: {
      player: {
        load: mocks.load,
        play: mocks.play,
        pause: mocks.pause,
        seek: mocks.seek,
        stop: mocks.stop,
      },
      download: { lookup: async () => null },
      nowPlaying: { update: vi.fn() },
    },
  });
  mocks.load.mockResolvedValue({
    success: true,
    data: { detail: {}, mediaInfo: { duration: 180000 } },
  });
  mocks.play.mockResolvedValue({ success: true });
  mocks.pause.mockResolvedValue({ success: true });
  mocks.seek.mockResolvedValue({ success: true });
  mocks.stop.mockResolvedValue({ success: true });
  mocks.request.mockResolvedValue({ data: [{ url: newUrl, freeTrialInfo: null }] });
  const queue = await import("@/stores/queue");
  queue.setQueue(tracks);
  status = (await import("@/stores/status")).useStatusStore();
  media = (await import("@/stores/media")).useMediaStore();
  media.setTrack(tracks[0]!);
  status.playIndex = 0;
  status.state = "paused";
  status.position = resumePosition;
  status.duration = 180000;
  status.currentSource = oldUrl;
  playback = await import("@/services/playback");
  playback.setDuration(180000);
  playback.setCurrentTime(resumePosition, { force: true });
  playback.setPlaying(false);
  player = await import("./index");
  events = await import("./events");
});

afterEach(async () => {
  // 清掉跨用例挂在 window 上的断网重试监听，避免 resetModules 后旧模块残留监听串扰下一条用例
  await player.stop();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("在线歌曲暂停后地址失效恢复", () => {
  it("暂停数小时后恢复，重新获取官方地址并从原进度续播当前歌曲", async () => {
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(playback.getCurrentTime()).toBe(resumePosition);
    expect(mocks.request).not.toHaveBeenCalled();

    await player.play();
    let finish!: (result: unknown) => void;
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(0);
    expect(status.trackLoading).toBe(true);
    await events.handleEvent({
      type: "status",
      data: {
        state: "stopped",
        position: resumePosition,
        duration: 180000,
        volume: 1,
        speed: 1,
        isFinished: false,
      },
    });
    finish({ data: [{ url: newUrl, freeTrialInfo: null }] });
    await recovery;

    expect(mocks.request).toHaveBeenCalledExactlyOnceWith(
      "song_url",
      { id: "current", level: "exhigh" },
      { notifyAuthFailure: false },
    );
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
      newUrl,
      expect.objectContaining({ autoPlay: true, startPosition: resumePosition }),
    );
    expect(mocks.seek).not.toHaveBeenCalled();
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(media.track?.id).toBe("current");
    expect(status.playIndex).toBe(0);
    expect(status.currentSource).toBe(newUrl);
    expect(status.state).toBe("playing");
    expect(status.position).toBe(resumePosition);
    expect(playback.getCurrentTime()).toBe(resumePosition);
    expect(status.trackLoading).toBe(false);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("保持暂停时收到源失效，刷新地址和进度但不自动播放", async () => {
    await events.handleEvent(sourceFailure);
    expect(status.state).toBe("paused");
    expect(status.position).toBe(resumePosition);
    expect(media.track?.id).toBe("current");
    expect(mocks.load).toHaveBeenCalledWith(
      newUrl,
      expect.objectContaining({ startPosition: resumePosition }),
    );
    expect(mocks.play).not.toHaveBeenCalled();
  });

  it.each([false, true])("重新取址仍无音源时保留当前歌曲，恢复播放=%s", async (resume) => {
    if (resume) await player.play();
    mocks.request.mockResolvedValueOnce({ data: [{ url: null, fee: 0 }] });
    await events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(2000);
    expect(media.track?.id).toBe("current");
    expect(status.state).toBe("paused");
    expect(mocks.request.mock.calls.map((call) => call[1].id)).toEqual(["current"]);
    expect(mocks.seek).not.toHaveBeenCalled();
  });

  it.each(["停止", "切歌"])("取址期间手动%s，旧地址返回后不复活旧歌曲", async (action) => {
    await player.play();
    let finish!: (result: unknown) => void;
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(0);
    if (action === "停止") await player.stop();
    else await player.nextTrack();
    mocks.load.mockClear();
    mocks.play.mockClear();
    finish({ data: [{ url: newUrl, freeTrialInfo: null }] });
    await recovery;
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.seek).not.toHaveBeenCalled();
    expect(mocks.play).not.toHaveBeenCalled();
    expect(status.state).toBe(action === "停止" ? "stopped" : "playing");
    expect(media.track?.id).toBe(action === "停止" ? "current" : "next");
  });

  it("换源加载期间手动停止，迟到的加载响应不能重新播放", async () => {
    await player.play();
    let finish!: (result: unknown) => void;
    mocks.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.load).toHaveBeenCalledOnce();
    await player.stop();
    mocks.load.mockClear();
    mocks.play.mockClear();
    finish({ success: true, data: { detail: {}, mediaInfo: { duration: 180000 } } });
    await recovery;
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.play).not.toHaveBeenCalled();
    expect(status.state).toBe("stopped");
  });

  it.each([false, true])("重新取址期间用户暂停，音源可用=%s 时仍保持暂停", async (available) => {
    await player.play();
    let finish!: (result: unknown) => void;
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(0);
    await player.pause();
    mocks.play.mockClear();
    finish({ data: [{ url: available ? newUrl : null, freeTrialInfo: null }] });
    await recovery;
    expect(mocks.play).not.toHaveBeenCalled();
    expect(status.state).toBe("paused");
    expect(status.position).toBe(resumePosition);
    expect(media.track?.id).toBe("current");
  });

  it("同一个原生故障只重新取址一次，过期换址成功后不提示", async () => {
    await events.handleEvent(sourceFailure);
    await events.handleEvent(sourceFailure);
    expect(mocks.request).toHaveBeenCalledOnce();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("按接口有效期静默换址重播，直接从本曲开头加载", async () => {
    const start = Date.now();
    mocks.request.mockResolvedValueOnce({ data: [{ url: oldUrl, expi: 2 }] });
    expect(await player.reloadCurrentTrack(false)).toBe(true);
    expect(mocks.load).toHaveBeenCalledWith(
      oldUrl,
      expect.objectContaining({ refreshAt: start + 2000 }),
    );
    await player.play();
    await vi.advanceTimersByTimeAsync(2000);
    mocks.seek.mockResolvedValueOnce({ success: false, error: "MEDIA_URL_EXPIRED" });
    await player.restartCurrentTrack();
    expect(mocks.load).toHaveBeenLastCalledWith(
      newUrl,
      expect.objectContaining({ startPosition: 0, autoPlay: true }),
    );
    expect(mocks.seek).toHaveBeenCalledExactlyOnceWith(0, true);
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("没有有效期的 QQ 音乐地址遭拒时只刷新一次", async () => {
    const qq = vi.mocked((await import("@/apis/song/qqmusic")).resolveQQMusicUrl);
    qq.mockResolvedValue({ available: true, url: newUrl, isTrial: false });
    media.setTrack({ ...tracks[0]!, source: "qqmusic" });
    status.repeatMode = "one";
    await player.play();
    const failure = { ...sourceFailure.data, error: "PLAYBACK_FAILED" };
    await events.handleEvent({ type: "sourceError", data: failure });
    expect(mocks.load).toHaveBeenCalledWith(
      newUrl,
      expect.objectContaining({ autoPlay: true, startPosition: resumePosition }),
    );
    expect(mocks.toast).not.toHaveBeenCalled();
    await events.handleEvent({ type: "sourceError", data: { ...failure, generation: 2 } });
    expect(qq).toHaveBeenCalledOnce();
    expect(mocks.toast).toHaveBeenCalledOnce();
  });

  it("等待下一首取址期间暂停，加载时直接保持静音", async () => {
    const url = Promise.withResolvers<unknown>();
    mocks.request.mockReturnValueOnce(url.promise);
    const loading = player.nextTrack();
    await vi.advanceTimersByTimeAsync(0);
    await player.pause();
    url.resolve({ data: [{ url: newUrl }] });
    await loading;
    expect(mocks.load).toHaveBeenCalledWith(newUrl, expect.objectContaining({ autoPlay: false }));
    expect(status.state).toBe("paused");
  });

  it.each(["取址", "加载"])("换源%s期间先暂停再播放，最后一次操作生效", async (stage) => {
    const pending = Promise.withResolvers<unknown>();
    await player.play();
    if (stage === "取址") mocks.request.mockReturnValueOnce(pending.promise);
    else mocks.load.mockReturnValueOnce(pending.promise);
    const recovery = events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(0);
    await player.pause();
    await player.play();
    pending.resolve(
      stage === "取址"
        ? { data: [{ url: newUrl }] }
        : {
            success: true,
            data: {
              detail: {},
              mediaInfo: { duration: 180000 },
              playback: {
                position: resumePosition,
                state: "paused",
                speed: 1,
                timestamp: Date.now(),
              },
            },
          },
    );
    await recovery;
    if (stage === "取址") expect(mocks.load.mock.lastCall?.[1].autoPlay).toBe(true);
    else expect(mocks.play).toHaveBeenCalledTimes(2);
    expect(status.state).toBe("playing");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("过期预检后未取得新地址，保留正在播放的旧流与实际位置", async () => {
    await player.play();
    mocks.seek.mockResolvedValueOnce({ success: false, error: "MEDIA_URL_EXPIRED" });
    mocks.request.mockResolvedValueOnce({ data: [{ url: null, fee: 0 }] });
    await player.seek(65000);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.pause).not.toHaveBeenCalled();
    expect(status.state).toBe("playing");
    expect(status.position).toBe(resumePosition);
  });

  it.each([1, 2])("提前收到故障时仅恢复本次加载的代次 %s", async (generation) => {
    mocks.load.mockImplementationOnce(async () => {
      await events.handleEvent(sourceFailure);
      return { success: true, data: { generation, detail: {}, mediaInfo: { duration: 180000 } } };
    });
    await player.nextTrack();
    expect(mocks.load).toHaveBeenCalledTimes(generation === sourceFailure.data.generation ? 2 : 1);
    expect(status.state).toBe("playing");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("极短曲在加载响应前结束时只前进一首", async () => {
    mocks.load.mockImplementationOnce(async () => {
      await events.handleEvent({ type: "ended", generation: 7 });
      return { success: true, data: { generation: 7, detail: {}, mediaInfo: { duration: 1 } } };
    });
    await player.nextTrack();
    await vi.advanceTimersByTimeAsync(0);
    expect(media.track?.id).toBe("last");
    expect(mocks.load).toHaveBeenCalledTimes(2);
  });

  it("外部定位等待换源完成后返回成功", async () => {
    const respond = vi.fn();
    window.api.player.respondSeek = respond;
    await player.play();
    mocks.seek.mockResolvedValueOnce({ success: false, error: "MEDIA_URL_EXPIRED" });
    await events.handleEvent({ type: "seekTo", data: { position: 65000, requestId: "seek-1" } });
    expect(mocks.load).toHaveBeenCalledWith(
      newUrl,
      expect.objectContaining({ autoPlay: true, startPosition: 65000 }),
    );
    expect(respond).toHaveBeenCalledExactlyOnceWith("seek-1", true);
  });

  it.each(["NETWORK_ERROR", "NETWORK_TIMEOUT"])(
    "播放在途遇到 %s 时重取地址并从断流位置续播，进度未推进时不无限重试",
    async (errorCode) => {
      await player.play();
      await events.handleEvent({
        type: "sourceError",
        data: { error: errorCode, position: resumePosition, generation: 1 },
      });

      expect(mocks.request).toHaveBeenCalledOnce();
      expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
        newUrl,
        expect.objectContaining({ autoPlay: true, startPosition: resumePosition }),
      );
      expect(status.state).toBe("playing");
      expect(mocks.toast).not.toHaveBeenCalled();

      // 同一位置再次断流（未推进进度）不再循环重试，提示后停下
      await events.handleEvent({
        type: "sourceError",
        data: { error: errorCode, position: resumePosition, generation: 2 },
      });
      expect(mocks.request).toHaveBeenCalledOnce();
      expect(mocks.toast).toHaveBeenCalledOnce();
    },
  );

  it("在途断流恢复并继续推进进度后，后续再次断流仍可重新恢复", async () => {
    await player.play();
    await events.handleEvent({
      type: "sourceError",
      data: { error: "NETWORK_ERROR", position: resumePosition, generation: 1 },
    });
    expect(mocks.load).toHaveBeenCalledTimes(1);

    // 恢复后正常推进进度，清除上一次恢复记录
    await events.handleEvent({
      type: "position",
      data: { position: resumePosition + 15000, duration: 180000 },
    });

    await events.handleEvent({
      type: "sourceError",
      data: { error: "NETWORK_TIMEOUT", position: resumePosition + 20000, generation: 2 },
    });
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(mocks.load).toHaveBeenLastCalledWith(
      newUrl,
      expect.objectContaining({ autoPlay: true, startPosition: resumePosition + 20000 }),
    );
    expect(status.state).toBe("playing");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("原生自动切歌后重置恢复状态，新曲遇源错误不被前曲的 sourceRecovery 误拦截", async () => {
    await player.play();
    // 前曲经历过一次在途恢复（哪怕没推进进度就自动切到下一首）
    await events.handleEvent({
      type: "sourceError",
      data: { error: "NETWORK_ERROR", position: resumePosition, generation: 1 },
    });
    expect(mocks.request).toHaveBeenCalledTimes(1);

    // 原生直接无缝切到队列里的下一首
    await events.handleEvent({
      type: "trackAdvanced",
      data: { mediaId: "next", repeat: false },
    });
    expect(media.track?.id).toBe("next");

    // 新曲紧接着遇到源错误（如预置直链失效或瞬断），必须重新取址恢复而不是被前曲的 sourceRecovery 跳过
    await events.handleEvent({
      type: "sourceError",
      data: { error: "NETWORK_ERROR", position: 0, generation: 2 },
    });
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(status.state).toBe("playing");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("播放在途断网导致首次重取失败时，退避等待并在联网事件到来后自动从断点续播", async () => {
    await player.play();
    mocks.request.mockRejectedValueOnce(new Error("network offline"));

    await events.handleEvent({
      type: "sourceError",
      data: { error: "NETWORK_ERROR", position: resumePosition, generation: 1 },
    });
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.load).not.toHaveBeenCalled();
    // 断网重试期间先静默，不等同于永久失败
    expect(mocks.toast).not.toHaveBeenCalled();

    // 模拟手机走出电梯重新联网
    mocks.request.mockResolvedValueOnce({ data: [{ url: newUrl, freeTrialInfo: null }] });
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
      newUrl,
      expect.objectContaining({ autoPlay: true, startPosition: resumePosition }),
    );
    expect(status.state).toBe("playing");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("断网等待自动续播期间用户主动暂停，联网后不再擅自起播", async () => {
    await player.play();
    mocks.request.mockRejectedValueOnce(new Error("network offline"));

    await events.handleEvent({
      type: "sourceError",
      data: { error: "NETWORK_TIMEOUT", position: resumePosition, generation: 1 },
    });
    await player.pause();

    mocks.request.mockResolvedValueOnce({ data: [{ url: newUrl, freeTrialInfo: null }] });
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("持续断网耗尽退避轮次后提示一次错误，稍后重新联网仍可自动续播", async () => {
    await player.play();
    mocks.request.mockRejectedValue(new Error("still offline"));

    await events.handleEvent({
      type: "sourceError",
      data: { error: "NETWORK_ERROR", position: resumePosition, generation: 1 },
    });
    // 首次失败 + 4 轮退避（2s / 5s / 10s / 20s）全部离线
    await vi.advanceTimersByTimeAsync(2_000 + 5_000 + 10_000 + 20_000);
    expect(mocks.request).toHaveBeenCalledTimes(5);
    expect(mocks.toast).toHaveBeenCalledTimes(1);

    // 2 分钟后网络恢复，监听仍在 10 分钟窗口内，收到 online 立刻续播
    mocks.request.mockResolvedValueOnce({ data: [{ url: newUrl, freeTrialInfo: null }] });
    await vi.advanceTimersByTimeAsync(120_000);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
      newUrl,
      expect.objectContaining({ autoPlay: true, startPosition: resumePosition }),
    );
    expect(status.state).toBe("playing");
  });

  it("联网恢复时若取址接口或插件仍在冷却期，未报 403/410 的断流会兜底复用原直链从断点续播", async () => {
    await player.play();
    mocks.request.mockRejectedValue(new Error("plugin cooldown"));

    await events.handleEvent({
      type: "sourceError",
      data: { error: "NETWORK_ERROR", position: resumePosition, generation: 1 },
    });
    expect(mocks.load).not.toHaveBeenCalled();

    // 联网恢复事件触发时取址仍失败，回退复用断流前未失效的 oldUrl
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
      oldUrl,
      expect.objectContaining({ autoPlay: true, startPosition: resumePosition }),
    );
    expect(status.state).toBe("playing");
  });

  it("经通知栏/锁屏/蓝牙直接恢复播放后同步 playRequested，曲尾能续播且 403 刷新按自动播放恢复", async () => {
    await player.play();
    await player.pause();
    expect(player.shouldContinuePlayback()).toBe(false);

    // 模拟外部控制器直接拉起原生播放（未调用渲染层 player.play()）
    await events.handleEvent({
      type: "status",
      data: {
        state: "playing",
        position: resumePosition,
        duration: 180000,
        volume: 1,
        speed: 1,
        isFinished: false,
      },
    });
    expect(player.shouldContinuePlayback()).toBe(true);

    // 403 触发源恢复时必须带 autoPlay: true，而不是被旧的 playRequested=false 暂停在 0:00
    await events.handleEvent({
      type: "sourceError",
      data: { error: "MEDIA_URL_REJECTED", httpStatus: 403, position: 0, generation: 1 },
    });
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
      newUrl,
      expect.objectContaining({ autoPlay: true }),
    );
    expect(status.state).toBe("playing");

    // 曲尾 ended 时也应正常推进到下一首
    await events.handleEvent({ type: "ended", generation: 1 });
    expect(media.track?.id).toBe("next");
  });

  it("渲染层主动暂停尚未落盘期间，迟到的原生 playing 状态不会反写播放意图", async () => {
    await player.play();
    const pendingPause = Promise.withResolvers<{ success: boolean }>();
    mocks.pause.mockReturnValueOnce(pendingPause.promise);

    const pausing = player.pause();
    await events.handleEvent({
      type: "status",
      data: {
        state: "playing",
        position: resumePosition,
        duration: 180000,
        volume: 1,
        speed: 1,
        isFinished: false,
      },
    });
    pendingPause.resolve({ success: true });
    await pausing;

    expect(player.shouldContinuePlayback()).toBe(false);
  });

  it("原生预置自动切到新歌后清空前曲直链，且起播即 403 刷新失败时自动跳过到再下一首", async () => {
    await player.play();
    expect(status.currentSource).toBe(oldUrl);

    await events.handleEvent({
      type: "trackAdvanced",
      data: { mediaId: "next", repeat: false },
    });
    expect(media.track?.id).toBe("next");
    expect(status.currentSource).toBeNull();

    // 预置的 next 起播即 403，且重新解析 next 依然拿不到直链
    mocks.request.mockResolvedValueOnce({ data: [{ url: null, fee: 0 }] });
    await events.handleEvent({
      type: "sourceError",
      data: { error: "MEDIA_URL_REJECTED", httpStatus: 403, position: 0, generation: 1 },
    });
    await vi.advanceTimersByTimeAsync(1500);

    // 应自动跳到队列中的 last 并起播，而不是停死在 next 的 0:00
    expect(media.track?.id).toBe("last");
    expect(mocks.load).toHaveBeenCalledWith(newUrl, expect.objectContaining({ autoPlay: true }));
    expect(status.state).toBe("playing");
  });

  it("切到下一首加载阶段遇到瞬时超时时挂起断网恢复重试，联网后自动起播下一首", async () => {
    await player.play();
    mocks.load.mockResolvedValueOnce({ success: false, error: "NETWORK_TIMEOUT" });

    await player.nextTrack();
    expect(media.track?.id).toBe("next");
    expect(mocks.toast).toHaveBeenCalledOnce();

    // 网络恢复事件到达，自动重试起播下一首
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(status.state).toBe("playing");
    expect(mocks.toast).toHaveBeenCalledOnce();
  });
});
