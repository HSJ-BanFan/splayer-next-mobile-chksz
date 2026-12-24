import { mount, flushPromises } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, nextTick, reactive } from "vue";
import { createI18n } from "vue-i18n";
import EqualizerDialog from "./EqualizerDialog.vue";

const mocks = vi.hoisted(() => ({
  platform: "android" as "android" | "desktop",
  settings: null as null | Record<string, any>,
  setSystem: vi.fn(),
}));

vi.mock("@/platform/detect", () => ({
  detectPlatform: () => mocks.platform,
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => mocks.settings,
}));

const SSlider = defineComponent({
  name: "SSlider",
  props: { modelValue: Number, min: Number, max: Number },
  emits: ["change", "update:modelValue"],
  template: '<div class="slider-stub"></div>',
});

/** 挂载均衡器面板，桌面与 Android 共用同一套弹窗壳 */
const mountDialog = (open = true) =>
  mount(EqualizerDialog, {
    props: { open },
    global: {
      plugins: [
        createI18n({ legacy: false, locale: "zh-CN", missingWarn: false, fallbackWarn: false }),
      ],
      components: {
        SDialog: { template: '<div><slot /><slot name="footer" :close="() => {}" /></div>' },
        SCard: { template: "<div><slot /></div>" },
        SDivider: { template: "<hr />" },
        SSwitch: {
          name: "SSwitch",
          props: ["modelValue"],
          emits: ["update:modelValue"],
          template: "<button />",
        },
        SSelect: {
          name: "SSelect",
          props: ["modelValue", "options", "disabled"],
          emits: ["update:modelValue"],
          template: "<div />",
        },
        SButton: { template: "<button><slot /></button>" },
        SSlider,
      },
    },
  });

/** 按点号路径写入模拟配置 */
const setByPath = (target: Record<string, any>, path: string, value: unknown): void => {
  const keys = path.split(".");
  let cursor = target;
  for (const key of keys.slice(0, -1)) cursor = cursor[key];
  cursor[keys[keys.length - 1]] = value;
};

/** 创建可手动放行的异步门闸 */
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

/**
 * 初始化指定平台和前置增益的模拟设置
 * @param preamp - 初始前置增益
 * @param platform - 当前模拟平台
 */
const resetSettings = (preamp: number, platform: "android" | "desktop") => {
  mocks.platform = platform;
  mocks.setSystem.mockReset();
  mocks.setSystem.mockImplementation(async (key: string, value: unknown) => {
    setByPath(mocks.settings!.system, key, value);
  });
  mocks.settings = reactive({
    system: {
      player: {
        equalizer: {
          enabled: true,
          preset: "custom",
          bands: [0, 1, 2, 3, 4, 5, 4, 3, 2, 1],
          preamp,
        },
      },
    },
    setSystem: mocks.setSystem,
  });
};

