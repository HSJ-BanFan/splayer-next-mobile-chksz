import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppearanceAvailability } from "@/settings/appearanceAvailability";
import { resolveAppearanceAvailability } from "@/settings/appearanceAvailability";
import appearanceCategory from "./appearance";

const mocks = vi.hoisted(() => ({
  availability: {} as AppearanceAvailability,
  layoutMode: "default",
  playerLayout: "classic",
  appearanceStyle: "solid",
  themeSource: "default",
}));

vi.mock("@/settings/appearanceAvailability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/settings/appearanceAvailability")>();
  return {
    ...actual,
    getAppearanceAvailability: () => mocks.availability,
  };
});

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    appearance: {
      layoutMode: mocks.layoutMode,
      reduceMotion: false,
      seamlessTransition: false,
    },
    player: {
      layout: mocks.playerLayout,
      playerBgType: "blur",
      playerBgRenderer: "mesh",
      playerBgFps: 30,
    },
  }),
}));

vi.mock("@/stores/theme", () => ({
  useThemeStore: () => ({
    appearanceStyle: mocks.appearanceStyle,
    source: mocks.themeSource,
    customColor: "#fe7971",
    globalTint: false,
  }),
}));

vi.mock("@/components/settings/custom/FontConfig.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/BackgroundImagePicker.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/SidebarCustomizeConfig.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/UiZoomControl.vue", () => ({ default: {} }));

const items = appearanceCategory.sections!.flatMap((section) => section.items);

/** 查找外观分类下的顶层设置项 */
const getItem = (key: string) => items.find((item) => item.key === key)!;

const visibilityKeys = [
  "layoutMode",
  "songListStyle",
  "sidebarCollapsed",
  "showQualitySwitch",
  "showLyricInBar",
  "showProgressTooltip",
  "playerLayout",
  "autoCenterCover",
  "showPlaybackSource",
  "autoImmersive",
  "keepScreenAwake",
] as const;

describe("外观分类可见性接线", () => {
  beforeEach(() => {
    mocks.layoutMode = "default";
    mocks.playerLayout = "classic";
    mocks.appearanceStyle = "solid";
    mocks.themeSource = "default";
    mocks.availability = resolveAppearanceAvailability({
      isAndroid: false,
      isCompact: false,
      isNarrow: false,
      isFloatingLayout: false,
      isClassicLayout: true,
    });
  });

  it("桌面宽屏每个外观设置都接到对应能力", () => {
    for (const key of visibilityKeys) {
      expect(getItem(key).visible?.(), key).toBe(true);
    }
  });

  it("Android 手机隐藏全部无消费方设置", () => {
    mocks.availability = resolveAppearanceAvailability({
      isAndroid: true,
      isCompact: true,
      isNarrow: true,
      isFloatingLayout: false,
      isClassicLayout: false,
    });
    const hiddenKeys = [
      "layoutMode",
      "songListStyle",
      "sidebarCollapsed",
      "showQualitySwitch",
      "showLyricInBar",
      "showProgressTooltip",
      "playerLayout",
      "showPlaybackSource",
      "autoImmersive",
      "keepScreenAwake",
    ];
    for (const key of hiddenKeys) {
      expect(getItem(key).visible?.(), key).toBe(false);
    }
    expect(getItem("autoCenterCover").visible?.()).toBe(true);
  });

  it("自动居中独立于全屏播放器布局选择并保留默认开启", () => {
    const playerLayout = getItem("playerLayout");
    expect(playerLayout.children?.map((item) => item.key)).toEqual(["coverLyricRatio"]);
    const autoCenterCover = getItem("autoCenterCover");
    expect(autoCenterCover.binding).toEqual({
      store: "settings",
      path: "player.autoCenterCover",
    });
    expect(autoCenterCover.defaultValue).toBe(true);
  });

  it("自动沉浸默认值与设置 store 一致", () => {
    const autoImmersive = getItem("autoImmersive");
    expect(autoImmersive.binding).toEqual({
      store: "settings",
      path: "player.autoImmersive",
    });
    expect(autoImmersive.defaultValue).toBe(true);
  });

  it("桌面浮动布局同步隐藏播放栏专属设置", () => {
    mocks.availability = resolveAppearanceAvailability({
      isAndroid: false,
      isCompact: false,
      isNarrow: false,
      isFloatingLayout: true,
      isClassicLayout: true,
    });
    expect(getItem("showQualitySwitch").visible?.()).toBe(false);
    expect(getItem("showLyricInBar").visible?.()).toBe(false);
    expect(getItem("showProgressTooltip").visible?.()).toBe(false);
    expect(getItem("showPlaybackSource").visible?.()).toBe(true);
  });
});
