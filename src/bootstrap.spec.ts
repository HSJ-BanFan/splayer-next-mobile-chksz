import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";

const application = vi.hoisted(() => ({
  mountApplication: vi.fn(),
  startApplication: vi.fn(),
}));
vi.mock("./main", () => application);
vi.mock("./platform", () => ({ installPlatformBridge: vi.fn().mockResolvedValue(undefined) }));

let finishEntrance: () => void;
let finishMount: () => void;
let finishFade: () => void;
let animate: ReturnType<typeof vi.fn<Element["animate"]>>;
let ready: ReturnType<typeof vi.fn>;
let startupComplete: ReturnType<typeof vi.fn>;
let startupFailed: ReturnType<typeof vi.fn>;
let hidden: boolean;

/**
 * 模拟页面可见性变化并派发浏览器事件
 * @param value - 页面是否隐藏
 */
const setHidden = (value: boolean): void => {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  vi.resetModules();
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible"),
  });
  document.body.innerHTML =
    '<div id="app-loading"><img class="splash-logo entrance"><div class="entrance"></div><i></i></div><div id="app" inert aria-hidden="true"></div>';
  const entrance = new Promise<void>((resolve) => (finishEntrance = resolve));
  for (const element of document.querySelectorAll(".entrance")) {
    element.getAnimations = () => [{ finished: entrance } as unknown as Animation];
  }
  document.querySelector("img")!.decode = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { load: vi.fn().mockResolvedValue([]) },
  });
  const fade = new Promise<void>((resolve) => (finishFade = resolve));
  animate = vi
    .fn<Element["animate"]>()
    .mockReturnValue({ finished: fade, cancel: vi.fn() } as unknown as Animation);
  document.getElementById("app-loading")!.animate = animate;
  application.mountApplication.mockReturnValue(
    new Promise<void>((resolve) => (finishMount = resolve)),
  );
  ready = vi.fn().mockResolvedValue(undefined);
  startupComplete = vi.fn().mockResolvedValue(undefined);
  startupFailed = vi.fn();
  vi.stubGlobal("api", { window: { ready, startupComplete, startupFailed } });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => callback(0));
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("单窗口启动过渡", () => {
  it("隐藏态冷启动不等待入场或淡出动画，正常移交播放且不误报超时", async () => {
    vi.useFakeTimers();
    setHidden(true);
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn(() => 0),
    );
    await import("./bootstrap");
    await vi.waitFor(() => expect(application.mountApplication).toHaveBeenCalledOnce());
    finishMount();
    await vi.waitFor(() => expect(startupComplete).toHaveBeenCalledOnce());
    expect(application.startApplication).toHaveBeenCalledOnce();
    expect(document.getElementById("app-loading")).toBeNull();
    expect(document.getElementById("app")!.inert).toBe(false);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(startupFailed).not.toHaveBeenCalled();
  });

  it("入场等待期间隐藏页面会立即放行，不依赖已暂停的动画", async () => {
    await import("./bootstrap");
    await vi.waitFor(() => expect(application.mountApplication).toHaveBeenCalledOnce());
    finishMount();
    await flushPromises();
    expect(startupComplete).not.toHaveBeenCalled();
    setHidden(true);
    await flushPromises();
    expect(startupComplete).toHaveBeenCalledOnce();
    expect(application.startApplication).toHaveBeenCalledOnce();
    expect(startupFailed).not.toHaveBeenCalled();
  });

  it("淡出等待期间隐藏页面会立即完成启动并清理监听", async () => {
    const addListener = vi.spyOn(document, "addEventListener");
    const removeListener = vi.spyOn(document, "removeEventListener");
    await import("./bootstrap");
    await vi.waitFor(() => expect(application.mountApplication).toHaveBeenCalledOnce());
    finishEntrance();
    finishMount();
    await flushPromises();
    expect(animate).toHaveBeenCalledOnce();
    expect(startupComplete).not.toHaveBeenCalled();
    setHidden(true);
    await flushPromises();
    expect(startupComplete).toHaveBeenCalledOnce();
    expect(document.getElementById("app-loading")).toBeNull();
    for (const [type, listener] of addListener.mock.calls) {
      if (type === "visibilitychange") {
        expect(removeListener).toHaveBeenCalledWith(type, listener);
      }
    }
    setHidden(false);
    expect(startupFailed).not.toHaveBeenCalled();
  });

  it("隐藏放行后取消淡出动画不会产生未处理拒绝或启动失败", async () => {
    let rejectFade: (reason: Error) => void;
    const finished = new Promise<void>((_, reject) => {
      rejectFade = reject;
    });
    const cancel = vi.fn(() => rejectFade(new Error("动画取消")));
    animate.mockReturnValue({ finished, cancel } as unknown as Animation);
    setHidden(true);
    await import("./bootstrap");
    await vi.waitFor(() => expect(application.mountApplication).toHaveBeenCalledOnce());
    finishMount();
    await vi.waitFor(() => expect(startupComplete).toHaveBeenCalledOnce());
    await flushPromises();
    expect(cancel).toHaveBeenCalledOnce();
    expect(startupFailed).not.toHaveBeenCalled();
  });

  it("隐藏态真正挂载卡死仍报告超时并保留启动层", async () => {
    vi.useFakeTimers();
    setHidden(true);
    await import("./bootstrap");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(startupFailed).toHaveBeenCalledExactlyOnceWith(
      "启动超时：停在 mount（visibility=hidden）",
    );
    expect(startupComplete).not.toHaveBeenCalled();
    expect(application.startApplication).not.toHaveBeenCalled();
    expect(document.getElementById("app-loading")).not.toBeNull();
    finishMount();
    finishEntrance();
    finishFade();
    await vi.advanceTimersByTimeAsync(1);
  });

  it("首页先挂载时等待完整入场，淡出后才解锁界面并恢复播放", async () => {
    await import("./bootstrap");
    await vi.waitFor(() => expect(application.mountApplication).toHaveBeenCalledOnce());
    expect(ready).toHaveBeenCalledWith();
    finishMount();
    await flushPromises();
    expect(animate).not.toHaveBeenCalled();
    finishEntrance();
    await flushPromises();
    expect(animate).toHaveBeenCalledOnce();
    expect(document.getElementById("app")!.hasAttribute("inert")).toBe(true);
    expect(application.startApplication).not.toHaveBeenCalled();
    finishFade();
    await flushPromises();
    expect(document.getElementById("app-loading")).toBeNull();
    expect(document.getElementById("app")!.inert).toBe(false);
    expect(startupComplete).toHaveBeenCalledOnce();
    expect(application.startApplication).toHaveBeenCalledOnce();
  });

  it("入场先完成时保留启动层，直到首页挂载成功", async () => {
    await import("./bootstrap");
    await vi.waitFor(() => expect(application.mountApplication).toHaveBeenCalledOnce());
    finishEntrance();
    await flushPromises();
    expect(animate).not.toHaveBeenCalled();
    finishMount();
    await flushPromises();
    expect(animate).toHaveBeenCalledOnce();
    finishFade();
    await flushPromises();
  });

  it("减少动态效果时使用零时长淡出", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    await import("./bootstrap");
    await vi.waitFor(() => expect(application.mountApplication).toHaveBeenCalledOnce());
    finishEntrance();
    finishMount();
    await flushPromises();
    expect(animate).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ duration: 0 }),
    );
    finishFade();
    await flushPromises();
  });

  it("rAF 不派发时按预算兜底，仍推进到 load 与 mount", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn(() => 0),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await import("./bootstrap");
    await vi.advanceTimersByTimeAsync(500);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[boot]"));
    expect(application.mountApplication).toHaveBeenCalledOnce();
    expect(startupFailed).not.toHaveBeenCalled();
    finishEntrance();
    finishMount();
    await vi.advanceTimersByTimeAsync(500);
    expect(animate).toHaveBeenCalledOnce();
    finishFade();
    await vi.advanceTimersByTimeAsync(1);
    expect(startupComplete).toHaveBeenCalledOnce();
    expect(application.startApplication).toHaveBeenCalledOnce();
    expect(startupFailed).not.toHaveBeenCalled();
  });

  it("rAF 正常派发时按帧放行，不走兜底", async () => {
    const raf = vi.fn((callback: FrameRequestCallback) => callback(0));
    vi.stubGlobal("requestAnimationFrame", raf);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await import("./bootstrap");
    await vi.waitFor(() => expect(application.mountApplication).toHaveBeenCalledOnce());
    // 两次「等一帧」各只要两帧就够，且首帧等待没有落到定时器兜底
    expect(raf).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("[boot]"));
    expect(
      log.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.startsWith("[boot]"))
        .map((message) => message.split(" ")[1]),
    ).toEqual(["assets", "windowReady", "load", "mount"]);
    finishEntrance();
    finishMount();
    await vi.waitFor(() => expect(animate).toHaveBeenCalledOnce());
    expect(raf).toHaveBeenCalledTimes(4);
    finishFade();
    await flushPromises();
    expect(startupComplete).toHaveBeenCalledOnce();
    expect(application.startApplication).toHaveBeenCalledOnce();
  });

  it("初始化失败时保留启动层并报告错误，不暴露空界面", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("挂载失败");
    application.mountApplication.mockRejectedValue(error);
    await import("./bootstrap");
    await vi.waitFor(() => expect(startupFailed).toHaveBeenCalledWith(error.stack));
    expect(ready).toHaveBeenCalledExactlyOnceWith();
    expect(startupComplete).not.toHaveBeenCalled();
    expect(document.getElementById("app-loading")).not.toBeNull();
    expect(animate).not.toHaveBeenCalled();
    expect(application.startApplication).not.toHaveBeenCalled();
    finishEntrance();
  });
});
