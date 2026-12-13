import { describe, expect, it } from "vitest";
import type { LocaleCode } from "@shared/types/settings";
import i18n from "@/i18n";
import enUS from "@/i18n/locales/en-US.json";
import jaJP from "@/i18n/locales/ja-JP.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import zhTW from "@/i18n/locales/zh-TW.json";

/** 各语言消息表，以 zh-CN 为基准 */
const locales: Record<LocaleCode, unknown> = {
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  "en-US": enUS,
  "ja-JP": jaJP,
};

/** 与基准逐条对齐的语言 */
const alignedLocales: LocaleCode[] = ["zh-TW", "ja-JP"];

/** 占位符提取正则 */
const PLACEHOLDER = /\{[a-zA-Z0-9_]+\}/g;

/**
 * 按基准结构展开所有叶子路径
 * @param node - 待展开的消息节点
 * @param prefix - 当前路径前缀
 * @param leaves - 收集结果的映射，键为路径、值为叶子文本
 */
const flatten = (node: unknown, prefix: string, leaves: Map<string, string>): void => {
  if (Array.isArray(node)) {
    node.forEach((item, index) => flatten(item, `${prefix}[${index}]`, leaves));
    return;
  }
  if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      flatten(value, prefix ? `${prefix}.${key}` : key, leaves);
    }
    return;
  }
  leaves.set(prefix, String(node));
};

/**
 * 读取点路径对应的文案
 * @param node - 消息树
 * @param key - vue-i18n 键名，可含数组下标
 * @returns 该键对应的文案
 */
const readPath = (node: unknown, key: string): string => {
  const segments = key.replace(/\[(\d+)\]/g, ".$1").split(".");
  let current: unknown = node;
  for (const segment of segments) {
    if (current === null || typeof current !== "object") return "";
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === "string" ? current : "";
};

/**
 * 提取占位符集合并排序
 * @param text - 待检查的文案
 * @returns 去重排序后的占位符列表
 */
const placeholders = (text: string): string[] => (text.match(PLACEHOLDER) ?? []).sort();

const leavesOf = (locale: LocaleCode): Map<string, string> => {
  const leaves = new Map<string, string>();
  flatten(locales[locale], "", leaves);
  return leaves;
};

const baseLeaves = leavesOf("zh-CN");

describe("i18n 语言注册", () => {
  it("四种语言的 messages 均已注册", () => {
    expect(Object.keys(i18n.global.messages.value).sort()).toEqual(
      ["en-US", "ja-JP", "zh-CN", "zh-TW"].sort(),
    );
  });

  it.each(["zh-CN", "zh-TW", "en-US", "ja-JP"] as LocaleCode[])(
    "%s 的键集合与 zh-CN 一致",
    (locale) => {
      expect([...leavesOf(locale).keys()].sort()).toEqual([...baseLeaves.keys()].sort());
    },
  );

  it.each(alignedLocales)("%s 的键顺序与 zh-CN 一致", (locale) => {
    expect([...leavesOf(locale).keys()]).toEqual([...baseLeaves.keys()]);
  });

  it.each(alignedLocales)("%s 的占位符与 zh-CN 一致", (locale) => {
    const leaves = leavesOf(locale);
    const mismatched = [...baseLeaves.entries()]
      .filter(([path, text]) => {
        return placeholders(text).join(",") !== placeholders(leaves.get(path) ?? "").join(",");
      })
      .map(([path]) => path);
    expect(mismatched).toEqual([]);
  });

  it.each(alignedLocales)("%s 不引入复数分隔符", (locale) => {
    const piped = [...leavesOf(locale).entries()]
      .filter(([, text]) => text.includes("|"))
      .map(([path]) => path);
    expect(piped).toEqual([]);
  });

  it.each(["zh-CN", "zh-TW", "en-US", "ja-JP"] as LocaleCode[])("%s 能翻译到嵌套键", (locale) => {
    i18n.global.locale.value = locale;
    const sample = ["settings.title", "nav.home", "common.cancel", "player.prev"];
    for (const key of sample) {
      const expected = readPath(locales[locale], key);
      expect(expected).not.toBe("");
      expect(i18n.global.t(key)).toBe(expected);
    }
  });
});
