import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

const recordPlay = vi.fn();
const autoCloseMock = vi.hoisted(() => ({
  onTrackEnded: vi.fn(() => false),
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    lyric: { cjkTransform: "none", autoGenerateWordByWord: false },
    system: { player: { autoPlay: false, rememberLastTrack: true } },
  }),
}));
vi.mock("@/services/lyric/loader", () => ({ watchLyricPreference: vi.fn() }));
vi.mock("@/services/autoClose", () => ({
  onTrackEnded: autoCloseMock.onTrackEnded,
}));

const track: Track = {
  id: "loop",
  title: "循环歌曲",
  source: "local",
  path: "C:/music/loop.flac",
  artists: [],
  duration: 10000,
};

let cleanup: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));
  vi.resetModules();
  sessionStorage.clear();
  recordPlay.mockReset();
  autoCloseMock.onTrackEnded.mockReset();
  autoCloseMock.onTrackEnded.mockReturnValue(false);
  Object.assign(window, {
    api: { stats: { recordPlay }, nowPlaying: { update: vi.fn() } },
  });
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.clearAllTimers();
  vi.useRealTimers();
});

const boot = async () => {
  const { createPinia, setActivePinia } = await import("pinia");
  setActivePinia(createPinia());
  const status = (await import("@/stores/status")).useStatusStore();
  const media = (await import("@/stores/media")).useMediaStore();
  const stats = await import("./stats");
  const { nextTick } = await import("vue");
  stats.installPlayStats();
  cleanup = () => stats.disposePlayStats();
  return { status, media, stats, nextTick };
};

describe("普通列表被定时关闭停在曲尾后的统计恢复", () => {
  it("先结算旧轮，再为同曲恢复建立暂停占位，恢复后累计整段", async () => {
    const { status, media, stats, nextTick } = await boot();
    const { settleTrackEnd } = await import("./settlement");
    media.setTrack(track);
    status.state = "playing";
    await nextTick();
    vi.advanceTimersByTime(6000);

    autoCloseMock.onTrackEnded.mockReturnValueOnce(true);
    expect(settleTrackEnd()).toEqual({ stopByTimer: true, repeatOne: false });

    expect(recordPlay).toHaveBeenCalledTimes(1);
    expect(recordPlay).toHaveBeenLastCalledWith(
      expect.objectContaining({ track, listenedMs: 6000 }),
    );
    expect(stats.peekLivePlay()).toBeNull();

    vi.advanceTimersByTime(10000);
    expect(stats.peekLivePlay()).toBeNull();

    status.state = "paused";
    await nextTick();
    status.state = "playing";
    await nextTick();
    vi.advanceTimersByTime(5000);

    expect(stats.peekLivePlay()).toMatchObject({ track, listenedMs: 5000 });
  });

  it("心动模式下即使 repeatMode 为 one，settleTrackEnd 也必须返回 repeatOne: false", async () => {
    const { status } = await boot();
    const { settleTrackEnd } = await import("./settlement");
    status.repeatMode = "one";
    status.heartMode = true;
    status.fmMode = false;

    expect(settleTrackEnd()).toEqual({ stopByTimer: false, repeatOne: false });
  });
});

describe("单曲循环的播放统计轮次", () => {
  it("定时关闭拦下重播时先结算上一圈，再为待恢复同曲建立不提前计时的暂停会话", async () => {
    const { status, media, stats, nextTick } = await boot();
    media.setTrack(track);
    status.state = "playing";
    await nextTick();
    vi.advanceTimersByTime(6000);

    stats.onTrackEnded(false, true);

    expect(recordPlay).toHaveBeenCalledTimes(1);
    expect(recordPlay).toHaveBeenLastCalledWith(
      expect.objectContaining({
        track,
        listenedMs: 6000,
      }),
    );
    expect(stats.peekLivePlay()).toBeNull();

    vi.advanceTimersByTime(10000);
    expect(stats.peekLivePlay()).toBeNull();

    status.state = "paused";
    await nextTick();
    status.state = "playing";
    await nextTick();
    vi.advanceTimersByTime(5000);

    expect(stats.peekLivePlay()).toMatchObject({
      track,
      listenedMs: 5000,
    });
  });

  it("没有定时关闭时单曲循环仍把每圈断成独立会话", async () => {
    const { status, media, stats, nextTick } = await boot();
    media.setTrack(track);
    status.state = "playing";
    await nextTick();
    vi.advanceTimersByTime(6000);
    expect(stats.peekLivePlay()).toMatchObject({ listenedMs: 6000 });

    stats.onTrackEnded(true);

    expect(recordPlay).toHaveBeenCalledTimes(1);
    expect(recordPlay).toHaveBeenLastCalledWith(expect.objectContaining({ listenedMs: 6000 }));
    expect(stats.peekLivePlay()).toBeNull();

    vi.advanceTimersByTime(5000);
    expect(stats.peekLivePlay()).toMatchObject({ listenedMs: 5000 });

    stats.onTrackEnded(false);
    expect(recordPlay).toHaveBeenCalledTimes(2);
    expect(recordPlay).toHaveBeenLastCalledWith(expect.objectContaining({ listenedMs: 5000 }));
    expect(stats.peekLivePlay()).toBeNull();
  });
});
