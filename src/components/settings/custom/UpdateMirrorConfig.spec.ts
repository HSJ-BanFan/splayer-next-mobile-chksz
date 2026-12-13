import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import UpdateMirrorConfig from "./UpdateMirrorConfig.vue";

const mocks = vi.hoisted(() => ({
  settings: {
    system: { update: { useMirror: false, mirrors: [] as string[] } },
    setSystem: vi.fn(async () => {}),
  },
}));

vi.mock("@/stores/settings", () => ({ useSettingsStore: () => mocks.settings }));

const mountConfig = () =>
  mount(UpdateMirrorConfig, {
    global: {
      plugins: [
        createI18n({ legacy: false, locale: "zh-CN", missingWarn: false, fallbackWarn: false }),
      ],
      stubs: {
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
      },
    },
  });

/** 按文案找按钮 */
const findButton = (wrapper: ReturnType<typeof mountConfig>, text: string) =>
  wrapper.findAll("button").find((button) => button.text() === text);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.system.update.useMirror = false;
  mocks.settings.system.update.mirrors = [];
});

describe("加速下载开关", () => {
  it("默认关闭，且未启用时提示直连 GitHub", () => {
    const wrapper = mountConfig();

    expect(wrapper.find(".switch").attributes("data-checked")).toBe("false");
    expect(wrapper.text()).toContain("settings.updateMirror.disabledHint");
    wrapper.unmount();
  });

  it("打开开关先弹风险确认，取消则保持关闭", async () => {
    const wrapper = mountConfig();

    await wrapper.find(".switch").trigger("click");
    expect(wrapper.text()).toContain("settings.updateMirror.riskContent");

    await findButton(wrapper, "common.cancel")!.trigger("click");
    expect(mocks.settings.setSystem).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("确认风险后才写入配置", async () => {
    const wrapper = mountConfig();

    await wrapper.find(".switch").trigger("click");
    await findButton(wrapper, "settings.updateMirror.riskAccept")!.trigger("click");

    expect(mocks.settings.setSystem).toHaveBeenCalledWith("update.useMirror", true);
    wrapper.unmount();
  });

  it("已启用时点开关直接关闭，不再弹风险确认", async () => {
    mocks.settings.system.update.useMirror = true;
    const wrapper = mountConfig();

    await wrapper.find(".switch").trigger("click");

    expect(wrapper.text()).not.toContain("settings.updateMirror.riskContent");
    expect(mocks.settings.setSystem).toHaveBeenCalledWith("update.useMirror", false);
    wrapper.unmount();
  });

  it("镜像地址去空去重后写回配置", async () => {
    mocks.settings.system.update.mirrors = [" https://ghfast.top ", "https://ghfast.top", ""];
    const wrapper = mountConfig();

    await findButton(wrapper, "settings.updateMirror.button")!.trigger("click");
    await wrapper.findAll(".dialog").at(-1)!.findAll("button").at(-1)!.trigger("click");

    expect(mocks.settings.setSystem).toHaveBeenCalledWith("update.mirrors", ["https://ghfast.top"]);
    wrapper.unmount();
  });
});
