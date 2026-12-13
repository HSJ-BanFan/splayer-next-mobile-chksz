import type { LocaleCode } from "@shared/types/settings";

/**
 * 把系统语言标签归一化为界面语言
 *
 * 繁体区（台湾、香港、澳门）与 zh-Hant-* 统一归到 zh-TW，日语归到 ja-JP，
 * 简体区归到 zh-CN，其余语言一律回退英文
 * @param tag - 系统语言标签，如 navigator.language
 * @returns 对应的界面语言
 */
export const resolveLocale = (tag?: string | null): LocaleCode => {
  const normalized = (tag ?? "").trim().toLowerCase();
  if (!normalized) return "en-US";
  if (normalized.startsWith("ja")) return "ja-JP";
  if (normalized.startsWith("zh")) {
    if (normalized.includes("-hant") || /^zh-(tw|hk|mo)\b/.test(normalized)) return "zh-TW";
    return "zh-CN";
  }
  return "en-US";
};

/**
 * 读取系统语言并归一化
 *
 * 桌面端与 Android WebView 都由 navigator.language 反映系统语言，无需平台分支
 * @returns 系统语言对应的界面语言
 */
export const detectSystemLocale = (): LocaleCode =>
  resolveLocale(typeof navigator === "undefined" ? "" : navigator.language);
