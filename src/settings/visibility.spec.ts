import { describe, expect, it } from "vitest";
import type { SettingCategory, SettingItem, SettingSection } from "@/types/settings-schema";
import { getVisibleSettingsCategories } from "./visibility";

/**
 * 构造测试用设置项
 * @param key - 设置项键名
 * @param visible - 条件可见函数
 * @returns 设置项
 */
const makeItem = (key: string, visible?: () => boolean): SettingItem => ({
  key,
  type: "custom",
  ...(visible ? { visible } : {}),
});

/**
 * 构造测试用设置分区
 * @param id - 分区标识
 * @param items - 分区内设置项
 * @param visible - 条件可见函数
 * @returns 设置分区
 */
const makeSection = (
  id: string,
  items: SettingItem[],
  visible?: () => boolean,
): SettingSection => ({
  id,
  items,
  ...(visible ? { visible } : {}),
});

/**
 * 构造测试用设置分类
 * @param id - 分类标识
 * @param options - 可见条件、分区或自定义页面
 * @returns 设置分类
 */
const makeCategory = (
  id: string,
  options: Pick<SettingCategory, "visible" | "sections" | "component"> = {},
): SettingCategory => ({
  id,
  icon: {},
  ...options,
});

describe("getVisibleSettingsCategories", () => {
  it("跳过隐藏分类并保留始终可见的分类", () => {
    const hidden = makeCategory("hidden", {
      visible: () => false,
      sections: [makeSection("one", [makeItem("item")])],
    });
    const always = makeCategory("always", {
      sections: [makeSection("two", [makeItem("item")])],
    });
    const enabled = makeCategory("enabled", {
      visible: () => true,
      sections: [makeSection("three", [makeItem("item")])],
    });
    expect(getVisibleSettingsCategories([hidden, always, enabled])).toEqual([always, enabled]);
  });

  it("过滤无可见分区的分类，仅检查未隐藏的设置项", () => {
    const allSectionsHidden = makeCategory("allSectionsHidden", {
      sections: [
        makeSection("hidden", [makeItem("item")], () => false),
        makeSection("alsoHidden", [makeItem("item")], () => false),
      ],
    });
    const allItemsHidden = makeCategory("allItemsHidden", {
      sections: [
        makeSection("empty", [
          makeItem("hidden", () => false),
          makeItem("alsoHidden", () => false),
        ]),
      ],
    });
    const partlyVisible = makeCategory("partlyVisible", {
      sections: [
        makeSection("hidden", [makeItem("hiddenSectionItem")], () => false),
        makeSection("empty", [makeItem("hidden", () => false)]),
        makeSection("shown", [makeItem("hidden", () => false), makeItem("visible")]),
      ],
    });
    expect(
      getVisibleSettingsCategories([allSectionsHidden, allItemsHidden, partlyVisible]),
    ).toEqual([partlyVisible]);
  });

  it("保留可见的自定义页面并移除空分区声明", () => {
    const custom = makeCategory("custom", { component: {} });
    const hiddenCustom = makeCategory("hiddenCustom", {
      component: {},
      visible: () => false,
    });
    const emptySections = makeCategory("emptySections", { sections: [] });
    const missingSections = makeCategory("missingSections");
    expect(
      getVisibleSettingsCategories([custom, hiddenCustom, emptySections, missingSections]),
    ).toEqual([custom]);
  });
});
