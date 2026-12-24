import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingCategory, SettingItem, SettingSection } from "@/types/settings-schema";
import { getVisibleSettingsCategories } from "@/settings/visibility";

vi.mock("@/components/settings/custom/StorageManager.vue", () => ({ default: {} }));

const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile";
const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

/** 按平台重新加载设置声明 */
const loadCategories = async (userAgent: string, navigatorPlatform: string) => {
  vi.stubGlobal("navigator", { userAgent, platform: navigatorPlatform });
  Object.assign(window, {
    api: { system: { platform: navigatorPlatform, installType: "portable" } },
  });
  for (const key of [
    "__APP_VERSION__",
    "__APP_REPO_URL__",
    "__APP_REPO_NAME__",
    "__APP_AUTHOR__",
    "__APP_HOMEPAGE__",
    "__APP_AUTHOR_URL__",
    "__COMMIT_HASH__",
    "__COMMIT_DATE__",
  ]) {
    vi.stubGlobal(key, "");
  }
  vi.resetModules();
  const [general, services, platforms, other, streaming, lyric, localCache, update] =
    await Promise.all([
      import("./general"),
      import("./services"),
      import("./platforms"),
      import("./other"),
      import("./streaming"),
      import("./lyric"),
      import("./localCache"),
      import("../sections/update"),
    ]);
  return {
    general: general.default,
    services: services.default,
    platforms: platforms.default,
    other: other.default,
    streaming: streaming.default,
    lyric: lyric.default,
    localCache: localCache.default,
    update: { id: "update", sections: [update.updateSection] },
  };
};

/** 按标识取设置分区 */
const sectionOf = (
  category: Pick<SettingCategory, "sections">,
  id: string,
): SettingSection | undefined => category.sections?.find((section) => section.id === id);

/** 按标识取设置项 */
const itemOf = (
  category: Pick<SettingCategory, "sections">,
  id: string,
  key: string,
): SettingItem | undefined => sectionOf(category, id)?.items.find((item) => item.key === key);

/** 判断分区及其设置项是否同时可见 */
const visibleItem = (
  category: Pick<SettingCategory, "sections">,
  sectionId: string,
  key: string,
): boolean | undefined => {
  const section = sectionOf(category, sectionId);
  if (!section) return undefined;
  if (section.visible && !section.visible()) return false;
  const item = itemOf(category, sectionId, key);
  if (!item) return undefined;
  return item.visible ? item.visible() : true;
};

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "api");
  vi.resetModules();
});

