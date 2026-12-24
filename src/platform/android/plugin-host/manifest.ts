/**
 * 插件脚本加载器（Android 渲染层实现）
 *
 * 与 electron/main/plugins/loader.ts 保持同一套语义：解析脚本头部 JSDoc 元数据、支持 `gz_` + base64 + zlib
 * 压缩脚本、生成跨版本稳定的 pluginId 与权限集合
 *
 * 差异仅在底层能力：Node 的 zlib/crypto 换成 Web 的 DecompressionStream 与 crypto.subtle，因此接口全部异步
 */

import { PLUGIN_GRANTS, type PluginGrant, type PluginManifest } from "@shared/types/plugin";
import {
  HOST_API_LEVEL,
  INSTALL_URL_MAX_SIZE,
  PluginErrorCodes,
} from "@shared/defaults/plugin-api";
import { pluginError } from "./errors";

const GZ_PREFIX = "gz_";

/** 脚本头部字段长度上限 */
const FIELD_LIMITS: Record<string, number> = {
  name: 64,
  description: 512,
  author: 64,
  homepage: 1024,
  version: 36,
  changelog: 1000,
};

/** JSDoc 风格的 `@key value` 或 `* @key value`，兼容各类空白与星号 */
const HEADER_RE = /^\s*\*?\s*@(\w+)\s+(.+)$/;

/** 源码开头的第一个块注释（`/*` 或 `/**` 或 `/*!`，非贪婪） */
const BLOCK_COMMENT_RE = /^\s*\/\*[\s\S]*?\*\//;

/**
 * 计算字符串的 sha1 摘要
 * @param data - 待摘要文本
 * @returns 十六进制小写摘要
 */
export const sha1Hex = async (data: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

/**
 * 解码 base64 为字节数组
 * @param payload - base64 文本
 * @returns 解码后的字节
 */
const decodeBase64 = (payload: string): Uint8Array => {
  const binary = atob(payload.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

/**
 * 读取解压后的脚本文本，累计字节超过上限立即取消
 * @param stream - 解压字节流
 * @returns UTF-8 脚本源码
 */
const readBoundedText = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > INSTALL_URL_MAX_SIZE) {
        throw pluginError(PluginErrorCodes.UNKNOWN, "plugin script is too large");
      }
      chunks.push(value);
    }
  } finally {
    if (total > INSTALL_URL_MAX_SIZE) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
};

/**
 * 解压 `gz_` 前缀脚本，非 `gz_` 原样返回
 * @param raw - 原始脚本文本
 * @returns 解压后的脚本源码
 */
export const decompressIfNeeded = async (raw: string): Promise<string> => {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(GZ_PREFIX)) return raw;
  const bytes = decodeBase64(trimmed.slice(GZ_PREFIX.length));
  if (bytes.byteLength > INSTALL_URL_MAX_SIZE) {
    throw pluginError(PluginErrorCodes.UNKNOWN, "plugin script is too large");
  }
  const decompressor = new DecompressionStream("deflate");
  const writer = decompressor.writable.getWriter();
  let writeError: unknown;
  const writing = (async (): Promise<void> => {
    try {
      await writer.write(bytes as unknown as BufferSource);
      await writer.close();
    } catch (error) {
      writeError = error;
    }
  })();
  let text: string;
  try {
    text = await readBoundedText(decompressor.readable);
  } catch (error) {
    await writing;
    throw error;
  }
  await writing;
  if (writeError) throw writeError;
  return text;
};

/** 脚本头部声明的原始元数据 */
interface HeaderFields {
  id?: string;
  grant?: string;
  name?: string;
  description?: string;
  version?: string;
  author?: string;
  homepage?: string;
  apiLevel?: number;
  updateUrl?: string;
  changelog?: string;
}

/**
 * 解析脚本头部的插件元数据
 * @param source - 解压后的脚本源码
 * @returns 声明的插件元数据
 */
const parseHeader = (source: string): HeaderFields => {
  const out: HeaderFields = {};
  const matched = BLOCK_COMMENT_RE.exec(source);
  const block = matched ? matched[0].slice(2, -2) : source.slice(0, 3000);

  /**
   * 按元数据字段名解析声明值
   * @param key - 元数据字段名
   * @param raw - 未清理的声明值
   */
  const applyField = (key: string, raw: string): void => {
    const limit = FIELD_LIMITS[key];
    const value = limit && raw.length > limit ? raw.slice(0, limit) + "..." : raw;
    switch (key) {
      case "id":
        out.id = value;
        break;
      case "grant":
        out.grant = raw;
        break;
      case "name":
      case "description":
      case "version":
      case "author":
      case "homepage":
        out[key] = value;
        break;
      case "updateUrl":
      case "updateURL":
        out.updateUrl = raw;
        break;
      case "changelog":
        // 单行头里用字面 \n 表示换行，卡片按 pre-wrap 渲染
        out.changelog = value.replace(/\\n/g, "\n");
        break;
      case "apiLevel": {
        const level = parseInt(value, 10);
        if (!Number.isNaN(level)) out.apiLevel = level;
        break;
      }
    }
  };

  for (const rawLine of block.split(/\r?\n/)) {
    const matchedLine = HEADER_RE.exec(rawLine);
    if (!matchedLine) continue;
    applyField(matchedLine[1], matchedLine[2].trim());
  }

  // 兜底提取：若未匹配到关键字段，尝试在头部区域按正则全局提取
  const fallbackKeys = ["name", "version", "author", "description", "homepage", "id"] as const;
  for (const key of fallbackKeys) {
    if (!out[key]) {
      const fallback = new RegExp(`@${key}\\s+(.+)`).exec(block);
      if (fallback?.[1]) applyField(key, fallback[1].trim());
    }
  }

  return out;
};

