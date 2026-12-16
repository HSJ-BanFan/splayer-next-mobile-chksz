import { describe, expect, it } from "vitest";
import type { PlatformTab } from "@/pages/search/platform-tabs";
import {
  collectPlatformOptions,
  orderPlatformTabs,
  PLUGIN_TAB_KEY,
} from "@/pages/search/platform-tabs";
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
  key: PLUGIN_TAB_KEY,
  label: "插件",
  title: "插件",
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

  it("插件入口使用入口标签而不是首个音源名", () => {
    expect(collectPlatformOptions([pluginTab])).toEqual([
      { key: PLUGIN_TAB_KEY, label: "插件", title: "插件" },
    ]);
  });
});

describe("orderPlatformTabs", () => {
  it("未配置时内置平台在前、插件入口在后", () => {
    expect(orderPlatformTabs(TABS, EMPTY).map((tab) => tab.key)).toEqual([
      "netease",
      "kugou",
      PLUGIN_TAB_KEY,
    ]);
  });

  it("按用户顺序混排内置平台与插件入口", () => {
    const prefs: PlatformPrefs = { order: [PLUGIN_TAB_KEY, "kugou"], hidden: [] };
    expect(orderPlatformTabs(TABS, prefs).map((tab) => tab.key)).toEqual([
      PLUGIN_TAB_KEY,
      "kugou",
      "netease",
    ]);
  });

  it("被删除的平台不出现", () => {
    const prefs: PlatformPrefs = { order: [], hidden: ["kugou"] };
    expect(orderPlatformTabs(TABS, prefs).map((tab) => tab.key)).toEqual([
      "netease",
      PLUGIN_TAB_KEY,
    ]);
  });

  it("旧设置里已经消失的插件平台 key 不占位", () => {
    const prefs: PlatformPrefs = { order: ["plugin:gone", "plugin:kw", "kugou"], hidden: [] };
    expect(orderPlatformTabs(TABS, prefs).map((tab) => tab.key)).toEqual([
      "kugou",
      "netease",
      PLUGIN_TAB_KEY,
    ]);
  });
});
