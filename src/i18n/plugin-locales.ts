import { computed, shallowRef } from "vue";
import type { PluginLocaleDeclarations } from "@shared/types/plugin";
import { isLocaleCode } from "@shared/types/settings";
import i18n from "@/i18n";
import { applyLocale } from "@/i18n/apply";
import { detectSystemLocale } from "@/i18n/detect";
import { BUILTIN_MESSAGES } from "@/i18n/messages";
import { useSettingsStore } from "@/stores/settings";

/** 语言代码格式，接受 `zh`、`zh-Hant-HK` 这类 BCP 47 子集 */
export const LOCALE_CODE_PATTERN = /^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{2,8})*$/;

/** 单个插件可注册的语言数量上限 */
export const MAX_PLUGIN_LOCALES = 8;

/** 单个语言的词条嵌套层数上限 */
export const MAX_MESSAGE_DEPTH = 4;

/** 单个语言的词条键数上限 */
export const MAX_MESSAGE_KEYS = 5000;

/** 单个语言的词条序列化字节上限，按 UTF-8 计 */
export const MAX_MESSAGE_BYTES = 64 * 1024;

/** 语言展示名长度上限 */
export const MAX_LOCALE_LABEL_LENGTH = 64;

/** 会污染原型的词条键，出现即拒绝整个语言 */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// vue-i18n 把词条类型固定成内置词典的形状，插件词条只能运行时注入，
// 这里统一放宽一次，避免每个调用点各自断言
const writeMessages = i18n.global.setLocaleMessage as unknown as (
  locale: string,
  messages: Record<string, unknown>,
) => void;

interface LocaleClaim {
  /** 语言代码 */
  value: string;
  /** 选择器展示名，内置语言沿用内置文案 */
  label: string;
  /** 声明该语言的插件 id */
  pluginId: string;
  /** 是否为内置语言，是则只补词条不新增选项 */
  builtin: boolean;
}

/** 选择器里的插件语言选项 */
export interface PluginLocaleEntry {
  /** 语言代码 */
  value: string;
  /** 选择器展示名 */
  label: string;
  /** 声明该语言的插件 id */
  pluginId: string;
}

/** 语言代码到归属，注册顺序即展示顺序，同代码先到先得 */
const claims = new Map<string, LocaleClaim>();

/** 插件 id 到已接纳的语言代码 */
const claimedByPlugin = new Map<string, string[]>();

/** 已提示过归属冲突的 `插件:语言`，避免每次插件刷新都重复告警 */
const warnedConflicts = new Set<string>();

/** 选择器选项快照，归属变化时整体替换 */
const optionsRef = shallowRef<PluginLocaleEntry[]>([]);

/** 插件注册的语言选项，展示在四种内置语言之后 */
export const pluginLocaleOptions = computed<PluginLocaleEntry[]>(() => optionsRef.value);

/**
 * 判断是否为纯对象
 * @param value - 任意值
 * @returns 普通对象或 null 原型对象时为 true
 */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
};

/**
 * 深拷贝词条值，保证写入 vue-i18n 的对象与内置词典不共享引用
 * @param value - 词条值
 * @returns 副本
 */
const cloneMessageValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map((item) => cloneMessageValue(item));
  if (isPlainObject(value)) return mergeMessages({}, value);
  return value;
};

/**
 * 深度合并词条，返回全新对象，内置词典对象本身始终不被改写
 * @param base - 基准词条，内置词典或空表
 * @param patch - 插件词条，同路径优先
 * @returns 合并后的新词条树
 */
const mergeMessages = (
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> => {
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) merged[key] = cloneMessageValue(value);
  for (const [key, value] of Object.entries(patch)) {
    const previous = merged[key];
    merged[key] =
      isPlainObject(previous) && isPlainObject(value)
        ? mergeMessages(previous, value)
        : cloneMessageValue(value);
  }
  return merged;
};

/** 词条扫描的累计状态 */
interface MessageScan {
  /** 已累计的叶子键数 */
  keys: number;
  /** 首个不合格原因，用于告警文案 */
  failure: string;
}

