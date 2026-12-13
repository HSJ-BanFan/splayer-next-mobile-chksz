import { describe, expect, it } from "vitest";
import { resolveLocale } from "@/i18n/detect";

describe("resolveLocale", () => {
  it.each([
    ["zh-CN", "zh-CN"],
    ["zh-Hans", "zh-CN"],
    ["zh-SG", "zh-CN"],
    ["zh", "zh-CN"],
    ["zh-TW", "zh-TW"],
    ["zh-HK", "zh-TW"],
    ["zh-MO", "zh-TW"],
    ["zh-Hant", "zh-TW"],
    ["zh-Hant-HK", "zh-TW"],
    ["ja", "ja-JP"],
    ["ja-JP", "ja-JP"],
    ["ja-JP-mac", "ja-JP"],
    ["en-US", "en-US"],
    ["en-GB", "en-US"],
    ["ko-KR", "en-US"],
    ["", "en-US"],
  ] as const)("%s 映射为 %s", (tag, expected) => {
    expect(resolveLocale(tag)).toBe(expected);
  });

  it("大小写与空白不敏感", () => {
    expect(resolveLocale(" ZH-tw ")).toBe("zh-TW");
    expect(resolveLocale("JA_jp")).toBe("ja-JP");
  });
});
