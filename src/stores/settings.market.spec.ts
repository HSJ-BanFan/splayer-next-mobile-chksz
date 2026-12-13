import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import persistedstate from "pinia-plugin-persistedstate";
import { defaultMarketSources } from "@shared/defaults/plugin-api";
import { reconcileMarketSources, useSettingsStore } from "./settings";

/** 内置索引的地址 */
const builtinUrls = defaultMarketSources().map((item) => item.url);

/** 自定义索引地址 */
const CUSTOM_URL = "https://example.com/plugin-registry/registry.json";

/** 主进程桥的最小替身，store 初始化时会订阅这些通道 */
const stubApi = () => {
  const unsubscribe = () => () => {};
  Object.assign(window, {
    api: {
      config: { getAll: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) },
      desktopLyric: { onConfigChange: vi.fn(unsubscribe) },
      dynamicIsland: { onConfigChange: vi.fn(unsubscribe) },
      player: { setFadeDuration: vi.fn() },
      window: {
        onDesktopLyricVisibilityChange: vi.fn(unsubscribe),
        onDynamicIslandVisibilityChange: vi.fn(unsubscribe),
        onTaskbarLyricVisibilityChange: vi.fn(unsubscribe),
        isDesktopLyricOpen: vi.fn().mockResolvedValue(false),
        isDynamicIslandOpen: vi.fn().mockResolvedValue(false),
        isTaskbarLyricOpen: vi.fn().mockResolvedValue(false),
      },
    },
  });
};

/** 用真实持久化插件启动 pinia，水合行为与运行时一致 */
const mountStore = () => {
  setActivePinia(createPinia().use(persistedstate));
  return useSettingsStore();
};

beforeEach(() => {
  localStorage.clear();
  stubApi();
});

describe("插件市场索引", () => {
  it("默认使用全部内置索引，顺序即优先级", () => {
    const store = mountStore();
    expect(store.marketSources.map((item) => item.id)).toEqual(["liuye", "splayer"]);
    expect(store.marketSources.every((item) => item.builtin)).toBe(true);
    expect(store.marketSourceUrls).toEqual(builtinUrls);
  });

  it("停用索引后不再参与合并", () => {
    const store = mountStore();
    store.setMarketSourceEnabled("splayer", false);
    expect(store.marketSourceUrls).toEqual([builtinUrls[0]]);
    expect(store.marketSources).toHaveLength(2);
    store.setMarketSourceEnabled("splayer", true);
    expect(store.marketSourceUrls).toEqual(builtinUrls);
  });

  it("添加自定义索引后排在末尾并立即参与合并", () => {
    const store = mountStore();
    expect(store.addMarketSource(" 自建索引 ", CUSTOM_URL)).toBe(true);
    expect(store.marketSources).toHaveLength(3);
    const added = store.marketSources[2];
    expect(added).toMatchObject({
      name: "自建索引",
      url: CUSTOM_URL,
      enabled: true,
      builtin: false,
    });
    expect(store.marketSourceUrls).toEqual([...builtinUrls, CUSTOM_URL]);
  });

  it("名称为空时用地址兜底", () => {
    const store = mountStore();
    store.addMarketSource("   ", CUSTOM_URL);
    expect(store.marketSources[2].name).toBe(CUSTOM_URL);
  });

  it("拒绝非法地址与重复地址", () => {
    const store = mountStore();
    expect(store.addMarketSource("脚本直链", "https://example.com/plugin.js")).toBe(false);
    expect(store.addMarketSource("内置重复", builtinUrls[0])).toBe(false);
    expect(store.addMarketSource("自建索引", CUSTOM_URL)).toBe(true);
    expect(store.addMarketSource("自建索引2", CUSTOM_URL)).toBe(false);
    expect(store.marketSources).toHaveLength(3);
  });

  it("内置索引不能删除，自定义索引可以删除", () => {
    const store = mountStore();
    store.removeMarketSource("liuye");
    expect(store.marketSources.map((item) => item.id)).toContain("liuye");

    store.addMarketSource("自建索引", CUSTOM_URL);
    const customId = store.marketSources[2].id;
    store.removeMarketSource(customId);
    expect(store.marketSources.map((item) => item.id)).toEqual(["liuye", "splayer"]);
  });

  it("恢复默认会删除全部自定义索引", () => {
    const store = mountStore();
    store.addMarketSource("自建索引", CUSTOM_URL);
    store.setMarketSourceEnabled("liuye", false);
    store.resetMarketSources();
    expect(store.marketSources.map((item) => item.url)).toEqual(builtinUrls);
    expect(store.marketSourceUrls).toEqual(builtinUrls);
  });

  it("水合旧存档时补回新增的内置索引、剔除重复自定义项", () => {
    const sources = reconcileMarketSources([
      {
        id: "splayer",
        name: "SPlayer Plugins",
        url: builtinUrls[1],
        enabled: false,
        builtin: true,
      },
      { id: "mine", name: "自建索引", url: CUSTOM_URL, enabled: true, builtin: false },
      { id: "mine-dup", name: "重复项", url: CUSTOM_URL, enabled: true, builtin: false },
    ]);

    expect(sources.map((item) => item.url)).toEqual([builtinUrls[0], builtinUrls[1], CUSTOM_URL]);
    expect(sources.map((item) => item.builtin)).toEqual([true, true, false]);
    // 存档里被停用的内置索引保持停用
    expect(sources.filter((item) => item.enabled).map((item) => item.url)).toEqual([
      builtinUrls[0],
      CUSTOM_URL,
    ]);
  });

  it("存档缺失或非法时回落到默认索引", () => {
    expect(reconcileMarketSources(undefined).map((item) => item.url)).toEqual(builtinUrls);
    expect(reconcileMarketSources("broken").map((item) => item.url)).toEqual(builtinUrls);
    expect(reconcileMarketSources([{ url: "" }]).map((item) => item.url)).toEqual(builtinUrls);
  });
});