/**
 * 校验并复制词条表，任何一处不合格都整条拒绝
 * @param node - 待校验节点
 * @param scan - 累计键数与不合格原因
 * @param depth - 当前嵌套层数
 * @returns 只含字符串叶子的副本，不合格时为 null
 */
const copyMessages = (
  node: unknown,
  scan: MessageScan,
  depth = 0,
): Record<string, unknown> | null => {
  if (!isPlainObject(node)) {
    scan.failure ||= "词条必须是纯对象";
    return null;
  }
  const copied: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (FORBIDDEN_KEYS.has(key)) {
      scan.failure ||= `词条不得包含保留键 ${key}`;
      return null;
    }
    if (typeof value === "string") {
      scan.keys += 1;
      if (scan.keys > MAX_MESSAGE_KEYS) {
        scan.failure ||= `词条键数超过上限 ${MAX_MESSAGE_KEYS}`;
        return null;
      }
      copied[key] = value;
      continue;
    }
    if (!isPlainObject(value)) {
      scan.failure ||= "词条叶子必须是字符串";
      return null;
    }
    if (depth >= MAX_MESSAGE_DEPTH) {
      scan.failure ||= `词条嵌套超过上限 ${MAX_MESSAGE_DEPTH} 层`;
      return null;
    }
    const nested = copyMessages(value, scan, depth + 1);
    if (!nested) return null;
    copied[key] = nested;
  }
  return copied;
};

/**
 * 校验一条语言声明
 * @param pluginId - 插件 id，用于告警文案
 * @param code - 语言代码
 * @param raw - 声明原文
 * @returns 归一化后的展示名与词条，不合格时为 null
 */
const parseDeclaration = (
  pluginId: string,
  code: string,
  raw: unknown,
): { label: string; messages: Record<string, unknown> } | null => {
  const reject = (reason: string): null => {
    console.warn(`[i18n] 已忽略插件 ${pluginId} 的语言 ${code}：${reason}`);
    return null;
  };
  if (!LOCALE_CODE_PATTERN.test(code)) return reject("语言代码格式不合法");
  if (!isPlainObject(raw)) return reject("声明必须是对象");
  const label = raw.label;
  if (typeof label !== "string" || !label.trim() || label.length > MAX_LOCALE_LABEL_LENGTH) {
    return reject(`展示名必须是不超过 ${MAX_LOCALE_LABEL_LENGTH} 字的非空字符串`);
  }
  const scan: MessageScan = { keys: 0, failure: "" };
  const copied = copyMessages(raw.messages, scan);
  if (!copied) return reject(scan.failure);
  const bytes = new TextEncoder().encode(JSON.stringify(copied)).byteLength;
  if (bytes > MAX_MESSAGE_BYTES)
    return reject(`词条体积 ${bytes} 字节超过上限 ${MAX_MESSAGE_BYTES}`);
  return { label: label.trim(), messages: copied };
};

/**
 * 把插件词条合并进某个语言的词条树
 *
 * 内置语言以原始词典为基准，插件新增语言以空表为基准
 * @param code - 语言代码
 * @param patch - 插件词条
 */
const writeLocaleMessages = (code: string, patch: Record<string, unknown>): void => {
  const base = isLocaleCode(code) ? BUILTIN_MESSAGES[code] : {};
  writeMessages(code, mergeMessages(base, patch));
};

/**
 * 彻底移除某个插件新增语言的词条
 *
 * setLocaleMessage 只能覆盖不能删除，直接删键才能让 availableLocales 一同收缩
 * @param code - 语言代码
 */
const dropLocale = (code: string): void => {
  const messages = i18n.global.messages.value as Record<string, unknown>;
  delete messages[code];
};

/**
 * 判断某个语言当前是否可选
 * @param code - 语言代码
 * @returns 内置语言或已被插件注册时为 true
 */
export const isLocaleAvailable = (code: string): boolean => isLocaleCode(code) || claims.has(code);

