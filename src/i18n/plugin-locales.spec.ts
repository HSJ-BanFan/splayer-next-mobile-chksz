import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginLocaleDeclarations } from "@shared/types/plugin";
import type { LocaleCode } from "@shared/types/settings";
import i18n from "@/i18n";
import { setI18nLocale } from "@/i18n/apply";
import { detectSystemLocale } from "@/i18n/detect";
import { BUILTIN_MESSAGES } from "@/i18n/messages";
import {
  MAX_MESSAGE_BYTES,
  MAX_MESSAGE_KEYS,
  MAX_PLUGIN_LOCALES,
  isLocaleAvailable,
  pluginLocaleOptions,
  registerPluginLocales,
  unregisterPluginLocales,
} from "@/i18n/plugin-locales";
import { useSettingsStore } from "@/stores/settings";

/** 测试里用到的插件 id，测试结束统一撤销，避免模块级状态串味 */
const PLUGIN_IDS = ["plugin.a", "plugin.b"];

/** 主进程同步调用的桩函数 */
const setLocaleMock = vi.fn();

/**
 * 构造 settings store 初始化依赖的最小 api 桩
 *
 * settings store 在创建时就订阅了一堆窗口事件，缺任意一个都会在测试里抛错
 */
const stubApi = (): void => {
  const unsubscribe = (): (() => void) => () => {};
  vi.stubGlobal("api", {
    system: { setLocale: setLocaleMock },
    config: { getAll: async () => ({}), set: async () => {} },
    player: { setFadeDuration: async () => {} },
    desktopLyric: { onConfigChange: unsubscribe },
    dynamicIsland: { onConfigChange: unsubscribe },
    window: {
      onDesktopLyricVisibilityChange: unsubscribe,
      onDynamicIslandVisibilityChange: unsubscribe,
      onTaskbarLyricVisibilityChange: unsubscribe,
      isDesktopLyricOpen: async () => false,
      isDynamicIslandOpen: async () => false,
      isTaskbarLyricOpen: async () => false,
    },
  });
};

/**
 * 以宽松类型调用注册，便于构造非法声明
 * @param pluginId - 插件 id
 * @param locales - 未经校验的语言声明
 * @returns 本次被接纳的语言代码
 */
const register = (pluginId: string, locales: unknown): string[] =>
  registerPluginLocales(pluginId, locales as PluginLocaleDeclarations);

/**
 * 取某个语言下的一条词条
 * @param locale - 语言代码
 * @param key - 词条键路径
 * @returns 翻译结果
 */
const translate = (locale: string, key: string): string =>
  // vue-i18n 按内置词典把 locale 参数收窄成内置代码，插件语言只能断言过去
  i18n.global.t(key, {}, { locale: locale as LocaleCode }) as string;

beforeEach(() => {
  setActivePinia(createPinia());
  stubApi();
  localStorage.clear();
  for (const pluginId of PLUGIN_IDS) unregisterPluginLocales(pluginId);
  setI18nLocale("zh-CN");
});

describe("插件界面语言注册", () => {
  it("注册全新语言后并入 vue-i18n 并出现在选择器里", () => {
    const accepted = register("plugin.a", {
      "zh-Hant-HK": { label: "香港繁體", messages: { greeting: "早晨" } },
    });

    expect(accepted).toEqual(["zh-Hant-HK"]);
    expect(pluginLocaleOptions.value).toEqual([
      { value: "zh-Hant-HK", label: "香港繁體", pluginId: "plugin.a" },
    ]);
    expect(isLocaleAvailable("zh-Hant-HK")).toBe(true);
    expect(translate("zh-Hant-HK", "greeting")).toBe("早晨");
  });

  it("为内置语言补词典时深拷贝合并，内置词典对象不被改写", () => {
    const snapshot = JSON.stringify(BUILTIN_MESSAGES["en-US"]);

    register("plugin.a", { "en-US": { label: "English", messages: { player: { prev: "Back" } } } });

    expect(JSON.stringify(BUILTIN_MESSAGES["en-US"])).toBe(snapshot);
    expect(translate("en-US", "player.prev")).toBe("Back");
    expect(translate("en-US", "player.next")).toBe("Next");
    expect(pluginLocaleOptions.value).toEqual([]);
  });

  it("四个内置语言始终可选，插件撤销后也不影响", () => {
    expect(isLocaleAvailable("zh-CN")).toBe(true);
    expect(isLocaleAvailable("zh-TW")).toBe(true);
    expect(isLocaleAvailable("en-US")).toBe(true);
    expect(isLocaleAvailable("ja-JP")).toBe(true);
    expect(isLocaleAvailable("fr-FR")).toBe(false);
  });

  it("同一语言代码先到先得，后注册的插件被忽略", () => {
    register("plugin.a", { "fr-FR": { label: "Français", messages: { greeting: "Bonjour" } } });
    const accepted = register("plugin.b", {
      "fr-FR": { label: "Français (B)", messages: { greeting: "Salut" } },
    });

    expect(accepted).toEqual([]);
    expect(pluginLocaleOptions.value).toHaveLength(1);
    expect(pluginLocaleOptions.value[0].label).toBe("Français");
    expect(translate("fr-FR", "greeting")).toBe("Bonjour");
  });

  it("同一插件重复注册同一语言时以最新声明为准", () => {
    register("plugin.a", { "fr-FR": { label: "Français", messages: { greeting: "Bonjour" } } });
    register("plugin.a", {
      "fr-FR": { label: "Français v2", messages: { greeting: "Coucou" } },
    });

    expect(pluginLocaleOptions.value).toHaveLength(1);
    expect(pluginLocaleOptions.value[0].label).toBe("Français v2");
    expect(translate("fr-FR", "greeting")).toBe("Coucou");
  });

  it("登记数量超过上限时只接纳前几种", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const declarations = Object.fromEntries(
      Array.from({ length: MAX_PLUGIN_LOCALES + 2 }, (_, index) => [
        `tl-${String(index).padStart(2, "0")}`,
        { label: `Test ${index}`, messages: {} },
      ]),
    );

    const accepted = register("plugin.a", declarations);

    expect(accepted).toHaveLength(MAX_PLUGIN_LOCALES);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["语言代码格式不合法", "zh_CN!", { label: "坏代码", messages: {} }],
    ["声明必须是对象", "fr-FR", "啊"],
    ["展示名必须", "fr-FR", { messages: {} }],
    ["展示名必须", "fr-FR", { label: "a".repeat(65), messages: {} }],
    ["词条必须是纯对象", "fr-FR", { label: "Français", messages: "text" }],
    ["词条叶子必须是字符串", "fr-FR", { label: "Français", messages: { greeting: { deep: 1 } } }],
    [
      "词条不得包含保留键 __proto__",
      "fr-FR",
      { label: "Français", messages: JSON.parse('{"__proto__":"x"}') },
    ],
    [
      "词条不得包含保留键 constructor",
      "fr-FR",
      { label: "Français", messages: { constructor: "x" } },
    ],
    [
      "词条嵌套超过上限",
      "fr-FR",
      { label: "Français", messages: { a: { b: { c: { d: { e: { f: "x" } } } } } } },
    ],
    [
      "词条键数超过上限",
      "fr-FR",
      {
        label: "Français",
        messages: {
          bulk: Object.fromEntries(
            Array.from({ length: MAX_MESSAGE_KEYS + 1 }, (_, index) => [`k${index}`, "v"]),
          ),
        },
      },
    ],
    [
      "词条体积",
      "fr-FR",
      { label: "Français", messages: { long: "字".repeat(MAX_MESSAGE_BYTES) } },
    ],
  ])("校验不通过时整条忽略：%s", (reason, code, declaration) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const accepted = register("plugin.a", { [code]: declaration });

    expect(accepted).toEqual([]);
    expect(pluginLocaleOptions.value).toEqual([]);
    expect(i18n.global.availableLocales).not.toContain(code);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(reason);
  });

  it("同一次注册里合法的语言不受非法语言牵连", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const accepted = register("plugin.a", {
      "fr-FR": { label: "Français", messages: { greeting: "Bonjour" } },
      "not a code": { label: "坏代码", messages: {} },
    });

    expect(accepted).toEqual(["fr-FR"]);
    expect(pluginLocaleOptions.value).toEqual([
      { value: "fr-FR", label: "Français", pluginId: "plugin.a" },
    ]);
  });
});

