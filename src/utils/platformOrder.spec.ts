import { describe, expect, it } from "vitest";
import {
  hidePlatform,
  movePlatform,
  resolvePlatformOrder,
  showPlatform,
} from "@/utils/platformOrder";
import type { PlatformPrefs } from "@/types/settings";

const EMPTY: PlatformPrefs = { order: [], hidden: [] };
const KEYS = ["netease", "qqmusic", "kugou", "plugin:nianxin"] as const;

describe("resolvePlatformOrder", () => {
  it("未配置时保持默认顺序", () => {
    expect(resolvePlatformOrder(KEYS, EMPTY)).toEqual([...KEYS]);
  });

  it("按用户顺序重排，未记录的平台补在末尾", () => {
    expect(resolvePlatformOrder(KEYS, { order: ["kugou", "netease"], hidden: [] })).toEqual([
      "kugou",
      "netease",
      "qqmusic",
      "plugin:nianxin",
    ]);
  });

  it("被删除的平台不出现，插件平台同样可删", () => {
    expect(
      resolvePlatformOrder(KEYS, { order: [], hidden: ["qqmusic", "plugin:nianxin"] }),
    ).toEqual(["netease", "kugou"]);
  });

  it("忽略已失效的 key 与重复项", () => {
    expect(
      resolvePlatformOrder(KEYS, { order: ["gongyi", "netease", "netease"], hidden: [] }),
    ).toEqual(["netease", "qqmusic", "kugou", "plugin:nianxin"]);
  });
});

describe("movePlatform", () => {
  it("与相邻平台交换位置", () => {
    expect(movePlatform(KEYS, "qqmusic", -1)).toEqual([
      "qqmusic",
      "netease",
      "kugou",
      "plugin:nianxin",
    ]);
    expect(movePlatform(KEYS, "qqmusic", 1)).toEqual([
      "netease",
      "kugou",
      "qqmusic",
      "plugin:nianxin",
    ]);
  });

  it("越界时原样返回", () => {
    expect(movePlatform(KEYS, "netease", -1)).toEqual([...KEYS]);
    expect(movePlatform(KEYS, "plugin:nianxin", 1)).toEqual([...KEYS]);
    expect(movePlatform(KEYS, "unknown", 1)).toEqual([...KEYS]);
  });
});

describe("hidePlatform / showPlatform", () => {
  it("删除时从可见顺序里剔除并记入隐藏列表", () => {
    const next = hidePlatform(EMPTY, KEYS, "qqmusic");
    expect(next.order).toEqual(["netease", "kugou", "plugin:nianxin"]);
    expect(next.hidden).toEqual(["qqmusic"]);
  });

  it("重复删除不会产生重复的隐藏项", () => {
    const once = hidePlatform(EMPTY, KEYS, "qqmusic");
    const twice = hidePlatform(once, ["netease", "kugou", "plugin:nianxin"], "qqmusic");
    expect(twice.hidden).toEqual(["qqmusic"]);
  });

  it("加回时清掉隐藏标记，交由默认顺序决定落点", () => {
    const next = showPlatform({ order: ["kugou"], hidden: ["qqmusic"] }, "qqmusic");
    expect(next.hidden).toEqual([]);
    expect(next.order).toEqual(["kugou"]);
    expect(resolvePlatformOrder(KEYS, next)).toEqual([
      "kugou",
      "netease",
      "qqmusic",
      "plugin:nianxin",
    ]);
  });
});