/** 重建选择器选项快照 */
const refreshOptions = (): void => {
  optionsRef.value = [...claims.values()]
    .filter((claim) => !claim.builtin)
    .map(({ value, label, pluginId }) => ({ value, label, pluginId }));
};

/**
 * 当前语言被插件收回时回落到系统语言
 *
 * 回落目标由系统语言归一化得到，只会是内置语言，词典一定存在；
 * 相比固定回落到简体中文，这样保留了用户本来就习惯的语言
 */
const restoreActiveLocale = (): void => {
  const settings = useSettingsStore();
  if (isLocaleAvailable(settings.locale)) return;
  settings.pickLocale(detectSystemLocale());
};

/**
 * 补上启动时还不可用的语言
 *
 * 插件语言在插件加载完成前拿不到词条，`src/main.ts` 的 watcher 会跳过它，
 * 等语言注册到位后在这里补上
 */
const applyPendingLocale = (): void => {
  const settings = useSettingsStore();
  if (!isLocaleAvailable(settings.locale)) return;
  if (i18n.global.locale.value === settings.locale) return;
  applyLocale(settings.locale);
};

/**
 * 注册插件声明的界面语言
 *
 * 同一个语言代码先到先得，后注册的插件被忽略且只告警一次，未通过校验的语言整条跳过
 * @param pluginId - 插件 id
 * @param declarations - 语言代码到声明的映射
 * @returns 本次被接纳的语言代码
 */
export const registerPluginLocales = (
  pluginId: string,
  declarations: PluginLocaleDeclarations | undefined,
): string[] => {
  if (!isPlainObject(declarations)) return [];
  const entries = Object.entries(declarations);
  if (entries.length > MAX_PLUGIN_LOCALES) {
    console.warn(
      `[i18n] 插件 ${pluginId} 声明了 ${entries.length} 种语言，只接纳前 ${MAX_PLUGIN_LOCALES} 种`,
    );
  }
  const accepted: string[] = [];
  for (const [code, raw] of entries.slice(0, MAX_PLUGIN_LOCALES)) {
    const claim = claims.get(code);
    if (claim && claim.pluginId !== pluginId) {
      const conflictKey = `${pluginId}:${code}`;
      if (!warnedConflicts.has(conflictKey)) {
        warnedConflicts.add(conflictKey);
        console.warn(
          `[i18n] 语言 ${code} 已由插件 ${claim.pluginId} 声明，忽略插件 ${pluginId} 的重复声明`,
        );
      }
      continue;
    }
    const declaration = parseDeclaration(pluginId, code, raw);
    if (!declaration) continue;
    writeLocaleMessages(code, declaration.messages);
    claims.set(code, {
      value: code,
      label: declaration.label,
      pluginId,
      builtin: isLocaleCode(code),
    });
    const owned = claimedByPlugin.get(pluginId) ?? [];
    if (!owned.includes(code)) owned.push(code);
    claimedByPlugin.set(pluginId, owned);
    accepted.push(code);
  }
  if (accepted.length > 0) {
    refreshOptions();
    applyPendingLocale();
  }
  return accepted;
};

/**
 * 撤销某个插件声明的全部界面语言
 *
 * 内置语言恢复原始词典，插件新增的语言从 vue-i18n 中删除；
 * 若当前正在使用被撤销的语言，回落到系统语言
 * @param pluginId - 插件 id
 */
export const unregisterPluginLocales = (pluginId: string): void => {
  for (const conflictKey of warnedConflicts) {
    if (conflictKey.startsWith(`${pluginId}:`)) warnedConflicts.delete(conflictKey);
  }
  const owned = claimedByPlugin.get(pluginId);
  claimedByPlugin.delete(pluginId);
  if (!owned || owned.length === 0) return;
  for (const code of owned) {
    const claim = claims.get(code);
    if (!claim || claim.pluginId !== pluginId) continue;
    claims.delete(code);
    if (isLocaleCode(code)) {
      writeMessages(code, BUILTIN_MESSAGES[code]);
    } else {
      dropLocale(code);
    }
  }
  refreshOptions();
  restoreActiveLocale();
};
