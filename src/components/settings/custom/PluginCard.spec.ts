import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import type { PluginInfo } from "@shared/types/plugin";
import zhCN from "@/i18n/locales/zh-CN.json";
import PluginCard from "./PluginCard.vue";

/**
 * 构造插件卡片测试用 PluginInfo
 * @param overrides - 需要覆盖的清单字段
 * @returns 插件信息对象
 */
const infoOf = (overrides: Partial<PluginInfo["manifest"]> = {}): PluginInfo => ({
  manifest: {
    id: "chksz.splayer-source",
    name: "ChKSz 音源",
    version: "0.10.2",
    grant: ["network"],
    apiLevel: 2,
    hash: "0".repeat(40),
    installedAt: 1,
    fileName: "chksz.splayer-source.js",
    origin: "builtin",
    updateUrl:
      "https://raw.githubusercontent.com/HSJ-BanFan/splayer-chksz-plugin/main/dist/chksz.splayer-source.js",
    ...overrides,
  },
  enabled: true,
  status: { state: "ready", sources: {} },
  kind: "source",
  kinds: ["source"],
});

const mountCard = (info: PluginInfo) =>
  mount(PluginCard, {
    props: { info },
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
        PluginCardBase: {
          template:
            "<div><slot name='name-suffix' /><slot name='title-end' /><slot name='actions' /></div>",
        },
        SDropdownMenu: {
          name: "SDropdownMenu",
          props: ["items"],
          template: "<div class='menu-stub'><slot name='trigger' /></div>",
        },
        SButton: { template: "<button><slot /></button>" },
        STag: { template: "<span><slot /></span>" },
        IconLucideArrowUpCircle: true,
        IconLucideExternalLink: true,
        IconLucideCircleCheck: true,
        IconLucidePower: true,
        IconLucideMoreHorizontal: true,
      },
    },
  });

describe("PluginCard 菜单项", () => {
  it("带 updateUrl 的内置插件保留检查更新并隐藏卸载", () => {
    const wrapper = mountCard(infoOf({ origin: "builtin" }));
    const menu = wrapper.findComponent({ name: "SDropdownMenu" });
    expect(menu.exists()).toBe(true);
    const items = menu.props("items") as { key: string; separator?: boolean }[];
    expect(items.map((item) => item.key)).toEqual(["check"]);
  });

  it("无 updateUrl 的内置插件不渲染更多菜单", () => {
    const wrapper = mountCard(infoOf({ origin: "builtin", updateUrl: undefined }));
    expect(wrapper.findComponent({ name: "SDropdownMenu" }).exists()).toBe(false);
  });

  it("用户插件同时展示检查更新与卸载", () => {
    const wrapper = mountCard(infoOf({ origin: "user" }));
    const menu = wrapper.findComponent({ name: "SDropdownMenu" });
    expect(menu.exists()).toBe(true);
    const items = menu.props("items") as { key: string; separator?: boolean }[];
    expect(items.map((item) => item.key)).toEqual(["check", "uninstall"]);
    expect(items[1].separator).toBe(true);
  });
});
