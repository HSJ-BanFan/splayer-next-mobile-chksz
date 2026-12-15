import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import zhCN from "@/i18n/locales/zh-CN.json";
import PluginMarket from "./PluginMarket.vue";

const holder = vi.hoisted(() => ({
  fetchMarket: vi.fn<(force?: boolean) => Promise<{ ok: boolean; error?: string }>>(),
  store: null as null | {
    marketPlugins: { value: unknown[] };
    marketErrors: { value: { url: string; message: string }[] };
    list: { value: unknown[] };
    installFromMarket: ReturnType<typeof vi.fn>;
  },
}));

vi.mock("@/stores/plugins", async () => {
  const { shallowRef } = await import("vue");
  holder.store = {
    marketPlugins: shallowRef([]),
    marketErrors: shallowRef([]),
    list: shallowRef([]),
    installFromMarket: vi.fn(),
  };
  return { usePluginsStore: () => ({ ...holder.store, fetchMarket: holder.fetchMarket }) };
});

vi.mock("@/composables/useToast", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

/** 市场条目，仅保留模板用到的字段 */
const PLUGIN = {
  id: "demo",
  name: "示例插件",
  description: "示例描述",
  author: "tester",
  version: "1.0.0",
  updateUrl: "https://example.org/demo.js",
};

const mountMarket = () =>
  mount(PluginMarket, {
    global: {
      plugins: [
        createI18n({
          legacy: false,
          locale: "zh-CN",
          messages: { "zh-CN": zhCN },
          missingWarn: false,
          fallbackWarn: false,
        }),
      ],
      stubs: {
        SLoading: { template: '<div class="loading-stub" />' },
        SButton: { template: "<button><slot /></button>" },
        STag: { template: "<span><slot /></span>" },
        PluginCardBase: { template: "<div class='card'><slot /></div>" },
        IconLucidePuzzle: true,
        IconLucideTriangleAlert: true,
        IconLucideCircleCheck: true,
        IconLucideArrowUpCircle: true,
        IconLucideDownload: true,
      },
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  holder.store!.marketPlugins.value = [];
  holder.store!.marketErrors.value = [];
  holder.store!.list.value = [];
  holder.fetchMarket.mockResolvedValue({ ok: true });
});

describe("插件市场", () => {
  it("加载中只展示加载块，不同时渲染空态", async () => {
    holder.fetchMarket.mockReturnValue(new Promise(() => {}));
    const wrapper = mountMarket();
    await flushPromises();

    expect(wrapper.findAll(".loading-stub")).toHaveLength(1);
    expect(wrapper.text()).toContain("加载中");
    expect(wrapper.text()).not.toContain("暂无插件");
    expect(wrapper.text()).not.toContain("加载失败");
    wrapper.unmount();
  });

  it("加载成功且无条目时展示空态", async () => {
    const wrapper = mountMarket();
    await flushPromises();

    expect(wrapper.findAll(".loading-stub")).toHaveLength(0);
    expect(wrapper.text()).toContain("暂无插件");
    wrapper.unmount();
  });

  it("全部索引失败时展示失败态与刷新按钮", async () => {
    holder.store!.marketErrors.value = [{ url: "https://a.example/registry.json", message: "x" }];
    holder.fetchMarket.mockResolvedValue({ ok: false, error: "x" });
    const wrapper = mountMarket();
    await flushPromises();

    expect(wrapper.findAll(".loading-stub")).toHaveLength(0);
    expect(wrapper.text()).toContain("加载失败");
    expect(wrapper.text()).not.toContain("已展示其余索引的插件");

    const refresh = wrapper.findAll("button").find((button) => button.text() === "刷新缓存");
    await refresh!.trigger("click");
    expect(holder.fetchMarket).toHaveBeenLastCalledWith(true);
    wrapper.unmount();
  });

  it("部分索引失败时保留提示并展示其余条目", async () => {
    holder.store!.marketPlugins.value = [PLUGIN];
    holder.store!.marketErrors.value = [{ url: "https://a.example/registry.json", message: "x" }];
    holder.fetchMarket.mockResolvedValue({ ok: false, error: "x" });
    const wrapper = mountMarket();
    await flushPromises();

    expect(wrapper.text()).toContain("1 个索引拉取失败，已展示其余索引的插件");
    expect(wrapper.text()).toContain("a.example");
    expect(wrapper.findAll(".card")).toHaveLength(1);
    wrapper.unmount();
  });

  it("拉取期间与结束后向页面同步加载态", async () => {
    let resolveFetch: (value: { ok: boolean }) => void = () => {};
    holder.fetchMarket.mockReturnValue(new Promise((resolve) => (resolveFetch = resolve)));
    const wrapper = mountMarket();
    await flushPromises();

    expect(wrapper.emitted("loading")?.at(-1)).toEqual([true]);

    resolveFetch({ ok: true });
    await flushPromises();

    expect(wrapper.emitted("loading")?.at(-1)).toEqual([false]);
    wrapper.unmount();
  });
});
