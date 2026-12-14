import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import UpdateMirrorDialog from "@/components/modals/UpdateMirrorDialog.vue";
import UpdateMirrorConfig from "./UpdateMirrorConfig.vue";

const mocks = vi.hoisted(() => ({
  settings: {
    system: { update: { useMirror: false, mirrors: [] as string[] } },
    setSystem: vi.fn(async (path: string, value: unknown) => {
      if (path === "update.useMirror") mocks.settings.system.update.useMirror = value as boolean;
      if (path === "update.mirrors") mocks.settings.system.update.mirrors = value as string[];
    }),
  },
}));

vi.mock("@/stores/settings", () => ({ useSettingsStore: () => mocks.settings }));

const mountConfig = () =>
  mount(UpdateMirrorConfig, {
    global: {
      plugins: [
        createI18n({ legacy: false, locale: "zh-CN", missingWarn: false, fallbackWarn: false }),
      ],
      components: {
        UpdateMirrorDialog,
        SDialog: {
          props: ["open"],
          emits: ["update:open"],
          template:
            '<div v-if="open" class="dialog"><slot/><slot name="footer" :close="() => $emit(\'update:open\', false)"/></div>',
        },
        SSwitch: {
          props: ["modelValue"],
          emits: ["update:modelValue"],
          template:
            '<button class="switch" :data-checked="modelValue" @click="$emit(\'update:modelValue\', !modelValue)"/>',
        },
        SButton: { template: "<button><slot/></button>" },
        SInput: { props: ["modelValue"], template: '<input class="input" :value="modelValue"/>' },
        SCard: { template: "<div><slot/></div>" },
        IconLucideTrash2: { template: "<span />" },
        IconLucidePlus: { template: "<span />" },
      },
    },
  });

/** 按文案找按钮 */
const findButton = (wrapper: ReturnType<typeof mountConfig>, text: string) =>
  wrapper.findAll("button").find((button) => button.text() === text);

/** 点设置行按钮展开配置弹窗 */
const openConfig = async (wrapper: ReturnType<typeof mountConfig>) => {
  await findButton(wrapper, "settings.updateMirror.button")!.trigger("click");
};

/** 风险确认弹窗（后挂载，位于配置弹窗之后） */
const riskDialog = (wrapper: ReturnType<typeof mountConfig>) => wrapper.findAll(".dialog").at(-1)!;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.system.update.useMirror = false;
  mocks.settings.system.update.mirrors = [];
});

describe("加速下载设置行", () => {
  it("设置行只保留配置按钮，开关不再出现在行内", () => {
    const wrapper = mountConfig();

    expect(findButton(wrapper, "settings.updateMirror.button")).toBeTruthy();
    expect(wrapper.find(".switch").exists()).toBe(false);
    wrapper.unmount();
  });

  it("点配置按钮后弹窗内提供开关，默认关闭", async () => {
    const wrapper = mountConfig();
    await openConfig(wrapper);

    expect(wrapper.find(".switch").attributes("data-checked")).toBe("false");
    wrapper.unmount();
  });
});

describe("弹窗内开关与风险确认", () => {
  it("开启开关先弹风险确认，取消则保持关闭", async () => {
    const wrapper = mountConfig();
    await openConfig(wrapper);

    await wrapper.find(".switch").trigger("click");
    expect(riskDialog(wrapper).text()).toContain("settings.updateMirror.riskContent");

    await riskDialog(wrapper).findAll("button")[0].trigger("click");
    expect(mocks.settings.setSystem).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("确认风险后才写入配置", async () => {
    const wrapper = mountConfig();
    await openConfig(wrapper);

    await wrapper.find(".switch").trigger("click");
    await riskDialog(wrapper).findAll("button").at(-1)!.trigger("click");
    await flushPromises();

    expect(mocks.settings.setSystem).toHaveBeenCalledWith("update.useMirror", true);
    wrapper.unmount();
  });

  it("已启用时关开关直接写回，不再弹风险确认且弹窗保持打开", async () => {
    mocks.settings.system.update.useMirror = true;
    const wrapper = mountConfig();
    await openConfig(wrapper);

    await wrapper.find(".switch").trigger("click");

    expect(wrapper.text()).not.toContain("settings.updateMirror.riskContent");
    expect(mocks.settings.setSystem).toHaveBeenCalledWith("update.useMirror", false);
    expect(wrapper.find(".switch").exists()).toBe(true);
    wrapper.unmount();
  });
});

describe("镜像地址编辑", () => {
  it("镜像地址去空去重后写回配置", async () => {
    mocks.settings.system.update.mirrors = [" https://ghfast.top ", "https://ghfast.top", ""];
    const wrapper = mountConfig();
    await openConfig(wrapper);

    await wrapper.findAll(".dialog")[0].findAll("button").at(-1)!.trigger("click");
    await flushPromises();

    expect(mocks.settings.setSystem).toHaveBeenCalledWith("update.mirrors", ["https://ghfast.top"]);
    wrapper.unmount();
  });
});
