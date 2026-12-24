import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingItem } from "@/types/settings-schema";

const mocks = vi.hoisted(() => ({
  platform: "android",
  orientation: "horizontal" as "horizontal" | "vertical",
  can: (capability: string) => capability === "desktopLyric",
}));

vi.mock("@/platform/capabilities", () => ({
  get platform() {
    return mocks.platform;
  },
  can: (capability: string) => mocks.can(capability),
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    system: {
      desktopLyric: {
        get orientation() {
          return mocks.orientation;
        },
      },
    },
  }),
}));

vi.mock("@/utils/config", () => ({ isMac: false }));
vi.mock("~icons/lucide/monitor", () => ({ default: {} }));

/** 在当前模拟平台下重新加载分类模块 */
const loadDesktopLyricItems = async (): Promise<SettingItem[]> => {
  vi.resetModules();
  const category = (await import("./externalLyric")).default;
  return category.sections!.find((section) => section.id === "desktopLyric")!.items;
};

const optionValues = (item: SettingItem): Array<string | number | boolean> => {
  const source = typeof item.options === "function" ? item.options() : item.options;
  return (source ?? []).map((option) => option.value);
};

describe("Android 外部歌词能力裁剪接线", () => {
  beforeEach(() => {
    mocks.platform = "android";
    mocks.orientation = "horizontal";
  });

  it("横排隐藏逐字、双行与两端对齐并改用两档字重", async () => {
    const items = await loadDesktopLyricItems();
    const getItem = (key: string) => items.find((item) => item.key === key)!;

    expect(getItem("desktopLyricEnabled").visible).toBeUndefined();
    expect(getItem("desktopLyricFontSize").visible).toBeUndefined();
    expect(getItem("desktopLyricFontWeight").type).toBe("custom");
    expect(getItem("desktopLyricFontWeight").component).toBeDefined();
    expect(getItem("desktopLyricFontWeight").descriptionKey).toBe(
      "settings.desktopLyricFontWeight.androidDescription",
    );
    expect(getItem("desktopLyricWordByWord").visible?.()).toBe(false);
    expect(getItem("desktopLyricDoubleLine").visible?.()).toBe(false);
    expect(optionValues(getItem("desktopLyricAlign"))).toEqual(["left", "center", "right"]);
    expect(getItem("desktopLyricAnimation").visible?.() ?? true).toBe(true);
    expect(getItem("desktopLyricOrientation").visible).toBeUndefined();
    expect(getItem("desktopLyricPlayedColor").visible).toBeUndefined();
  });

  it("竖排恢复原生真实消费的双行开关", async () => {
    mocks.orientation = "vertical";
    const items = await loadDesktopLyricItems();
    const doubleLine = items.find((item) => item.key === "desktopLyricDoubleLine")!;
    const wordByWord = items.find((item) => item.key === "desktopLyricWordByWord")!;
    expect(doubleLine.visible?.()).toBe(true);
    expect(wordByWord.visible?.()).toBe(false);
  });

  it("桌面保持原有字重滑条、全部对齐选项与动画", async () => {
    mocks.platform = "win32";
    const items = await loadDesktopLyricItems();
    const getItem = (key: string) => items.find((item) => item.key === key)!;

    expect(getItem("desktopLyricFontWeight").type).toBe("slider");
    expect(getItem("desktopLyricWordByWord").visible?.()).toBe(true);
    expect(getItem("desktopLyricDoubleLine").visible?.()).toBe(true);
    expect(optionValues(getItem("desktopLyricAlign"))).toContain("justify");
    expect(getItem("desktopLyricAnimation").visible?.() ?? true).toBe(true);
  });
});
