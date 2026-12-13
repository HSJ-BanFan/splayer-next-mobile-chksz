import zhCN from "./locales/zh-CN.json";
import zhTW from "./locales/zh-TW.json";
import enUS from "./locales/en-US.json";
import jaJP from "./locales/ja-JP.json";

/**
 * 内置语言的消息表
 *
 * 这里的对象是插件词典的合并基准，注册插件语言时只在其副本上合并，绝不改写它们
 */
export const BUILTIN_MESSAGES = {
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  "en-US": enUS,
  "ja-JP": jaJP,
};
