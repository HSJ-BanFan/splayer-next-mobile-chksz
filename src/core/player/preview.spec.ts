import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  status: { state: "playing" },
  begin: vi.fn(),
  end: vi.fn(),
  pause: vi.fn(),
  play: vi.fn(),
  invalidated: null as ((token: string) => void) | null,
  unsubscribe: vi.fn(),
}));
vi.mock("@/stores/status", () => ({ useStatusStore: () => mocks.status }));
vi.mock("@/services/playback", () => ({ setPlaying: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.status.state = "playing";
  mocks.invalidated = null;
  mocks.begin.mockResolvedValue({
    success: true,
    data: { accepted: true, ownsPause: true, state: "paused" },
  });
  mocks.end.mockResolvedValue({ success: true, data: { state: "playing" } });
  Object.assign(window, {
    api: {
      player: {
        beginPreview: mocks.begin,
        endPreview: mocks.end,
        pause: mocks.pause,
        play: mocks.play,
        onPreviewInvalidated: (callback: (token: string) => void) => {
          mocks.invalidated = callback;
          return mocks.unsubscribe;
        },
      },
    },
  });
});
afterEach(() => {
  mocks.invalidated = null;
});

describe("主播放预览暂停归属", () => {
  it("专用桥恢复不调用用户 play 或 pause，旧 token 不影响当前归属", async () => {
    const preview = await import("./preview");
    expect(await preview.beginPreviewOwnership("a", { track: 1, revision: 2 })).toBe(true);
    expect(mocks.status.state).toBe("paused");
    await preview.endPreviewOwnership("old", true, { track: 1, revision: 2 });
    expect(mocks.end).not.toHaveBeenCalled();
    await preview.endPreviewOwnership("a", true, { track: 1, revision: 2 });
    expect(mocks.end).toHaveBeenCalledExactlyOnceWith("a", true);
    expect(mocks.status.state).toBe("playing");
    expect(mocks.play).not.toHaveBeenCalled();
    expect(mocks.pause).not.toHaveBeenCalled();
  });

  it.each([
    { track: 2, revision: 2 },
    { track: 1, revision: 3 },
  ])("歌曲或意图变化只归还而不恢复 %j", async (identity) => {
    const preview = await import("./preview");
    await preview.beginPreviewOwnership("a", { track: 1, revision: 2 });
    await preview.endPreviewOwnership("a", true, identity);
    expect(mocks.end).toHaveBeenCalledWith("a", false);
  });

  it("原音乐已暂停不能获得恢复许可", async () => {
    mocks.begin.mockResolvedValue({
      success: true,
      data: { accepted: true, ownsPause: false, state: "paused" },
    });
    const preview = await import("./preview");
    await preview.beginPreviewOwnership("a", { track: 1, revision: 2 });
    await preview.endPreviewOwnership("a", true, { track: 1, revision: 2 });
    expect(mocks.end).toHaveBeenCalledWith("a", false);
  });

  it("原生手动命令或硬中断立即撤销并通知当前语音", async () => {
    const preview = await import("./preview");
    const listener = vi.fn();
    const stop = preview.onPlaybackPreviewInvalidated(listener);
    await preview.beginPreviewOwnership("a", { track: 1, revision: 2 });
    mocks.invalidated!("a");
    await preview.endPreviewOwnership("a", true, { track: 1, revision: 2 });
    expect(listener).toHaveBeenCalledExactlyOnceWith("a");
    expect(mocks.end).toHaveBeenCalledExactlyOnceWith("a", false);
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
    stop();
  });

  it("暂停在途时撤销，迟到接受结果不会恢复或覆盖新意图", async () => {
    let resolve!: (value: unknown) => void;
    mocks.begin.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const preview = await import("./preview");
    const pending = preview.beginPreviewOwnership("a", { track: 1, revision: 2 });
    preview.invalidatePlaybackPreview();
    mocks.status.state = "stopped";
    resolve({ success: true, data: { accepted: true, ownsPause: true, state: "paused" } });
    expect(await pending).toBe(false);
    expect(mocks.status.state).toBe("stopped");
    expect(mocks.end.mock.calls.every(([, resume]) => resume === false)).toBe(true);
  });

  it("归还在途时新手动命令阻止迟到状态覆盖", async () => {
    let resolve!: (value: unknown) => void;
    mocks.end.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const preview = await import("./preview");
    await preview.beginPreviewOwnership("a", { track: 1, revision: 2 });
    const pending = preview.endPreviewOwnership("a", true, { track: 1, revision: 2 });
    preview.invalidatePlaybackPreview();
    mocks.status.state = "stopped";
    resolve({ success: true, data: { state: "playing" } });
    await pending;
    expect(mocks.status.state).toBe("stopped");
  });
});
