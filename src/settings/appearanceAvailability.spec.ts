import { describe, expect, it } from "vitest";
import {
  normalizeAndroidLyricFontWeight,
  resolveAppearanceAvailability,
  resolveExternalLyricAlignOptions,
  resolveExternalLyricAvailability,
  resolveFontConfigSupport,
  type AppearanceAvailabilityEnvironment,
} from "./appearanceAvailability";

const desktopWideClassic: AppearanceAvailabilityEnvironment = {
  isAndroid: false,
  isCompact: false,
  isNarrow: false,
  isFloatingLayout: false,
  isClassicLayout: true,
};

describe("外观设置可见性", () => {
  it("桌面宽屏经典布局显示全部外观设置", () => {
    expect(resolveAppearanceAvailability(desktopWideClassic)).toEqual({
      layoutMode: true,
      songListStyle: true,
      sidebarCollapsed: true,
      showQualitySwitch: true,
      showLyricInBar: true,
      showProgressTooltip: true,
      playerLayout: true,
      autoCenterCover: true,
      showPlaybackSource: true,
      autoImmersive: true,
      keepScreenAwake: true,
    });
  });

  it("桌面宽屏浮动布局只隐藏播放栏专属设置", () => {
    expect(
      resolveAppearanceAvailability({
        ...desktopWideClassic,
        isFloatingLayout: true,
      }),
    ).toMatchObject({
      layoutMode: true,
      songListStyle: true,
      sidebarCollapsed: true,
      showQualitySwitch: false,
      showLyricInBar: false,
      showProgressTooltip: false,
      playerLayout: true,
      showPlaybackSource: true,
    });
  });

  it("手机紧凑布局隐藏无消费方的设置但保留自动居中", () => {
    expect(
      resolveAppearanceAvailability({
        isAndroid: true,
        isCompact: true,
        isNarrow: true,
        isFloatingLayout: false,
        isClassicLayout: false,
      }),
    ).toEqual({
      layoutMode: false,
      songListStyle: false,
      sidebarCollapsed: false,
      showQualitySwitch: false,
      showLyricInBar: false,
      showProgressTooltip: false,
      playerLayout: false,
      autoCenterCover: true,
      showPlaybackSource: false,
      autoImmersive: false,
      keepScreenAwake: false,
    });
  });

  it("桌面紧凑布局仍保留真实消费的自动居中与屏幕常亮", () => {
    const availability = resolveAppearanceAvailability({
      ...desktopWideClassic,
      isCompact: true,
      isNarrow: true,
    });
    expect(availability).toMatchObject({
      autoCenterCover: true,
      keepScreenAwake: true,
      playerLayout: false,
      showPlaybackSource: false,
    });
  });

  it("窄窗口强制折叠侧栏时不显示侧栏折叠开关", () => {
    const availability = resolveAppearanceAvailability({
      ...desktopWideClassic,
      isNarrow: true,
    });
    expect(availability.sidebarCollapsed).toBe(false);
    expect(availability.layoutMode).toBe(true);
  });

  it("宽屏桌面仅经典布局显示自动居中开关", () => {
    expect(
      resolveAppearanceAvailability({
        ...desktopWideClassic,
        isClassicLayout: false,
      }).autoCenterCover,
    ).toBe(false);
  });

  it("Android 宽屏仍隐藏原生未消费的屏幕常亮", () => {
    expect(
      resolveAppearanceAvailability({
        ...desktopWideClassic,
        isAndroid: true,
      }),
    ).toMatchObject({
      layoutMode: true,
      keepScreenAwake: false,
      autoImmersive: true,
    });
  });
});

describe("Android 外部歌词能力裁剪", () => {
  it("横排隐藏伪字重、逐字、双行与两端对齐但保留动画", () => {
    expect(
      resolveExternalLyricAvailability({
        isAndroid: true,
        orientation: "horizontal",
      }),
    ).toEqual({
      fontWeightSlider: false,
      wordByWord: false,
      doubleLine: false,
      alignJustify: false,
      animation: true,
    });
  });

  it("竖排恢复真实消费的双行开关", () => {
    expect(
      resolveExternalLyricAvailability({
        isAndroid: true,
        orientation: "vertical",
      }),
    ).toMatchObject({
      doubleLine: true,
      wordByWord: false,
      fontWeightSlider: false,
      animation: true,
    });
  });

  it("桌面保留全部外部歌词能力", () => {
    expect(
      resolveExternalLyricAvailability({
        isAndroid: false,
        orientation: "horizontal",
      }),
    ).toEqual({
      fontWeightSlider: true,
      wordByWord: true,
      doubleLine: true,
      alignJustify: true,
      animation: true,
    });
  });

  it("Android 对齐选项不提供伪两端对齐", () => {
    expect(resolveExternalLyricAlignOptions(true).map((option) => option.value)).toEqual([
      "left",
      "center",
      "right",
    ]);
    expect(resolveExternalLyricAlignOptions(false).map((option) => option.value)).toContain(
      "justify",
    );
  });

  it("Android 字重归一为常规和粗体两档", () => {
    expect(normalizeAndroidLyricFontWeight(100)).toBe(400);
    expect(normalizeAndroidLyricFontWeight(600)).toBe(700);
    expect(normalizeAndroidLyricFontWeight(900)).toBe(700);
  });
});

describe("Android 字体配置能力裁剪", () => {
  it("仅保留应用全局与歌词字体，不加载系统字体列表", () => {
    expect(resolveFontConfigSupport(true)).toEqual({
      externalLyricFont: false,
      systemFontList: false,
      groups: ["general", "appLyric"],
    });
  });

  it("桌面保留外部歌词字体与系统字体选择", () => {
    expect(resolveFontConfigSupport(false)).toEqual({
      externalLyricFont: true,
      systemFontList: true,
      groups: ["general", "appLyric", "externalLyric"],
    });
  });
});
