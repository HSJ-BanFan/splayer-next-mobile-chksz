import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import zhCN from "@/i18n/locales/zh-CN.json";
import PluginMarketSources from "./PluginMarketSources.vue";

const mocks = vi.hoisted(() => ({
  settings: {
    marketSources: [] as {
      id: string;
      name: string;
      url: string;
      enabled: boolean;
      builtin: boolean;
    }[],
    addMarketSource: vi.fn<(name: string, url: string) => boolean>(),
    setMarketSourceEnabled: vi.fn(),
    removeMarketSource: vi.fn(),
    resetMarketSources: vi.fn(),
  },
  toast: {
    success: vi.fn(),
  },
}));

vi.mock("@/stores/settings", () => ({ useSettingsStore: () => mocks.settings }));
vi.mock("@/composables/useToast", () => ({ toast: mocks.toast }));

/** 内置索引，用于渲染列表 */
const BUILTIN = {
  id: "liuye",
  name: "LiuyeStudio",
  url: "https://example.com/registry/registry.json",
  enabled: true,
  builtin: true,
};

/** 自定义索引地址 */
const CUSTOM_URL = "https://example.org/registry.json";

const mountCard = () =>
  mount(PluginMarketSources, {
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
        SDialog: {
          props: ["open", "title"],
          emits: ["update:open"],
          template:
            '<div v-if="open" class="dialog"><slot/><slot name="footer" :close="() => $emit(\'update:open\', false)"/></div>',
        },
        SButton: { template: "<button><slot /></button>" },
        SInput: {
          props: ["modelValue"],
          emits: ["update:modelValue"],
          template:
            '<input class="input" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)">',
        },
        SSwitch: {
          props: ["modelValue"],
          emits: ["update:modelValue"],
          template:
            '<button class="switch" :data-checked="modelValue" @click="$emit(\'update:modelValue\', !modelValue)" />',
        },
        STag: { template: "<span><slot /></span>" },
        IconLucidePlus: true,
        IconLucideTrash2: true,
      },
    },
  });

type Card = ReturnType<typeof mountCard>;

/** 按文案找按钮 */
const findButton = (wrapper: Card, text: string) =>
  wrapper.findAll("button").find((button) => button.text() === text);

/** 点卡片底部的「添加」，打开弹窗 */
const openAdd = async (wrapper: Card): Promise<void> => {
  await findButton(wrapper, "添加")!.trigger("click");
};

/** 点弹窗底部主按钮提交 */
const submitAdd = async (wrapper: Card): Promise<void> => {
  const button = wrapper
    .find(".dialog")
    .findAll("button")
    .find((item) => item.text() === "添加")!;
  await button.trigger("click");
};

/** 填写名称与地址 */
const fillDraft = async (wrapper: Card, url: string): Promise<void> => {
  const inputs = wrapper.findAll(".dialog input");
  await inputs[0].setValue("自建索引");
  await inputs[1].setValue(url);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.marketSources = [{ ...BUILTIN }];
  mocks.settings.addMarketSource.mockReturnValue(true);
});

describe("插件市场索引卡片", () => {
  it("默认展示索引列表，只有底部一处添加入口", () => {
    const wrapper = mountCard();

    expect(wrapper.text()).toContain("插件索引");
    expect(wrapper.text()).toContain(BUILTIN.name);
    expect(wrapper.text()).not.toContain("多个索引会合并展示");
    expect(mocks.settings.addMarketSource).not.toHaveBeenCalled();
    expect(wrapper.find(".dialog").exists()).toBe(false);
    expect(wrapper.findAll("input")).toHaveLength(0);
    expect(wrapper.findAll("button").filter((button) => button.text() === "添加")).toHaveLength(1);
    wrapper.unmount();
  });

  it("恢复默认在插件索引标题右侧，添加按钮在索引列表下方且占满整行", () => {
    const wrapper = mountCard();

    const header = wrapper.find(".items-start");
    expect(header.text()).toContain("插件索引");
    expect(header.text()).toContain("恢复默认");

    const body = wrapper.find(".flex.flex-col.gap-3");
    const addButton = findButton(wrapper, "添加")!;
    expect(addButton.attributes("block")).toBe("");
    expect(body.element.lastElementChild).toBe(addButton.element);
    wrapper.unmount();
  });

  it("点恢复默认只重置索引", async () => {
    const wrapper = mountCard();

    await findButton(wrapper, "恢复默认")!.trigger("click");

    expect(mocks.settings.resetMarketSources).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("点底部添加弹出弹窗，卡片内容保持原位不跳转", async () => {
    const wrapper = mountCard();

    await openAdd(wrapper);

    expect(wrapper.find(".dialog").exists()).toBe(true);
    expect(wrapper.findAll(".dialog input")).toHaveLength(2);
    expect(wrapper.text()).toContain(BUILTIN.name);
    expect(wrapper.text()).toContain("插件市场的数据来源，可添加自建索引");
    wrapper.unmount();
  });

  it("取消关闭弹窗并清空已填内容", async () => {
    const wrapper = mountCard();
    await openAdd(wrapper);
    await fillDraft(wrapper, CUSTOM_URL);

    await findButton(wrapper, "取消")!.trigger("click");

    expect(wrapper.find(".dialog").exists()).toBe(false);
    await openAdd(wrapper);
    const inputs = wrapper.findAll(".dialog input");
    expect((inputs[0].element as HTMLInputElement).value).toBe("");
    expect((inputs[1].element as HTMLInputElement).value).toBe("");
    wrapper.unmount();
  });

  it("添加成功后关闭弹窗并提示", async () => {
    const wrapper = mountCard();
    await openAdd(wrapper);
    await fillDraft(wrapper, CUSTOM_URL);

    await submitAdd(wrapper);

    expect(mocks.settings.addMarketSource).toHaveBeenCalledWith("自建索引", CUSTOM_URL);
    expect(mocks.toast.success).toHaveBeenCalledWith("索引已添加");
    expect(wrapper.find(".dialog").exists()).toBe(false);
    wrapper.unmount();
  });

  it("添加失败时弹窗留在原地并给出原因", async () => {
    mocks.settings.addMarketSource.mockReturnValue(false);
    const wrapper = mountCard();
    await openAdd(wrapper);
    await fillDraft(wrapper, "https://example.org/plugin.js");

    await submitAdd(wrapper);

    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(wrapper.find(".dialog").exists()).toBe(true);
    expect(wrapper.find(".dialog").text()).toContain("地址不合法或已存在");
    expect(wrapper.findAll(".dialog input")).toHaveLength(2);
    wrapper.unmount();
  });

  it("再次打开弹窗不残留上次的输入与报错", async () => {
    mocks.settings.addMarketSource.mockReturnValue(false);
    const wrapper = mountCard();
    await openAdd(wrapper);
    await fillDraft(wrapper, "https://example.org/plugin.js");
    await submitAdd(wrapper);

    await findButton(wrapper, "取消")!.trigger("click");
    mocks.settings.addMarketSource.mockReturnValue(true);
    await openAdd(wrapper);

    const inputs = wrapper.findAll(".dialog input");
    expect((inputs[0].element as HTMLInputElement).value).toBe("");
    expect((inputs[1].element as HTMLInputElement).value).toBe("");
    expect(wrapper.find(".dialog").text()).not.toContain("地址不合法或已存在");
    wrapper.unmount();
  });
});
