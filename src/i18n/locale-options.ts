import { computed } from "vue";
import { BUILTIN_LOCALES } from "@shared/types/settings";
import type { LocaleId } from "@shared/types/settings";
import { pluginLocaleOptions } from "@/i18n/plugin-locales";

/** 语言选择项 */
export interface LocaleOption {
  /** 语言代码 */
  value: LocaleId;
  /** 选择器展示文案 */
  label: string;
}

/** 语言选择器的全部选项，内置语言在前，插件语言按注册顺序追加 */
export const localeOptions = computed<LocaleOption[]>(() => [
  ...BUILTIN_LOCALES.map(({ value, label }) => ({ value, label })),
  ...pluginLocaleOptions.value.map(({ value, label }) => ({ value, label })),
]);
