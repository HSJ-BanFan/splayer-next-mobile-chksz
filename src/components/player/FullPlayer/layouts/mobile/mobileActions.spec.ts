import { describe, expect, it } from "vitest";
import {
  MOBILE_ACTION_PRIORITY,
  getMobileActionPriority,
  getVisibleMobileActions,
  isMobileActionAvailable,
  isMobileActionVisible,
  type MobileActionAvailability,
  type MobileActionState,
} from "./mobileActions";

/**
 * 构造播放状态，默认全部动作可见
 * @param overrides - 覆盖的播放状态
 * @returns 完整的动作可见性状态
 */
const visibleState = (overrides: Partial<MobileActionState> = {}): MobileActionState => ({
  hasTrack: true,
  favoriteSupported: true,
  downloadAvailable: true,
  desktopLyricSupported: true,
  fmMode: true,
  ...overrides,
});

describe("mobileActions", () => {
  it("无曲目且无能力时不产生可见动作", () => {
    const state: MobileActionState = {
      hasTrack: false,
      favoriteSupported: false,
      downloadAvailable: false,
      desktopLyricSupported: false,
      fmMode: false,
    };

    expect(getVisibleMobileActions(state)).toEqual([]);
    expect(isMobileActionAvailable("comments", state)).toBe(false);
    expect(isMobileActionAvailable("desktopLyric", state)).toBe(false);
  });

  it("全部可用时按固定优先级返回，并沿用原模板从左到右顺序", () => {
    const state = visibleState();

    expect(getVisibleMobileActions(state)).toEqual([
      "comments",
      "favorite",
      "download",
      "desktopLyric",
      "fmMode",
    ]);
    expect(getMobileActionPriority("comments")).toBeGreaterThan(
      getMobileActionPriority("favorite"),
    );
    expect(getMobileActionPriority("favorite")).toBeGreaterThan(
      getMobileActionPriority("download"),
    );
    expect(getMobileActionPriority("download")).toBeGreaterThan(
      getMobileActionPriority("desktopLyric"),
    );
    expect(getMobileActionPriority("desktopLyric")).toBeGreaterThan(
      getMobileActionPriority("fmMode"),
    );
  });

  it.each([
    ["comments", { hasTrack: false }, ["download", "desktopLyric", "fmMode"]],
    ["favorite", { favoriteSupported: false }, ["comments", "download", "desktopLyric", "fmMode"]],
    ["download", { downloadAvailable: false }, ["comments", "favorite", "desktopLyric", "fmMode"]],
    [
      "desktopLyric",
      { desktopLyricSupported: false },
      ["comments", "favorite", "download", "fmMode"],
    ],
    ["fmMode", { fmMode: false }, ["comments", "favorite", "download", "desktopLyric"]],
  ] as const)("状态变化隐藏 %s，其余动作保持优先级", (_hiddenId, overrides, expected) => {
    expect(getVisibleMobileActions(visibleState(overrides))).toEqual(expected);
  });

  it("平台可用性只能进一步隐藏入口，未提供或为 true 时不影响状态判断", () => {
    const availability: MobileActionAvailability = {
      favorite: false,
      desktopLyric: false,
      fmMode: true,
    };

    expect(getVisibleMobileActions(visibleState(), availability)).toEqual([
      "comments",
      "download",
      "fmMode",
    ]);
    expect(
      getVisibleMobileActions(visibleState({ desktopLyricSupported: false }), availability),
    ).toEqual(["comments", "download", "fmMode"]);
    expect(getVisibleMobileActions(visibleState(), { fmMode: false })).toEqual([
      "comments",
      "favorite",
      "download",
      "desktopLyric",
    ]);
    expect(getVisibleMobileActions(visibleState(), { fmMode: true })).toEqual([
      "comments",
      "favorite",
      "download",
      "desktopLyric",
      "fmMode",
    ]);
    expect(isMobileActionVisible("favorite", visibleState(), availability)).toBe(false);
    expect(isMobileActionVisible("comments", visibleState(), { comments: true })).toBe(true);
    expect(Object.keys(MOBILE_ACTION_PRIORITY)).toHaveLength(5);
  });
});
