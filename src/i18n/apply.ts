import type { LocaleId } from "@shared/types/settings";
import type { Ref } from "vue";
import i18n from "@/i18n";

// createI18n 从内置词典推导出的 Locale 只有四种内置语言，插件语言只能在运行时注入，
// 这里统一放宽一次，避免每个切换语言的地方各自断言
const activeLocale = i18n.global.locale as unknown as Ref<LocaleId>;

/**
 * 切换 vue-i18n 的当前语言
 * @param locale - 目标语言，内置语言或插件注册的语言
 */
export const setI18nLocale = (locale: LocaleId): void => {
  activeLocale.value = locale;
};

/**
 * 把界面语言落到 vue-i18n 与平台侧
 *
 * 渲染层切换语言必须同时更新 vue-i18n 实例与平台（主进程托盘文案、WebView 文档语言），
 * 只改一处会让托盘文案与界面语言错位
 * @param locale - 目标语言，内置语言或插件注册的语言
 */
export const applyLocale = (locale: LocaleId): void => {
  setI18nLocale(locale);
  window.api.system.setLocale(locale);
};
