import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import {
  resetOnlineRoutingPreferencesForTest,
  setOnlineRoutingPreferences,
} from "./usePreferredPlatform";

const mocks = vi.hoisted(() => ({
  isLoggedIn: false,
  runtimePlatform: "android",
  profile: null as {
    userId: number;
    nickname: string;
    avatarUrl?: string;
    vipType?: number;
  } | null,
}));

vi.mock("@/platform/capabilities", () => ({
  get platform() {
    return mocks.runtimePlatform;
  },
}));
vi.mock("@/stores/user", () => ({
  useUserStore: () => ({
    get isLoggedIn() {
      return mocks.isLoggedIn;
    },
    get profile() {
      return mocks.profile;
    },
  }),
}));
vi.mock("@/stores/data", () => ({
  useDataStore: () => ({
    getPlatformProfile: () => null,
  }),
}));

import { useOnlineFeatures } from "./useOnlineFeatures";

/** 在独立作用域内创建在线能力视图 */
const createFeatures = () => {
  const scope = effectScope();
  const features = scope.run(() => useOnlineFeatures())!;
  return { scope, features };
};

beforeEach(() => {
  mocks.isLoggedIn = false;
  mocks.profile = null;
  mocks.runtimePlatform = "android";
  resetOnlineRoutingPreferencesForTest();
});

afterEach(() => {
  globalThis.localStorage?.clear();
  resetOnlineRoutingPreferencesForTest();
});

describe("在线能力可用性", () => {
  it("默认首选网易云并登录时心动模式与其他入口直接可用", () => {
    mocks.isLoggedIn = true;
    mocks.profile = { userId: 1, nickname: "测试用户" };
    const { scope, features } = createFeatures();

    expect(features.availability.value.heartMode).toMatchObject({
      state: "available",
      feature: "recommend",
      providerPlatform: "netease",
      fallback: false,
    });
    expect(features.availability.value.likedSongs.state).toBe("available");
    expect(features.account.isLoggedIn.value).toBe(true);
    expect(features.account.platform.value).toBe("netease");
    expect(features.accountPresentation.value).toEqual({
      presentation: "authenticated",
      suppressUpsellCards: false,
    });
    scope.stop();
  });

  it("网易云未登录时入口需要登录并标注账号平台", () => {
    const { scope, features } = createFeatures();
    const heartMode = features.availability.value.heartMode;

    expect(heartMode.state).toBe("loginRequired");
    expect(heartMode.loginPlatform).toBe("netease");
    expect(features.account.isLoggedIn.value).toBe(false);
    scope.stop();
  });

  it("首选其他平台时按兜底开关回落到网易云或直接不可用", () => {
    mocks.isLoggedIn = true;
    setOnlineRoutingPreferences({ preferredPlatform: "qqmusic", fallbackToNetease: true });
    const { scope, features } = createFeatures();

    expect(features.availability.value.heartMode).toMatchObject({
      state: "available",
      selectedPlatform: "qqmusic",
      providerPlatform: "netease",
      fallback: true,
    });

    setOnlineRoutingPreferences({ fallbackToNetease: false });
    expect(features.availability.value.heartMode).toMatchObject({
      state: "unavailable",
      selectedPlatform: "qqmusic",
      fallback: false,
    });
    scope.stop();
  });
});
