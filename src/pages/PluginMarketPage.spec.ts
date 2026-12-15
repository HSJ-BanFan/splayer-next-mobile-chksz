import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { defineComponent, h } from "vue";
import zhCN from "@/i18n/locales/zh-CN.json";
import PluginMarketPage from "./PluginMarketPage.vue";

const holder = vi.hoisted(() => ({
  loaded: { value: false },
  load: vi.fn(),
  marketEmit: null as null | ((value: boolean) => void),
}));

vi.mock("@/stores/plugins", async () => {
  const { ref } = await import("vue");
  holder.loaded = ref(false);
  return { usePluginsStore: () => ({ loaded: holder.loaded, load: holder.load }) };
});

vi.mock("vue-router", () => ({
  useRouter: () => ({ back: vi.fn(), push: vi.fn() }),
}));

const mountPage = () =>
  mount(PluginMarketPage, {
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
        PageTitleBar: { template: "<div class='title-bar' />" },
        PluginMarketSources: { template: "<div class='sources' />" },
        PluginMarket: defineComponent({
          emits: ["loading"],
          setup(_, { emit }) {
            holder.marketEmit = (value: boolean) => emit("loading", value);
            return () => h("div", { class: "market" });
          },
        }),
        SButton: { template: "<button><slot /></button>" },
        IconLucideUpload: true,
        IconLucideBookOpen: true,
      },
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  holder.marketEmit = null;
});

describe("插件市场页", () => {
  it("市场加载中隐藏底部发布入口，加载结束后再显示", async () => {
    const wrapper = mountPage();

    expect(wrapper.text()).not.toContain("想分享你的插件？");
    expect(wrapper.text()).not.toContain("前往发布");

    holder.marketEmit!(false);
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("想分享你的插件？");
    expect(wrapper.text()).toContain("前往发布");

    holder.marketEmit!(true);
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).not.toContain("想分享你的插件？");
    wrapper.unmount();
  });

  it("进入页面时索引卡片与市场卡片都在", () => {
    const wrapper = mountPage();

    expect(wrapper.find(".sources").exists()).toBe(true);
    expect(wrapper.find(".market").exists()).toBe(true);
    wrapper.unmount();
  });
});
