import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import type { OnlineSurfaceAvailability, OnlineSurfaceState } from "@shared/types/online";

const mocks = vi.hoisted(() => ({
  availability: null as unknown as OnlineSurfaceAvailability,
  suppressUpsellCards: false,
  status: { fmOptions: undefined as { mode?: string; submode?: string } | undefined },
  playPersonalFm: vi.fn(),
  toast: { success: vi.fn(), warning: vi.fn() },
}));

vi.mock("vue-i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue-i18n")>();
  return { ...actual, useI18n: () => ({ t: (key: string) => key }) };
});
vi.mock("@/core/player", () => ({ playPersonalFm: mocks.playPersonalFm }));
vi.mock("@/stores/status", () => ({ useStatusStore: () => mocks.status }));
vi.mock("@/composables/useToast", () => ({ toast: mocks.toast }));
vi.mock("@/composables/useOnlineFeatures", () => ({
  useOnlineFeatures: () => ({
    availability: { value: { personalFm: mocks.availability } },
    suppressUpsellCards: { value: mocks.suppressUpsellCards },
  }),
}));
import FmModeDialog from "./FmModeDialog.vue";

const DialogStub = {
  props: { open: { type: Boolean, default: false }, title: { type: String, default: "" } },
  emits: ["update:open"],
  template: "<div v-if='open' data-testid='fm-dialog'><slot /></div>",
};
const SCardStub = {
  props: { hoverable: Boolean, selected: Boolean, variant: String, size: String },
  template: "<div class='fm-mode'><slot /></div>",
};
const STagStub = {
  template: "<button type='button' class='fm-scene'><slot /></button>",
};

/** 生成私人 FM 能力状态，真实解析由 availability 覆盖 */
const personalFm = (
  state: OnlineSurfaceState,
  providerPlatform?: OnlineSurfaceAvailability["providerPlatform"],
): OnlineSurfaceAvailability => {
  const result: OnlineSurfaceAvailability = {
    surface: "personalFm",
    state,
    selectedPlatform: "kugou",
    feature: "recommend",
    fallback: providerPlatform === "netease",
  };
  if (providerPlatform) {
    result.providerPlatform = providerPlatform;
    result.providerId = `official:${providerPlatform}`;
  }
  if (state === "loginRequired") result.loginPlatform = providerPlatform;
  return result;
};

/** 挂载已打开的 FM 模式对话框 */
const mountDialog = () =>
  mount(FmModeDialog, {
    props: { open: true },
    global: { stubs: { SDialog: DialogStub, SCard: SCardStub, STag: STagStub } },
  });

const unavailableReason = "当前所选平台未提供私人 FM";

beforeEach(() => {
  mocks.availability = personalFm("unavailable");
  mocks.suppressUpsellCards = false;
  mocks.status.fmOptions = undefined;
  mocks.playPersonalFm.mockResolvedValue(true);
});

describe("私人 FM 模式对话框的不可用态", () => {
  it("没有真实 FM 提供方时以内联原因禁用模式与场景，不弹 toast 且点击不生效", async () => {
    const wrapper = mountDialog();
    await flushPromises();

    const status = wrapper.get("[role='status']");
    expect(status.text()).toBe(unavailableReason);
    expect(status.text()).not.toContain("暂不支持");
    const modes = wrapper.findAll(".fm-mode");
    expect(modes).toHaveLength(1);
    for (const mode of modes) {
      expect(mode.attributes("aria-disabled")).toBe("true");
      expect(mode.attributes("title")).toBe(unavailableReason);
      expect(mode.classes()).toContain("cursor-not-allowed");
    }
    const scenes = wrapper.findAll(".fm-scene");
    expect(scenes).toHaveLength(0);
    for (const scene of scenes) {
      expect(scene.attributes("aria-disabled")).toBe("true");
      expect(scene.attributes("title")).toBe(unavailableReason);
    }

    await modes[0]!.trigger("click");
    await flushPromises();
    expect(mocks.playPersonalFm).not.toHaveBeenCalled();
    expect(mocks.toast.warning).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(wrapper.emitted("update:open")).toBeUndefined();
  });

  it("网易云 FM 需要登录时解释原因并保持禁用，不静默发起请求", async () => {
    mocks.availability = personalFm("loginRequired", "netease");
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.get("[role='status']").text()).toBe("player.fm.needLogin");
    expect(wrapper.get(".fm-mode").attributes("aria-disabled")).toBe("true");
    await wrapper.get(".fm-mode").trigger("click");
    await flushPromises();
    expect(mocks.playPersonalFm).not.toHaveBeenCalled();
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it("账号引导被抑制时只说明路由现状，不展示登录权益文案", async () => {
    mocks.availability = personalFm("loginRequired", "netease");
    mocks.suppressUpsellCards = true;
    const wrapper = mountDialog();
    await flushPromises();

    const status = wrapper.get("[role='status']");
    expect(status.text()).toBe("当前所选平台未提供私人 FM");
    expect(status.text()).not.toContain("登录");
    await wrapper.get(".fm-mode").trigger("click");
    await flushPromises();
    expect(mocks.playPersonalFm).not.toHaveBeenCalled();
  });
});

describe("私人 FM 模式对话框的可用路径", () => {
  it("网易云可用时不显示禁用原因，切换模式会真实调用播放器并关闭对话框", async () => {
    mocks.availability = personalFm("available", "netease");
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find("[role='status']").exists()).toBe(false);
    const modes = wrapper.findAll(".fm-mode");
    for (const mode of modes) {
      expect(mode.attributes("aria-disabled")).toBe("false");
      expect(mode.attributes("title")).toBeUndefined();
      expect(mode.classes()).toContain("cursor-pointer");
    }

    await modes[1]!.trigger("click");
    await flushPromises();
    expect(mocks.playPersonalFm).toHaveBeenCalledExactlyOnceWith({ mode: "FAMILIAR" });
    expect(mocks.toast.success).toHaveBeenCalledExactlyOnceWith("已切换至 「熟悉模式」");
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
  });

  it("网易云可用时场景标签可切换场景模式", async () => {
    mocks.availability = personalFm("available", "netease");
    const wrapper = mountDialog();
    await flushPromises();

    await wrapper.get(".fm-scene").trigger("click");
    await flushPromises();
    expect(mocks.playPersonalFm).toHaveBeenCalledExactlyOnceWith({
      mode: "SCENE_RCMD",
      submode: "EXERCISE",
    });
    expect(mocks.toast.success).toHaveBeenCalledExactlyOnceWith("已切换至 「运动」场景");
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
  });
});
