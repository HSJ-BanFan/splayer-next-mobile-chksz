import { createApp, watch } from "vue";
import { createPinia, setActivePinia } from "pinia";
import piniaPersistedstate from "pinia-plugin-persistedstate";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSystemConfig } from "@shared/defaults/settings";
import type { SystemConfig } from "@shared/types/settings";
import { useSettingsStore } from "@/stores/settings";

const mocks = vi.hoisted(() => ({
  getAll: vi.fn(),
  set: vi.fn(),
  reset: vi.fn(),
  replaceAll: vi.fn(),
  toastError: vi.fn(),
  setFadeDuration: vi.fn(),
}));

vi.mock("@/composables/useToast", () => ({ toast: { error: mocks.toastError } }));

beforeEach(() => {
  localStorage.clear();
  const pinia = createPinia().use(piniaPersistedstate);
  createApp({}).use(pinia);
  setActivePinia(pinia);
  mocks.set.mockReset();
  mocks.getAll.mockReset();
  mocks.reset.mockReset();
  mocks.replaceAll.mockReset();
  mocks.toastError.mockReset();
  mocks.setFadeDuration.mockReset().mockResolvedValue(undefined);
  Object.assign(window, {
    api: {
      config: {
        getAll: mocks.getAll,
        set: mocks.set,
        reset: mocks.reset,
        replaceAll: mocks.replaceAll,
      },
      player: { setFadeDuration: mocks.setFadeDuration },
      desktopLyric: { onConfigChange: vi.fn(() => () => {}) },
      dynamicIsland: { onConfigChange: vi.fn(() => () => {}) },
      window: {
        onDesktopLyricVisibilityChange: vi.fn(() => () => {}),
        onDynamicIslandVisibilityChange: vi.fn(() => () => {}),
        onTaskbarLyricVisibilityChange: vi.fn(() => () => {}),
        isDesktopLyricOpen: vi.fn(async () => false),
        isDynamicIslandOpen: vi.fn(async () => false),
        isTaskbarLyricOpen: vi.fn(async () => false),
      },
    },
  });
});

/** 模拟主进程返回的配置，数组使用非空真实值 */
const populatedConfig = (): SystemConfig => {
  const config = structuredClone(defaultSystemConfig);
  config.localLyric.repoDirs = ["D:/lyrics"];
  config.library.scanDirs = ["D:/Music"];
  config.player.equalizer.bands = [1, 0, 0, 0, 0, 0, 0, 0, 0, 2];
  config.player.androidAudioMode = "coexist";
  return config;
};

describe("系统配置同步", () => {
  it("内容未变的重新同步不产生任何响应式写入", async () => {
    const config = populatedConfig();
    mocks.getAll.mockImplementation(async () => structuredClone(config));
    const settings = useSettingsStore();
    await settings.syncSystem();
    expect(settings.system.player.androidAudioMode).toBe("coexist");

    const onChange = vi.fn();
    watch(() => settings.system, onChange, { deep: true, flush: "sync" });
    await settings.syncSystem();

    expect(onChange).not.toHaveBeenCalled();
  });

  it("只写入真实变化的字段，未变化的数组保持原引用", async () => {
    const config = populatedConfig();
    mocks.getAll.mockImplementation(async () => structuredClone(config));
    const settings = useSettingsStore();
    await settings.syncSystem();
    const scanDirs = settings.system.library.scanDirs;

    const onChange = vi.fn();
    watch(() => settings.system, onChange, { deep: true, flush: "sync" });
    config.localLyric.repoDirs = ["D:/lyrics", "E:/lyrics"];
    await settings.syncSystem();

    expect(onChange).toHaveBeenCalled();
    expect(settings.system.localLyric.repoDirs).toEqual(["D:/lyrics", "E:/lyrics"]);
    expect(settings.system.library.scanDirs).toBe(scanDirs);
  });
});

describe("系统配置保存与重置", () => {
  it("较早读取的快照不能覆盖已确认保存的配置", async () => {
    const settings = useSettingsStore();
    const stale = Promise.withResolvers<SystemConfig>();
    mocks.getAll.mockReturnValue(stale.promise);
    mocks.set.mockResolvedValue(undefined);
    const read = settings.syncSystem();
    await Promise.resolve();
    expect(mocks.getAll).toHaveBeenCalledOnce();

    expect(await settings.setSystem("localLyric.repoDirs", ["E:/lyrics"])).toBe(true);
    stale.resolve(populatedConfig());
    await read;
    expect(settings.system.localLyric.repoDirs).toEqual(["E:/lyrics"]);
  });

  it("失败的写入从未更新界面，也不会阻塞后续修改", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const settings = useSettingsStore();
    const deferred = Promise.withResolvers<void>();
    mocks.set.mockReturnValueOnce(deferred.promise);
    mocks.set.mockResolvedValueOnce(undefined);
    const first = settings.setSystem("update.channel", "beta");
    const second = settings.setSystem("update.channel", "nightly");
    await Promise.resolve();
    expect(settings.system.update.channel).toBe("stable");
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith("update.channel", "beta");

    deferred.reject(new Error("写盘失败"));
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(settings.system.update.channel).toBe("nightly");
    expect(mocks.toastError).toHaveBeenCalledOnce();
  });

  it("保存渐入时长后立即应用到播放器", async () => {
    const settings = useSettingsStore();
    mocks.set.mockResolvedValue(undefined);
    expect(await settings.setSystem("player.fadeDuration", 300)).toBe(true);
    expect(settings.system.player.fadeDuration).toBe(300);
    expect(mocks.setFadeDuration).toHaveBeenCalledExactlyOnceWith(300);
  });

  it("Android 适配器不返回快照时重置后重新读取配置", async () => {
    const settings = useSettingsStore();
    mocks.getAll.mockResolvedValueOnce(populatedConfig());
    await settings.syncSystem();
    settings.appearance.closeAction = "quit";
    settings.player.outputDevice = "external";
    settings.isDesktopLyricOpen = true;
    mocks.reset.mockResolvedValue(undefined);
    mocks.getAll.mockResolvedValueOnce(structuredClone(defaultSystemConfig));

    await settings.resetSystem();
    settings.$reset();
    settings.$persist();

    expect(settings.system.player.androidAudioMode).toBe("system");
    expect(settings.system.localLyric.repoDirs).toEqual([]);
    expect(settings.appearance.closeAction).toBe("hide");
    expect(settings.player.outputDevice).toBeNull();
    const saved = JSON.parse(localStorage.getItem("settings")!);
    expect(saved.appearance.closeAction).toBe("hide");
    expect(saved.player.outputDevice).toBeNull();
    expect(saved.system).toBeUndefined();
    expect(saved.isDesktopLyricOpen).toBeUndefined();
  });

  it("恢复备份后应用重新读取的完整配置", async () => {
    const settings = useSettingsStore();
    const backup = populatedConfig();
    backup.player.androidAudioMode = "resume" as never;
    mocks.replaceAll.mockResolvedValue(undefined);
    mocks.getAll.mockResolvedValueOnce(structuredClone(backup));

    await settings.restoreSystem({ any: "backup" });

    expect(mocks.replaceAll).toHaveBeenCalledWith({ any: "backup" });
    expect(settings.system.localLyric.repoDirs).toEqual(["D:/lyrics"]);
    expect(settings.system.player.androidAudioMode).toBe("system");
  });
});