describe("插件界面语言的撤销与回落", () => {
  it("插件停用后其语言从选择器与 vue-i18n 里消失", () => {
    register("plugin.a", {
      "zh-Hant-HK": { label: "香港繁體", messages: { greeting: "早晨" } },
      "en-US": { label: "English", messages: { player: { prev: "Back" } } },
    });

    unregisterPluginLocales("plugin.a");

    expect(pluginLocaleOptions.value).toEqual([]);
    expect(isLocaleAvailable("zh-Hant-HK")).toBe(false);
    expect(i18n.global.availableLocales).not.toContain("zh-Hant-HK");
    expect(translate("en-US", "player.prev")).toBe("Previous");
  });

  it("撤销后可以重新注册，且不残留旧选项", () => {
    register("plugin.a", { "fr-FR": { label: "Français", messages: { greeting: "Bonjour" } } });
    unregisterPluginLocales("plugin.a");
    register("plugin.b", { "fr-FR": { label: "Français B", messages: { greeting: "Salut" } } });

    expect(pluginLocaleOptions.value).toEqual([
      { value: "fr-FR", label: "Français B", pluginId: "plugin.b" },
    ]);
    expect(translate("fr-FR", "greeting")).toBe("Salut");
  });

  it("正在使用的插件语言被撤销时回落到系统语言", () => {
    register("plugin.a", { "zh-Hant-HK": { label: "香港繁體", messages: { greeting: "早晨" } } });
    const settings = useSettingsStore();
    settings.pickLocale("zh-Hant-HK");

    unregisterPluginLocales("plugin.a");

    expect(settings.locale).toBe(detectSystemLocale());
    expect(settings.localePicked).toBe(true);
  });

  it("当前语言仍然可用时撤销其他插件不改动用户选择", () => {
    register("plugin.a", { "fr-FR": { label: "Français", messages: { greeting: "Bonjour" } } });
    const settings = useSettingsStore();
    settings.pickLocale("ja-JP");

    unregisterPluginLocales("plugin.a");

    expect(settings.locale).toBe("ja-JP");
    expect(setLocaleMock).not.toHaveBeenCalledWith(detectSystemLocale());
  });
});

describe("插件界面语言的启动时机", () => {
  it("插件语言晚于启动时落地后自动切换过去", () => {
    const settings = useSettingsStore();
    settings.pickLocale("zh-Hant-HK");

    register("plugin.a", { "zh-Hant-HK": { label: "香港繁體", messages: { greeting: "早晨" } } });

    expect(i18n.global.locale.value as string).toBe("zh-Hant-HK");
    expect(setLocaleMock).toHaveBeenCalledWith("zh-Hant-HK");
  });

  it("语言尚未注册时不切换界面", () => {
    const settings = useSettingsStore();
    settings.pickLocale("zh-Hant-HK");

    register("plugin.a", { "fr-FR": { label: "Français", messages: { greeting: "Bonjour" } } });

    expect(i18n.global.locale.value as string).toBe("zh-CN");
    expect(setLocaleMock).not.toHaveBeenCalled();
  });
});
