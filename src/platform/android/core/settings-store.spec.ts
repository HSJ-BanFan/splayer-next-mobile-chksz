import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mirror = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../plugins/store", () => ({ storePlugin: { setPref: mirror } }));

describe("Android 音频策略持久化迁移", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
    vi.useFakeTimers();
    mirror.mockClear();
  });

  afterEach(() => vi.useRealTimers());

  it.each(["resume", "invalid", null])("载入 %s 后导出与落盘都是跟随系统", async (mode) => {
    localStorage.setItem(
      "splayer:settings",
      JSON.stringify({ player: { androidAudioMode: mode } }),
    );
    const settings = await import("./settings-store");
    expect(settings.loadConfig().player.androidAudioMode).toBe("system");
    expect(
      JSON.parse(localStorage.getItem(settings.SETTINGS_STORAGE_KEY)!).player.androidAudioMode,
    ).toBe("system");
    await vi.advanceTimersByTimeAsync(200);
    expect(JSON.parse(mirror.mock.lastCall![0].value).player.androidAudioMode).toBe("system");
  });

  it("导入旧值、直接写入、重置与显式实验选择保持一致", async () => {
    const settings = await import("./settings-store");
    settings.replaceConfig({ player: { androidAudioMode: "resume" } });
    expect(settings.getConfigValue("player.androidAudioMode")).toBe("system");
    settings.setConfigValue("player.androidAudioMode", "invalid");
    expect(settings.loadConfig().player.androidAudioMode).toBe("system");
    settings.replaceConfig({ player: { androidAudioMode: "experimental" } });
    expect(settings.loadConfig().player.androidAudioMode).toBe("experimental");
    settings.setConfigValue("player.androidAudioMode", "coexist");
    expect(
      JSON.parse(localStorage.getItem(settings.SETTINGS_STORAGE_KEY)!).player.androidAudioMode,
    ).toBe("coexist");
    settings.resetConfig();
    expect(settings.loadConfig().player.androidAudioMode).toBe("system");
  });
});
