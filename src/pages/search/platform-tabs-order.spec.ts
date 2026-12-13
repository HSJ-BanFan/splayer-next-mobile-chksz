import { describe, expect, it } from "vitest";
import type { PlatformTab } from "@/pages/search/platform-tabs";
import { collectPlatformOptions, orderPlatformTabs } from "@/pages/search/platform-tabs";
import type { PlatformPrefs } from "@/types/settings";

const EMPTY: PlatformPrefs = { order: [], hidden: [] };

const neteaseTab: PlatformTab = {
  key: "netease",
  label: "WY",
  title: "网易云音乐",
  platform: "netease",
  usable: true,
};

const kugouTab: PlatformTab = {
  key: "kugou",
  label: "KG",
  title: "酷狗音乐",
  platform: "kugou",
  usable: true,
};

const pluginTab: PlatformTab = {
  key: "plugin:nianxin",
  label: "NX",
  title: "念心音源 · 示例音源",
  usable: true,
  entries: [
    {
      pluginId: "nianxin",
      pluginName: "念心音源",
      source: "demo",
      name: "示例音源",
      searchable: true,
      state: "ready",
      title: "念心音源 · 示例音源",
    },
  ],
};

const TABS: readonly PlatformTab[] = [neteaseTab, kugouTab, pluginTab];

describe("collectPlatformOptions", () => {
  it("内置平台取 tab 自身的名称", () => {
    expect(collectPlatformOptions([neteaseTab])).toEqual([
      { key: "netease", label: "WY", title: "网易云音乐" },
    ]);
  });

  it("插件平台取音源名并带上插件名", () => {
    expect(collectPlatformOptions([pluginTab])).toEqual([
      { key: "plugin:nianxin", label: "NX", title: "示例音源", pluginName: "念心音源" },
    ]);
  });
});

describe("orderPlatformTabs", () => {
  it("未配置时内置平台在前、插件平台在后", () => {
    expect(orderPlatformTabs(TABS, EMPTY).map((tab) => tab.key)).toEqual([
      "netease",
      "kugou",
      "plugin:nianxin",
    ]);
  });

  it("按用户顺序混排内置与插件平台", () => {
    const prefs: PlatformPrefs = { order: ["plugin:nianxin", "kugou"], hidden: [] };
    expect(orderPlatformTabs(TABS, prefs).map((tab) => tab.key)).toEqual([
      "plugin:nianxin",
      "kugou",
      "netease",
    ]);
  });

  it("被删除的平台不出现", () => {
    const prefs: PlatformPrefs = { order: [], hidden: ["kugou"] };
    expect(orderPlatformTabs(TABS, prefs).map((tab) => tab.key)).toEqual([
      "netease",
      "plugin:nianxin",
    ]);
  });

  it("已经消失的插件平台不占位", () => {
    const prefs: PlatformPrefs = { order: ["plugin:gone", "kugou"], hidden: [] };
    expect(orderPlatformTabs(TABS, prefs).map((tab) => tab.key)).toEqual([
      "kugou",
      "netease",
      "plugin:nianxin",
    ]);
  });
});