describe("均衡器前置增益的平台范围与保存防回跳", () => {
  beforeEach(() => resetSettings(-6, "android"));

  it("Android 打开面板时把旧存档负前置增益归零并写回", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    const preamp = wrapper.findAllComponents(SSlider)[0];

    expect(preamp.props("min")).toBe(0);
    expect(preamp.props("max")).toBe(12);
    expect(preamp.props("modelValue")).toBe(0);
    expect(mocks.setSystem).toHaveBeenCalledWith("player.equalizer.preamp", 0);
    expect(wrapper.text()).toContain("0dB");
    expect(wrapper.text()).not.toContain("-6dB");
    wrapper.unmount();
  });

  it("Android 从关闭切换为打开时也归一化旧值", async () => {
    const wrapper = mountDialog(false);
    await flushPromises();
    expect(mocks.setSystem).not.toHaveBeenCalled();

    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(mocks.setSystem).toHaveBeenCalledWith("player.equalizer.preamp", 0);
    wrapper.unmount();
  });

  it("Android 提交时再次限制为不小于 0，负值不会下发给原生", async () => {
    resetSettings(3, "android");
    const wrapper = mountDialog();
    await flushPromises();
    const preamp = wrapper.findAllComponents(SSlider)[0];
    mocks.setSystem.mockClear();

    preamp.vm.$emit("change", -5);
    await nextTick();
    expect(wrapper.text()).toContain("-5dB");
    preamp.vm.$emit("update:modelValue", -5);
    await flushPromises();

    expect(mocks.setSystem).toHaveBeenCalledWith("player.equalizer.preamp", 0);
    expect(mocks.setSystem).not.toHaveBeenCalledWith("player.equalizer.preamp", -5);
    expect(preamp.props("modelValue")).toBe(0);
    expect(wrapper.text()).toContain("0dB");
    wrapper.unmount();
  });

  it("桌面保留 -12 至 12 dB 范围与旧负值", async () => {
    resetSettings(-6, "desktop");
    const wrapper = mountDialog();
    await flushPromises();
    const preamp = wrapper.findAllComponents(SSlider)[0];

    expect(preamp.props("min")).toBe(-12);
    expect(preamp.props("modelValue")).toBe(-6);
    expect(mocks.setSystem).not.toHaveBeenCalled();

    preamp.vm.$emit("change", -9);
    await nextTick();
    preamp.vm.$emit("update:modelValue", -9);
    await flushPromises();
    expect(mocks.setSystem).toHaveBeenCalledWith("player.equalizer.preamp", -9);
    expect(preamp.props("modelValue")).toBe(-9);
    wrapper.unmount();
  });

  it("保存未完成时保留最新前级值，不回跳到旧配置", async () => {
    resetSettings(-6, "desktop");
    const gate = deferred();
    mocks.setSystem.mockImplementation(async (key: string, value: unknown) => {
      await gate.promise;
      setByPath(mocks.settings!.system, key, value);
    });
    const wrapper = mountDialog();
    await flushPromises();
    const preamp = wrapper.findAllComponents(SSlider)[0];

    preamp.vm.$emit("change", -3);
    await nextTick();
    preamp.vm.$emit("update:modelValue", -3);
    await nextTick();
    expect(preamp.props("modelValue")).toBe(-3);
    expect(wrapper.text()).toContain("-3dB");

    gate.resolve();
    await flushPromises();
    expect(preamp.props("modelValue")).toBe(-3);
    expect(wrapper.text()).toContain("-3dB");
    wrapper.unmount();
  });

  it("切换预设期间同时预览并保存频段，避免先显示旧频段", async () => {
    resetSettings(0, "desktop");
    const gate = deferred();
    mocks.setSystem.mockImplementation(async (key: string, value: unknown) => {
      await gate.promise;
      setByPath(mocks.settings!.system, key, value);
    });
    const wrapper = mountDialog();
    await flushPromises();
    mocks.setSystem.mockClear();

    wrapper.findComponent({ name: "SSelect" }).vm.$emit("update:modelValue", "rock");
    await nextTick();
    const sliders = wrapper.findAllComponents(SSlider);
    expect(sliders[1].props("modelValue")).toBe(4);
    expect(sliders[2].props("modelValue")).toBe(3);

    gate.resolve();
    await flushPromises();
    expect(mocks.setSystem).toHaveBeenCalledWith("player.equalizer.preset", "rock");
    expect(mocks.setSystem).toHaveBeenCalledWith(
      "player.equalizer.bands",
      [4, 3, -2, -3, -1, 2, 4, 5, 5, 5],
    );
    expect(sliders[1].props("modelValue")).toBe(4);
    wrapper.unmount();
  });

  it("重置同时恢复平直频段与前级增益", async () => {
    resetSettings(-6, "desktop");
    const wrapper = mountDialog();
    await flushPromises();
    mocks.setSystem.mockClear();

    const reset = wrapper.findAll("button").find((button) => button.text() === "common.reset");
    await reset!.trigger("click");
    await flushPromises();

    expect(mocks.setSystem).toHaveBeenCalledWith("player.equalizer.preset", "flat");
    expect(mocks.setSystem).toHaveBeenCalledWith(
      "player.equalizer.bands",
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    );
    expect(mocks.setSystem).toHaveBeenCalledWith("player.equalizer.preamp", 0);
    wrapper.unmount();
  });

  it("开关均衡器时写入启用状态", async () => {
    resetSettings(0, "desktop");
    const wrapper = mountDialog();
    await flushPromises();
    mocks.setSystem.mockClear();

    wrapper.findComponent({ name: "SSwitch" }).vm.$emit("update:modelValue", false);
    await flushPromises();
    expect(mocks.setSystem).toHaveBeenCalledWith("player.equalizer.enabled", false);
    wrapper.unmount();
  });
});
