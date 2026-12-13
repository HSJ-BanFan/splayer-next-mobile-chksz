import type { LocaleId } from "@shared/types/settings";
import { createI18n } from "vue-i18n";
import { BUILTIN_MESSAGES } from "./messages";

// locale 收窄成内置语言时 i18n.global.locale 就只接受四种代码，插件语言无法切入，
// 因此这里按 LocaleId 声明初始值，让当前语言在运行时可以是任意已注册的代码
// vue-i18n 把 messages 容器本身当作自己的词条仓库，插件语言写入时会替换容器里的整个
// 语言条目；这里传一份浅拷贝，静态导入的 BUILTIN_MESSAGES 保持为不被改写的基线
const i18n = createI18n({
  legacy: false,
  locale: "zh-CN" as LocaleId,
  fallbackLocale: "en-US" as LocaleId,
  messages: { ...BUILTIN_MESSAGES },
});

export default i18n;
