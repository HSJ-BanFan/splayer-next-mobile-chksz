import { afterEach, describe, expect, it, vi } from "vitest";
import { onImageRecovery, requestImageRecovery } from "./imageReadiness";

let stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("共享封面恢复调度", () => {
  it("多张图片的失败重试合并到同一个定时器", () => {
    vi.useFakeTimers();
    const first = vi.fn();
    const second = vi.fn();
    stops.push(onImageRecovery(first), onImageRecovery(second));

    requestImageRecovery("retry", 120);
    requestImageRecovery("retry", 120);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(119);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(first).toHaveBeenCalledExactlyOnceWith("retry");
    expect(second).toHaveBeenCalledExactlyOnceWith("retry");
  });

  it("前台恢复优先执行，迟到的重试请求不会降级排队的恢复", () => {
    vi.useFakeTimers();
    const handler = vi.fn();
    stops.push(onImageRecovery(handler));

    requestImageRecovery("retry", 120);
    requestImageRecovery("foreground", 0);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(0);
    expect(handler).toHaveBeenCalledExactlyOnceWith("foreground");
    vi.advanceTimersByTime(120);
    expect(handler).toHaveBeenCalledTimes(1);

    requestImageRecovery("foreground", 0);
    requestImageRecovery("retry", 120);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(0);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenLastCalledWith("foreground");
    vi.advanceTimersByTime(120);
    expect(handler).toHaveBeenCalledTimes(2);
  });
});
