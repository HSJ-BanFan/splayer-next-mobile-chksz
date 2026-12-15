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
        Transition: { template: "<slot />" },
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
        IconLucideArrowLeft: true,
      },
    },
  });

type Card = ReturnType<typeof mountCard>;

/** 按文案找按钮 */
const findButton = (wrapper: Card, text: string) =>
  wrapper.findAll("button").find((button) => button.text() === text);

/** 点列表视图的「添加」，切到添加视图 */
const openAdd = async (wrapper: Card): Promise<void> => {
  await findButton(wrapper, "添加")!.trigger("click");
};

/** 填写名称与地址 */
const fillDraft = async (wrapper: Card, url: string): Promise<void> => {
  const inputs = wrapper.findAll("input");
  await inputs[0].setValue("自建索引");
  await inputs[1].setValue(url);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.marketSources = [{ ...BUILTIN }];
  mocks.settings.addMarketSource.mockReturnValue(true);
});

describe("插件市场索引卡片", () => {
  it("默认展示索引列表，添加入口只有一个", () => {
    const wrapper = mountCard();

    expect(wrapper.text()).toContain("插件索引");
    expect(wrapper.text()).toContain(BUILTIN.name);
    // 合并去重说明已移除，底部不再有提示行
    expect(wrapper.text()).not.toContain("多个索引会合并展示");
    expect(mocks.settings.addMarketSource).not.toHaveBeenCalled();
    expect(findButton(wrapper, "添加")).toBeTruthy();
    expect(wrapper.findAll("button").filter((button) => button.text() === "添加")).toHaveLength(1);
    // 列表视图没有输入框，说明没有第二处添加入口
    expect(wrapper.findAll("input")).toHaveLength(0);
    wrapper.unmount();
  });

  it("恢复默认作为小按钮放在插件索引标题右侧", async () => {
    const wrapper = mountCard();

    const titleRow = wrapper.find(".min-w-0 > div");
    expect(titleRow.text()).toContain("插件索引");
    await findButton(wrapper, "恢复默认")!.trigger("click");

    expect(mocks.settings.resetMarketSources).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("点添加后同一张卡片切到添加视图", async () => {
    const wrapper = mountCard();

    await openAdd(wrapper);

    expect(wrapper.text()).toContain("添加索引");
    expect(wrapper.text()).not.toContain("插件市场的数据来源，可添加自建索引");
    expect(wrapper.findAll("input")).toHaveLength(2);
    wrapper.unmount();
  });

  it("返回键回到索引列表", async () => {
    const wrapper = mountCard();
    await openAdd(wrapper);

    await wrapper.find('[aria-label="返回"]').trigger("click");

    expect(wrapper.text()).toContain("插件市场的数据来源，可添加自建索引");
    expect(wrapper.text()).not.toContain("添加索引");
    wrapper.unmount();
  });

  it("添加视图只保留返回按钮，不提供关闭按钮", async () => {
    const wrapper = mountCard();
    await openAdd(wrapper);

    expect(wrapper.find('[aria-label="关闭"]').exists()).toBe(false);
    await wrapper.find('[aria-label="返回"]').trigger("click");

    expect(wrapper.text()).toContain("插件市场的数据来源，可添加自建索引");
    expect(wrapper.text()).not.toContain("添加索引");
    wrapper.unmount();
  });

  it("添加成功后自动回到列表并提示", async () => {
    const wrapper = mountCard();
    await openAdd(wrapper);
    await fillDraft(wrapper, CUSTOM_URL);

    await findButton(wrapper, "添加")!.trigger("click");

    expect(mocks.settings.addMarketSource).toHaveBeenCalledWith("自建索引", CUSTOM_URL);
    expect(mocks.toast.success).toHaveBeenCalledWith("索引已添加");
    expect(wrapper.text()).toContain("插件市场的数据来源，可添加自建索引");
    expect(wrapper.findAll("input")).toHaveLength(0);
    wrapper.unmount();
  });

  it("添加失败时留在添加视图并给出原因", async () => {
    mocks.settings.addMarketSource.mockReturnValue(false);
    const wrapper = mountCard();
    await openAdd(wrapper);
    await fillDraft(wrapper, "https://example.org/plugin.js");

    await findButton(wrapper, "添加")!.trigger("click");

    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("添加索引");
    expect(wrapper.text()).toContain("地址不合法或已存在");
    expect(wrapper.findAll("input")).toHaveLength(2);
    wrapper.unmount();
  });

  it("再次进入添加视图不残留上次的输入与报错", async () => {
    mocks.settings.addMarketSource.mockReturnValue(false);
    const wrapper = mountCard();
    await openAdd(wrapper);
    await fillDraft(wrapper, "https://example.org/plugin.js");
    await findButton(wrapper, "添加")!.trigger("click");

    await wrapper.find('[aria-label="返回"]').trigger("click");
    mocks.settings.addMarketSource.mockReturnValue(true);
    await openAdd(wrapper);

    const inputs = wrapper.findAll("input");
    expect((inputs[0].element as HTMLInputElement).value).toBe("");
    expect((inputs[1].element as HTMLInputElement).value).toBe("");
    expect(wrapper.text()).not.toContain("地址不合法或已存在");
    wrapper.unmount();
  });
});
