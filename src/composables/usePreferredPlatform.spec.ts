import { afterEach, describe, expect, it } from "vitest";
import { effectScope } from "vue";
import {
  getOnlineRoutingPreferences,
  resetOnlineRoutingPreferencesForTest,
  setOnlineRoutingPreferences,
  usePreferredPlatform,
} from "./usePreferredPlatform";

afterEach(() => {
  globalThis.localStorage?.clear();
  resetOnlineRoutingPreferencesForTest();
});

describe("在线路由偏好", () => {
  it("默认首选网易云并随偏好更新响应式平台", () => {
    const scope = effectScope();
    const preferred = scope.run(() => usePreferredPlatform())!;
    expect(preferred.value).toBe("netease");

    setOnlineRoutingPreferences({ preferredPlatform: "qqmusic" });
    expect(preferred.value).toBe("qqmusic");
    scope.stop();
  });

  it("非法平台值不会覆盖当前选择且保留兜底开关", () => {
    setOnlineRoutingPreferences({ fallbackToNetease: false });
    expect(getOnlineRoutingPreferences()).toEqual({
      preferredPlatform: "netease",
      fallbackToNetease: false,
    });

    setOnlineRoutingPreferences({ preferredPlatform: "invalid" as never });
    expect(getOnlineRoutingPreferences().preferredPlatform).toBe("netease");
  });

  it("作用域销毁后不再跟随偏好变化", () => {
    const scope = effectScope();
    const preferred = scope.run(() => usePreferredPlatform())!;
    scope.stop();

    setOnlineRoutingPreferences({ preferredPlatform: "kugou" });
    expect(preferred.value).toBe("netease");
  });
});