/**
 * 规范化 name 为 id 片段的 slug，纯非 ASCII 名会得到空串，交给 deriveId 兜底
 * @param name - 插件展示名
 * @returns 仅含 `[a-z0-9_-]` 的片段
 */
const slugify = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");

/**
 * 规范化作者声明的 @id：小写、仅留 `[a-z0-9._-]`、去首尾分隔符并截断
 * @param raw - 作者声明的 id
 * @returns 规范化后的 id
 */
const normalizeId = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 64);

/**
 * 计算插件身份 id
 *
 * 作者声明 `@id`（规范化后非空）时直接使用，改名/改源码都不变；否则按名称 slug 兜底，
 * 纯非 ASCII 名退化为名称哈希，避免所有中文插件塌成同一个 id
 * @param declared - 头部 `@id`，可空
 * @param name - 展示名
 * @returns 稳定的插件 id
 */
const deriveId = async (declared: string | undefined, name: string): Promise<string> => {
  const normalized = declared ? normalizeId(declared) : "";
  if (normalized) return normalized;
  const slug = slugify(name);
  return slug || (await sha1Hex(name)).slice(0, 8);
};

/**
 * 计算插件权限，保留所有脚本的默认联网能力以兼容已有音源及 LX 脚本
 * @param declared - 头部 @grant 原文
 * @returns 插件申请的权限
 */
const deriveGrants = (declared: string | undefined): PluginGrant[] => {
  const grants: PluginGrant[] = ["network"];
  const valid = (PLUGIN_GRANTS as readonly string[]).includes.bind(PLUGIN_GRANTS);
  const parsed = (declared ?? "")
    .split(/[,\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter((item): item is PluginGrant => valid(item));
  return [...new Set([...grants, ...parsed])];
};

/** 加载结果 */
export interface LoadedScript {
  /** 纯文本源码 */
  source: string;
  /** 完整 manifest（含 id / hash / installedAt） */
  manifest: PluginManifest;
  /** 是否经过 gz_ 解压 */
  decompressed: boolean;
}

/**
 * 加载脚本文本并生成安装清单
 * @param raw - 脚本文本，可能带 `gz_` 前缀
 * @param fileName - 安装后保留的脚本文件名，缺省为 `<id>.js`
 * @returns 解压后的脚本及插件清单
 */
export const loadScript = async (raw: string, fileName?: string): Promise<LoadedScript> => {
  const wasCompressed = raw.trim().startsWith(GZ_PREFIX);
  const source = await decompressIfNeeded(raw);
  const header = parseHeader(source);
  const hash = await sha1Hex(source);

  // 稳定兜底——同一脚本 hash 一致，id 就一致
  const name = header.name || `user_api_${hash.slice(0, 6)}`;
  const version = header.version || "0.0.0";

  const apiLevel = header.apiLevel ?? 1;
  if (apiLevel > HOST_API_LEVEL) {
    throw pluginError(
      PluginErrorCodes.API_LEVEL_MISMATCH,
      `plugin requires apiLevel ${apiLevel} but host supports ${HOST_API_LEVEL}`,
    );
  }

  // 身份优先用作者声明的 @id（跨版本/改名都稳定）；无 @id 时按名称兜底，故源码更新 id 不变、可原地替换
  const id = await deriveId(header.id, name);
  const grant = deriveGrants(header.grant);

  const manifest: PluginManifest = {
    id,
    name,
    version,
    description: header.description,
    author: header.author,
    homepage: header.homepage,
    grant,
    apiLevel,
    hash,
    updateUrl: header.updateUrl,
    changelog: header.changelog,
    installedAt: Date.now(),
    fileName: fileName ?? `${id}.js`,
  };

  return { source, manifest, decompressed: wasCompressed };
};

/**
 * 判断远端版本是否比当前版本更新
 * @param remote - 远端版本号
 * @param current - 当前版本号
 * @returns 远端更新时为 true
 */
export const isNewerVersion = (remote: string, current: string): boolean => {
  const parse = (value: string): number[] =>
    value
      .trim()
      .replace(/^v/i, "")
      .split(/[.+-]/)
      .map((part) => {
        const parsed = parseInt(part, 10);
        return Number.isNaN(parsed) ? 0 : parsed;
      });
  const left = parse(remote);
  const right = parse(current);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b;
  }
  return false;
};
