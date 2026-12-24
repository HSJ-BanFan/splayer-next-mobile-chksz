import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingItem } from "@/types/settings-schema";

const state = vi.hoisted(() => ({
  settings: {
    system: {
      system: {
        notificationLyricAsTitle: false,
      },
    },
  },
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => state.settings,
}));
vi.mock("@/platform/capabilities", () => ({ can: () => true }));
vi.mock("~icons/lucide/mic-2", () => ({ default: {} }));
vi.mock("@/components/settings/custom/AmllDbServerConfig.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/LocalLyricRepoConfig.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/LyricSourceOrderConfig.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/LyricFormatOrderConfig.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/ExcludeLyricsConfig.vue", () => ({ default: {} }));

/** 取当前歌词分类中的配置项 */
const loadItems = async (): Promise<SettingItem[]> => {
  vi.resetModules();
  const category = (await import("./lyric")).default;
  return category.sections!.find((section) => section.id === "lyricGeneral")!.items;
};

describe("通知栏歌词翻译显示选项", () => {
  beforeEach(() => {
    state.settings.system.system.notificationLyricAsTitle = false;
  });

  it("作为通知栏歌词的子选项默认关闭并绑定独立持久化路径", async () => {
    const items = await loadItems();
    const parent = items.find((item) => item.key === "notificationLyricAsTitle")!;
    const child = parent.children?.find((item) => item.key === "notificationLyricShowTranslation");

    expect(parent.type).toBe("switch");
    expect(parent.hideChildren).toBe(true);
    expect(child).toEqual(
      expect.objectContaining({
        type: "switch",
        defaultValue: false,
        binding: {
          store: "settings",
          path: "system.system.notificationLyricShowTranslation",
        },
      }),
    );
  });

  it("仅在通知栏歌词开启后满足子选项展示条件", async () => {
    const items = await loadItems();
    const parent = items.find((item) => item.key === "notificationLyricAsTitle")!;

    expect(parent.childrenCondition?.()).toBe(false);
    state.settings.system.system.notificationLyricAsTitle = true;
    expect(parent.childrenCondition?.()).toBe(true);
  });
});
