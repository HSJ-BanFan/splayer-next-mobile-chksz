import { describe, expect, it } from "vitest";
import type { PluginAction, PluginInfo, SourceCapability } from "@shared/types/plugin";
import {
  buildPlatformTabs,
  collectPluginEntries,
  PLUGIN_TAB_KEY,
  resolveSelectionKey,
  type BuiltinPlatformTab,
} from "./platform-tabs";

const neteaseTab: BuiltinPlatformTab = {
  key: "netease",
  label: "WY",
  title: "网易云音乐",
  platform: "netease",
};

const qqTab: BuiltinPlatformTab = {
  key: "qqmusic",
  label: "QM",
  title: "QQ 音乐",
  platform: "qqmusic",
};

const kugouTab: BuiltinPlatformTab = {
  key: "kugou",
  label: "KG",
  title: "酷狗音乐",
  platform: "kugou",
};

/**
 * 构造单条音源能力
 * @param name - 音源展示名
 * @param actions - 音源支持的动作
 * @returns 音源能力声明
 */
const source = (name: string, actions: PluginAction[]): SourceCapability => ({ name, actions });

/**
 * 构造已就绪的插件
 * @param id - 插件标识
 * @param name - 插件展示名
 * @param sources - 插件上报的音源能力
 * @returns 插件信息
 */
const readyPlugin = (
  id: string,
  name: string,
  sources: Record<string, SourceCapability>,
): PluginInfo => ({
  manifest: {
    id,
    name,
    version: "1.0.0",
    grant: [],
    apiLevel: 1,
    hash: "hash",
    installedAt: 0,
    fileName: `${id}.js`,
  },
  enabled: true,
  status: { state: "ready", sources },
});

describe("平台 tab 组装", () => {
  it("保留全部内置平台，并把多插件的可搜索音源收进独立插件入口", () => {
    const tabs = buildPlatformTabs({
      builtin: [neteaseTab, qqTab, kugouTab],
      plugins: [
        readyPlugin("p1", "幻音音源", {
          wy: source("网易云音乐", ["musicSearch", "musicUrl"]),
          kw: source("酷我音乐", ["musicUrl"]),
        }),
        readyPlugin("p2", "念心音源", {
          tx: source("QQ 音乐", ["musicSearch"]),
          kg: source("酷狗音乐", ["musicSearch"]),
        }),
      ],
      pluginLabel: "插件",
    });

    // 内置平台不再被插件顶替；只实现取址的 kw 不进入插件入口
    expect(tabs.map((tab) => tab.key)).toEqual(["netease", "qqmusic", "kugou", PLUGIN_TAB_KEY]);
    const pluginTab = tabs[tabs.length - 1];
    expect(pluginTab.label).toBe("插件");
    expect(pluginTab.usable).toBe(true);
    expect(pluginTab.entries?.map((entry) => `${entry.pluginId}/${entry.source}`)).toEqual([
      "p1/wy",
      "p2/tx",
      "p2/kg",
    ]);
    expect(pluginTab.entries?.[0].title).toBe("网易云音乐 · 幻音音源 (p1/wy)");
  });

  it("没有可搜索的插件音源时只保留内置平台", () => {
    const tabs = buildPlatformTabs({
      builtin: [neteaseTab, kugouTab],
      plugins: [
        readyPlugin("p1", "杰翔聚合音源", {
          wy: source("网易云音乐", ["musicUrl"]),
          kg: source("酷狗音乐", ["musicUrl"]),
        }),
      ],
      pluginLabel: "插件",
    });

    expect(tabs.map((tab) => tab.key)).toEqual(["netease", "kugou"]);
    expect(tabs.every((tab) => tab.usable)).toBe(true);
    expect(tabs.every((tab) => tab.entries === undefined)).toBe(true);
  });

  it("未就绪插件与禁用插件仍保留在插件入口里并说明原因", () => {
    const tabs = buildPlatformTabs({
      builtin: [neteaseTab],
      plugins: [
        {
          ...readyPlugin("p1", "幻音音源", {}),
          status: { state: "loading" },
        },
        {
          ...readyPlugin("p2", "念心音源", {}),
          enabled: false,
          status: { state: "disabled" },
        },
      ],
      knownSources: {
        p1: { kw: source("酷我音乐", ["musicSearch"]) },
        p2: { tx: source("QQ 音乐", ["musicSearch"]) },
      },
      pluginLabel: "插件",
    });

    expect(tabs.map((tab) => tab.key)).toEqual(["netease", PLUGIN_TAB_KEY]);
    expect(tabs[1].usable).toBe(false);
    expect(tabs[1].reason).toBe("disabled");
    expect(tabs[1].entries?.map((entry) => entry.reason)).toEqual(["loading", "disabled"]);
  });

  it("只要有一个就绪可搜索音源，插件入口就可用", () => {
    const tabs = buildPlatformTabs({
      builtin: [neteaseTab],
      plugins: [
        {
          ...readyPlugin("p1", "停用音源", {}),
          enabled: false,
          status: { state: "disabled" },
        },
        readyPlugin("p2", "念心音源", {
          tx: source("QQ 音乐", ["musicSearch"]),
        }),
      ],
      knownSources: {
        p1: { kw: source("酷我音乐", ["musicSearch"]) },
      },
      pluginLabel: "插件",
    });

    const pluginTab = tabs.find((tab) => tab.key === PLUGIN_TAB_KEY);
    expect(pluginTab?.usable).toBe(true);
    expect(pluginTab?.reason).toBeUndefined();
    expect(pluginTab?.entries).toHaveLength(2);
  });
});

describe("collectPluginEntries", () => {
  it("只有声明了搜索的音源才进入插件入口", () => {
    const entries = collectPluginEntries([
      readyPlugin("p1", "杰翔聚合音源", {
        wy: source("网易云音乐", ["musicUrl"]),
        kw: source("酷我音乐", ["musicSearch", "musicUrl"]),
      }),
    ]);

    expect(entries.map((entry) => entry.source)).toEqual(["kw"]);
    expect(entries[0].searchable).toBe(true);
  });
});

describe("选中平台解析", () => {
  it("路由带插件选择时命中插件入口，否则命中内置平台", () => {
    const tabs = buildPlatformTabs({
      builtin: [neteaseTab, qqTab],
      plugins: [readyPlugin("p1", "幻音音源", { wy: source("网易云音乐", ["musicSearch"]) })],
      pluginLabel: "插件",
    });

    expect(
      resolveSelectionKey(tabs, {
        pluginId: "p1",
        source: "wy",
        platform: "qqmusic",
      }),
    ).toBe(PLUGIN_TAB_KEY);
    expect(
      resolveSelectionKey(tabs, {
        pluginSelected: true,
        platform: "netease",
      }),
    ).toBe(PLUGIN_TAB_KEY);
    expect(resolveSelectionKey(tabs, { platform: "qqmusic" })).toBe("qqmusic");
  });

  it("没有插件入口或插件入口被隐藏时退回内置平台", () => {
    const builtinOnly = buildPlatformTabs({
      builtin: [neteaseTab, qqTab],
      plugins: [],
    });
    expect(
      resolveSelectionKey(builtinOnly, {
        pluginId: "gone",
        source: "mg",
        platform: "qqmusic",
      }),
    ).toBe("qqmusic");

    const hiddenPlugin = builtinOnly;
    expect(resolveSelectionKey(hiddenPlugin, { platform: "netease" })).toBe("netease");
    expect(resolveSelectionKey([], { platform: "netease" })).toBe("");
  });
});