describe("Android 设置可见性", () => {
  it("隐藏无消费入口的桌面系统项并保留 Android 可用项", async () => {
    const { general } = await loadCategories(ANDROID_UA, "android");
    expect(visibleItem(general, "systemConfig", "taskbarProgress")).toBe(false);
    expect(visibleItem(general, "systemConfig", "orpheusProtocol")).toBe(false);
    expect(visibleItem(general, "systemConfig", "rememberWindowState")).toBe(false);
    expect(visibleItem(general, "debug", "showPerformanceMonitor")).toBe(true);
    expect(visibleItem(general, "backupReset", "storageManager")).toBe(true);
  });

  it("隐藏未接入的网络、媒体、Discord 与 Last.fm 分区", async () => {
    const { services } = await loadCategories(ANDROID_UA, "android");
    expect(visibleItem(services, "network", "networkProxyProtocol")).toBe(false);
    expect(visibleItem(services, "network", "neteaseRealIp")).toBe(false);
    expect(visibleItem(services, "media", "systemMediaControls")).toBe(false);
    expect(visibleItem(services, "discord", "discordEnabled")).toBe(false);
    expect(visibleItem(services, "lastfm", "lastfmEnabled")).toBe(false);
    expect(visibleItem(services, "externalApi", "externalApiEnabled")).toBe(false);
    expect(getVisibleSettingsCategories([services])).toEqual([]);
  });

  it("平台登录仍在其他设置中，搜索平台排序分类保持独立", async () => {
    const { platforms, other, streaming, lyric, localCache, update } = await loadCategories(
      ANDROID_UA,
      "android",
    );
    expect(sectionOf(other, "platformLogin")).toBeDefined();
    expect(sectionOf(other, "platformConfig")).toBeDefined();
    expect(sectionOf(platforms, "platformLogin")).toBeUndefined();
    expect(sectionOf(platforms, "platformConfig")).toBeUndefined();
    expect(visibleItem(other, "platformLogin", "qmAccount")).toBe(true);
    expect(visibleItem(other, "platformLogin", "kgAccount")).toBe(true);
    expect(visibleItem(other, "platformConfig", "kugouLoginVersion")).toBe(true);
    expect(visibleItem(platforms, "platforms", "platforms")).toBe(true);
    expect(visibleItem(other, "updateMirror", "updateMirror")).toBe(true);
    expect(visibleItem(other, "preset", "showSubtitle")).toBe(true);
    expect(visibleItem(streaming, "streaming", "streamingEnabled")).toBe(true);
    expect(visibleItem(streaming, "mediaServerManagement", "streamingServerList")).toBe(true);
    expect(visibleItem(lyric, "lyricContent", "cjkTransform")).toBe(false);
    expect(visibleItem(lyric, "lyricExtensions", "enableOnlineTTMLLyric")).toBe(true);
    expect(itemOf(localCache, "songCache", "enableSongCache")?.visible?.() ?? true).toBe(true);
    expect(
      itemOf(localCache, "songCache", "enableSongCache")
        ?.children?.find((item) => item.key === "songCacheSizeLimit")
        ?.visible?.(),
    ).toBe(false);
    expect(itemOf(update, "update", "updateChannel")?.visible?.()).toBe(false);
  });
});

describe("桌面设置可见性", () => {
  it("保留桌面系统、服务与平台项", async () => {
    const { general, services, platforms, other, streaming, lyric, localCache, update } =
      await loadCategories(DESKTOP_UA, "win32");
    expect(visibleItem(general, "systemConfig", "taskbarProgress")).toBe(true);
    expect(visibleItem(general, "systemConfig", "orpheusProtocol")).toBe(true);
    expect(visibleItem(services, "network", "networkProxyProtocol")).toBe(true);
    expect(visibleItem(services, "network", "neteaseRealIp")).toBe(true);
    expect(visibleItem(services, "media", "systemMediaControls")).toBe(true);
    expect(visibleItem(services, "discord", "discordEnabled")).toBe(true);
    expect(visibleItem(services, "lastfm", "lastfmEnabled")).toBe(true);
    expect(sectionOf(other, "platformLogin")).toBeDefined();
    expect(sectionOf(other, "platformConfig")).toBeDefined();
    expect(sectionOf(platforms, "platformLogin")).toBeUndefined();
    expect(sectionOf(platforms, "platformConfig")).toBeUndefined();
    expect(visibleItem(other, "platformLogin", "qmAccount")).toBe(true);
    expect(visibleItem(other, "platformLogin", "kgAccount")).toBe(true);
    expect(visibleItem(other, "platformConfig", "kugouLoginVersion")).toBe(true);
    expect(visibleItem(platforms, "platforms", "platforms")).toBe(true);
    expect(visibleItem(streaming, "streaming", "streamingEnabled")).toBe(true);
    expect(visibleItem(lyric, "lyricContent", "cjkTransform")).toBe(true);
    expect(
      itemOf(localCache, "songCache", "enableSongCache")
        ?.children?.find((item) => item.key === "songCacheSizeLimit")
        ?.visible?.(),
    ).toBe(true);
    expect(visibleItem(update, "update", "updateChannel")).toBe(true);
    expect(getVisibleSettingsCategories([services])).toEqual([services]);
  });
});
