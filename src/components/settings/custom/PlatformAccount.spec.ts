import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import type { PlatformProfile } from "@shared/types/platform";
import PlatformAccount from "./PlatformAccount.vue";

const mocks = vi.hoisted(() => ({
  profile: null as unknown,
  adapter: {
    displayNameKey: "settings.platformLogin.platform.qqmusic",
    userIdLabel: "UIN",
    fetchProfile: vi.fn(async () => null),
    logout: vi.fn(async () => {}),
  },
}));

vi.mock("@/stores/data", () => ({
  useDataStore: () => ({
    getPlatformProfile: () => mocks.profile,
    setPlatformProfile: vi.fn(),
    clearPlatformProfile: vi.fn(),
  }),
}));
vi.mock("@/apis/login/platform", () => ({
  getPlatformAccountAdapter: () => mocks.adapter,
}));
vi.mock("@/composables/useToast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/utils/config", () => ({ REPO_NAME: "SPlayer-Next" }));

/** 挂载平台登录卡片，四语言包只提供本卡片用到的文案 */
const mountCard = () =>
  mount(PlatformAccount, {
    props: { platform: "qqmusic" as const },
    global: {
      plugins: [
        createI18n({
          legacy: false,
          locale: "zh-CN",
          missingWarn: false,
          fallbackWarn: false,
          messages: {
            "zh-CN": {
              settings: {
                platformLogin: {
                  title: "登录 {name} 账号",
                  desc: "登录后可使用该平台的搜索与播放",
                  platform: { qqmusic: "QQ音乐" },
                },
              },
            },
          },
        }),
      ],
      stubs: {
        SDialog: { template: "<div><slot/><slot name='footer' :close='() => {}'/></div>" },
        SDropdownMenu: true,
        SLogo: true,
        SInput: true,
        QrLoginPanel: true,
        SButton: { template: "<button><slot/></button>" },
        STag: { template: "<span class='tag'><slot/></span>" },
        IconLucideMusic: { template: "<i class='icon-music'/>" },
        IconLucideUnplug: true,
        IconLucideKey: true,
        IconLucideQrCode: true,
        IconLucideChevronDown: true,
        IconLucideLogIn: true,
        IconLucideX: true,
      },
    },
  });

const profile: PlatformProfile = {
  userId: "10086",
  nickname: "听歌的人",
  avatarUrl: "https://example.com/avatar.png",
  isVip: true,
};

describe("平台登录卡片", () => {
  beforeEach(() => {
    mocks.profile = null;
  });

  it("未登录时平台标签、名称文案与占位图标同时渲染", async () => {
    const wrapper = mountCard();
    await flushPromises();

    expect(wrapper.find(".tag").text()).toBe("QQ音乐");
    expect(wrapper.text()).toContain("登录 QQ音乐 账号");
    expect(wrapper.find(".icon-music").exists()).toBe(true);
    expect(wrapper.find("img").exists()).toBe(false);
    wrapper.unmount();
  });

  it("已登录时展示头像与昵称，不再显示占位图标", async () => {
    mocks.profile = profile;
    const wrapper = mountCard();
    await flushPromises();

    expect(wrapper.get("img").attributes("src")).toBe(profile.avatarUrl);
    expect(wrapper.text()).toContain(profile.nickname);
    expect(wrapper.find(".icon-music").exists()).toBe(false);
    wrapper.unmount();
  });

  it("窄屏下身份区单独成行、动作按钮可换行，避免名称与图标被挤压", async () => {
    const wrapper = mountCard();
    await flushPromises();

    const card = wrapper.get("[class*='lt-md:flex-col']");
    expect(card.classes()).toContain("justify-between");
    const actions = wrapper.get("[class*='flex-wrap']");
    expect(actions.classes()).toContain("shrink-0");
    expect(wrapper.get("[class*='min-w-0']").classes()).toContain("flex-1");
    wrapper.unmount();
  });
});
