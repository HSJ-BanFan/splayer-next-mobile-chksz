import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  setAudioMode: vi.fn(),
  store: null as null | {
    systemLoaded: boolean;
    system: { player: { androidAudioMode: string } };
  },
}));

vi.mock("@/stores/settings", async () => {
  const { reactive } = await import("vue");
  const store = reactive({
    systemLoaded: false,
    system: { player: { androidAudioMode: "resume" } },
  });
  mocks.store = store;
  return { useSettingsStore: () => store };
});

vi.mock("./plugins/player", () => ({
  playerPlugin: { setAudioMode: mocks.setAudioMode },
}));

import { installAndroidAudioModeSync, normalizeAndroidAudioMode } from "./audio-mode";

/** 获取测试用设置 store */
const store = () => {
  if (!mocks.store) throw new Error("settings mock not ready");
  return mocks.store;
};

describe("Android 音频共存模式同步", () => {
  let stop: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.setAudioMode.mockResolvedValue(undefined);
    store().systemLoaded = false;
    store().system.player.androidAudioMode = "resume";
  });

  afterEach(() => {
    stop?.();
    stop = null;
  });

  it("未知模式回退默认打断后续播", () => {
    expect(normalizeAndroidAudioMode("coexist")).toBe("coexist");
    expect(normalizeAndroidAudioMode("resume")).toBe("system");
    expect(normalizeAndroidAudioMode("experimental")).toBe("experimental");
    expect(normalizeAndroidAudioMode("system")).toBe("system");
    expect(normalizeAndroidAudioMode("other")).toBe("system");
    expect(normalizeAndroidAudioMode(null)).toBe("system");
  });

  it("配置加载完成后再下发，并跟随设置项变化", async () => {
    stop = installAndroidAudioModeSync();
    await nextTick();
    expect(mocks.setAudioMode).not.toHaveBeenCalled();

    store().systemLoaded = true;
    await nextTick();
    expect(mocks.setAudioMode).toHaveBeenCalledTimes(1);
    expect(mocks.setAudioMode).toHaveBeenLastCalledWith({ mode: "system" });

    store().system.player.androidAudioMode = "coexist";
    await nextTick();
    expect(mocks.setAudioMode).toHaveBeenCalledTimes(2);
    expect(mocks.setAudioMode).toHaveBeenLastCalledWith({ mode: "coexist" });

    store().system.player.androidAudioMode = "invalid" as never;
    await nextTick();
    expect(mocks.setAudioMode).toHaveBeenLastCalledWith({ mode: "system" });
  });
});
