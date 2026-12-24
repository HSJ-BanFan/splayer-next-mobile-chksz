import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  show: vi.fn(),
  hide: vi.fn(),
  isShowing: vi.fn(),
  requestPermission: vi.fn(),
  listeners: new Map<string, (payload: unknown) => void>(),
}));

vi.mock("../plugins/lyricOverlay", () => ({
  lyricOverlayPlugin: {
    show: native.show,
    hide: native.hide,
    isShowing: native.isShowing,
    requestPermission: native.requestPermission,
  },
  onLyricOverlayEvent: (eventName: string, handler: (payload: unknown) => void) => {
    native.listeners.set(eventName, handler);
    return () => {};
  },
}));

vi.mock("@/i18n", () => ({
  default: { global: { t: (key: string) => key } },
}));

vi.mock("@/composables/useToast", () => ({
  toast: { warning: vi.fn() },
}));

import {
  createDesktopLyricApi,
  onDesktopLyricVisibilityChange,
  showDesktopLyricOverlay,
} from "./desktop-lyric";

describe("桌面歌词浮窗设置同步", () => {
  let store: { locked: boolean };
  let visibility: boolean[];
  let emitted: string[];
  const configSet = vi.fn(() => Promise.resolve());

  beforeEach(() => {
    store = { locked: true };
    visibility = [];
    emitted = [];
    configSet.mockClear();
    native.show.mockReset();
    native.hide.mockReset();
    native.isShowing.mockReset();
    native.requestPermission.mockReset();
    (window as unknown as { api: { config: { set: typeof configSet } } }).api = {
      config: { set: configSet },
    };
    createDesktopLyricApi().onConfigChange((patch) => {
      const { locked } = patch as unknown as { locked: boolean };
      emitted.push(`config:${locked}`);
      Object.assign(store, patch);
    });
    onDesktopLyricVisibilityChange((open) => {
      visibility.push(open);
      if (open) emitted.push(`visible:${store.locked}`);
    });
  });

  it("show 成功先写入解锁，再启动同步，事件晚到也不会用旧 locked 再锁回去", async () => {
    native.show.mockResolvedValue({ ok: true });

    await expect(showDesktopLyricOverlay()).resolves.toEqual({ ok: true });

    expect(visibility).toEqual([true]);
    expect(store.locked).toBe(false);
    expect(emitted).toEqual(["config:false", "visible:false"]);
    expect(configSet).toHaveBeenLastCalledWith("desktopLyric.locked", false);

    native.listeners.get("lockChanged")?.({ locked: false });
    expect(store.locked).toBe(false);
    expect(emitted).toEqual(["config:false", "visible:false", "config:false"]);
  });

  it("原生锁定事件会同时更新内存设置并落盘", () => {
    native.listeners.get("lockChanged")?.({ locked: true });

    expect(store.locked).toBe(true);
    expect(configSet).toHaveBeenLastCalledWith("desktopLyric.locked", true);
  });

  it("show 失败不会伪造解锁快照", async () => {
    native.show.mockResolvedValue({ ok: false, error: "window-rejected" });

    const result = await showDesktopLyricOverlay();

    expect(result).toEqual({ ok: false, error: "window-rejected" });
    expect(store.locked).toBe(true);
    expect(configSet).not.toHaveBeenCalled();
    expect(visibility).not.toContain(true);
  });
});
