import type { SettingCategory, SettingItem, SettingSection } from "@/types/settings-schema";

/**
 * 判断分区是否包含可展示的设置项
 * @param section - 设置分区
 * @returns 分区及其至少一个设置项均可见
 */
const hasVisibleItems = (section: SettingSection): boolean =>
  (section.visible?.() ?? true) &&
  section.items.some((item: SettingItem) => item.visible?.() ?? true);

/**
 * 过滤当前平台有效的设置分类
 * @param categories - 完整设置分类声明
 * @returns 保留自定义页面或至少含一个非空可见分区的分类
 */
export const getVisibleSettingsCategories = (
  categories: readonly SettingCategory[],
): SettingCategory[] =>
  categories.filter(
    (category) =>
      (category.visible?.() ?? true) &&
      (category.component !== undefined || category.sections?.some(hasVisibleItems) === true),
  );
