#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO = "HSJ-BanFan/splayer-chksz-plugin";
const DEFAULT_REF = "main";
const EXPECTED_PLUGIN_ID = "chksz.splayer-source";

const SCRIPT_REL_PATH = "src/platform/android/builtin-plugins/chksz.splayer-source.js";
const README_REL_PATH = "src/platform/android/builtin-plugins/README.md";
const LICENSE_REL_PATH = "licenses/chksz.splayer-source.LICENSE";
const NOTICES_REL_PATH = "THIRD_PARTY_NOTICES.md";
const PLUGINS_DOC_REL_PATH = "docs/android/plugins.md";

/**
 * 计算文本的 SHA-1 十六进制小写摘要（与浏览器 crypto.subtle / manifest.ts 一致）
 * @param {string} text - 待摘要文本
 * @returns {string} 40 位十六进制小写摘要
 */
export const sha1Hex = (text) => createHash("sha1").update(text, "utf-8").digest("hex");

/**
 * 解析 ChKSz 插件脚本头部的 @id 与 @version
 * @param {string} source - 脚本源码
 * @returns {{ id: string; version: string }} 插件 id 与语义化版本号
 */
export const parseChkszHeader = (source) => {
  const blockMatch = /^\s*\/\*[\s\S]*?\*\//.exec(source);
  if (!blockMatch) {
    throw new Error("未在脚本头部找到插件元数据注释块");
  }
  const block = blockMatch[0];
  const id = /^\s*\*?\s*@id\s+([^\s]+)\s*$/m.exec(block)?.[1]?.trim();
  const version = /^\s*\*?\s*@version\s+([^\s]+)\s*$/m.exec(block)?.[1]?.trim();
  if (!id || !version) {
    throw new Error(`插件头部缺少 @id 或 @version（id=${id ?? ""}, version=${version ?? ""}）`);
  }
  return { id, version };
};

/**
 * 校验并替换单个目标文件中的正则匹配，未命中时报错防止静默漏改
 * @param {string} content - 原始文本
 * @param {RegExp} pattern - 匹配正则
 * @param {string} replacement - 替换文本
 * @param {string} label - 失败提示标签
 * @returns {string} 替换后的文本
 */
const replaceRequired = (content, pattern, replacement, label) => {
  if (!pattern.test(content)) {
    throw new Error(`未能在 ${label} 中匹配到预期的版本/校验位点`);
  }
  return content.replace(pattern, replacement);
};

/**
 * 按给定插件源码和许可文本同步目标仓库中的内置插件及元数据文档
 * @param {{
 *   repoRoot: string;
 *   scriptText: string;
 *   licenseText?: string;
 *   checkOnly?: boolean;
 * }} options - 同步参数
 * @returns {{ changed: boolean; changedFiles: string[]; version: string; sha1: string }} 同步结果
 */
export const syncBuiltinChksz = ({ repoRoot, scriptText, licenseText, checkOnly = false }) => {
  const normalizedScript = scriptText.replaceAll("\r\n", "\n");
  const { id, version } = parseChkszHeader(normalizedScript);
  if (id !== EXPECTED_PLUGIN_ID) {
    throw new Error(`插件 @id 不匹配：期望 ${EXPECTED_PLUGIN_ID}，实际 ${id}`);
  }
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`插件 @version 格式非法：${version}`);
  }

  const sha1 = sha1Hex(normalizedScript);

  const updates = new Map();
  updates.set(SCRIPT_REL_PATH, normalizedScript);

  if (typeof licenseText === "string") {
    updates.set(LICENSE_REL_PATH, licenseText.replaceAll("\r\n", "\n"));
  }

  const readmePath = resolve(repoRoot, README_REL_PATH);
  let nextReadme = readFileSync(readmePath, "utf-8");
  nextReadme = replaceRequired(
    nextReadme,
    /^- Version: `[^`]+`$/m,
    `- Version: \`${version}\``,
    `${README_REL_PATH} (Version)`,
  );
  nextReadme = replaceRequired(
    nextReadme,
    /^- SHA-1: `[0-9a-f]{40}`$/m,
    `- SHA-1: \`${sha1}\``,
    `${README_REL_PATH} (SHA-1)`,
  );
  updates.set(README_REL_PATH, nextReadme);

  const noticesPath = resolve(repoRoot, NOTICES_REL_PATH);
  let nextNotices = readFileSync(noticesPath, "utf-8");
  nextNotices = replaceRequired(
    nextNotices,
    /\*\*chksz\.splayer-source\*\* \(`v[^`]+`\)/,
    `**chksz.splayer-source** (\`v${version}\`)`,
    `${NOTICES_REL_PATH} (Version)`,
  );
  nextNotices = replaceRequired(
    nextNotices,
    /^ {2}`[0-9a-f]{40}`$/m,
    `  \`${sha1}\``,
    `${NOTICES_REL_PATH} (SHA-1)`,
  );
  updates.set(NOTICES_REL_PATH, nextNotices);

  const pluginsDocPath = resolve(repoRoot, PLUGINS_DOC_REL_PATH);
  let nextPluginsDoc = readFileSync(pluginsDocPath, "utf-8");
  nextPluginsDoc = replaceRequired(
    nextPluginsDoc,
    /`chksz\.splayer-source`（v[^，）]+，MIT 许可/,
    `\`chksz.splayer-source\`（v${version}，MIT 许可`,
    `${PLUGINS_DOC_REL_PATH} (Version)`,
  );
  updates.set(PLUGINS_DOC_REL_PATH, nextPluginsDoc);

  const changedFiles = [];
  for (const [relPath, nextContent] of updates) {
    const absPath = resolve(repoRoot, relPath);
    const current = readFileSync(absPath, "utf-8");
    const currentNormalized = current.replaceAll("\r\n", "\n");
    const nextNormalized = nextContent.replaceAll("\r\n", "\n");
    if (currentNormalized !== nextNormalized) {
      changedFiles.push(relPath);
      if (!checkOnly) {
        const lineEnding =
          relPath === SCRIPT_REL_PATH || relPath === LICENSE_REL_PATH
            ? "\n"
            : current.includes("\r\n")
              ? "\r\n"
              : "\n";
        const output =
          lineEnding === "\r\n" ? nextNormalized.replaceAll("\n", "\r\n") : nextNormalized;
        writeFileSync(absPath, output, "utf-8");
      }
    }
  }

  return {
    changed: changedFiles.length > 0,
    changedFiles,
    version,
    sha1,
  };
};

/**
 * 拉取远端文本文件
 * @param {string} url - 目标 URL
 * @returns {Promise<string>} 响应正文
 */
const fetchText = async (url) => {
  const response = await fetch(url, {
    headers: { "User-Agent": "splayer-next-mobile-chksz-sync" },
  });
  if (!response.ok) {
    throw new Error(`拉取失败 (${response.status} ${response.statusText}): ${url}`);
  }
  return await response.text();
};

/**
 * 解析命令行参数
 * @param {string[]} argv - 原始参数列表
 * @returns {{ repo: string; ref: string; from: string | null; target: string | null; checkOnly: boolean }} 参数对象
 */
const parseArgs = (argv) => {
  const out = {
    repo: DEFAULT_REPO,
    ref: DEFAULT_REF,
    from: null,
    target: null,
    checkOnly: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--repo") {
      out.repo = argv[++index] ?? DEFAULT_REPO;
    } else if (arg === "--ref") {
      out.ref = argv[++index] ?? DEFAULT_REF;
    } else if (arg === "--from") {
      out.from = argv[++index] ?? null;
    } else if (arg === "--target") {
      out.target = argv[++index] ?? null;
    } else if (arg === "--check") {
      out.checkOnly = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return out;
};

/**
 * 写入 GitHub Actions step outputs（若在 Actions 环境中运行）
 * @param {Record<string, string>} outputs - 输出键值对
 */
const writeGithubOutput = (outputs) => {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return;
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
  writeFileSync(outputFile, `${lines.join("\n")}\n`, { encoding: "utf-8", flag: "a" });
};

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = args.target
    ? resolve(process.cwd(), args.target)
    : resolve(dirname(fileURLToPath(import.meta.url)), "..");

  let scriptText;
  let licenseText;
  if (args.from) {
    const sourceRoot = resolve(process.cwd(), args.from);
    scriptText = readFileSync(resolve(sourceRoot, "dist/chksz.splayer-source.js"), "utf-8");
    licenseText = readFileSync(resolve(sourceRoot, "LICENSE"), "utf-8");
  } else {
    const encodedRef = args.ref.split("/").map(encodeURIComponent).join("/");
    const baseUrl = `https://raw.githubusercontent.com/${args.repo}/${encodedRef}`;
    [scriptText, licenseText] = await Promise.all([
      fetchText(`${baseUrl}/dist/chksz.splayer-source.js`),
      fetchText(`${baseUrl}/LICENSE`),
    ]);
  }

  const result = syncBuiltinChksz({
    repoRoot,
    scriptText,
    licenseText,
    checkOnly: args.checkOnly,
  });

  writeGithubOutput({
    changed: String(result.changed),
    version: result.version,
    sha1: result.sha1,
  });

  if (args.checkOnly) {
    if (result.changed) {
      console.error(
        `[sync-chksz] 检测到不一致（目标 v${result.version}，SHA-1 ${result.sha1}）：${result.changedFiles.join(", ")}`,
      );
      process.exit(1);
    }
    console.log(`[sync-chksz] 已与 v${result.version}（SHA-1 ${result.sha1}）保持一致`);
  } else if (result.changed) {
    console.log(
      `[sync-chksz] 已同步至 v${result.version}（SHA-1 ${result.sha1}），变更文件：${result.changedFiles.join(", ")}`,
    );
  } else {
    console.log(`[sync-chksz] 已是最新 v${result.version}（SHA-1 ${result.sha1}），无需更新`);
  }
}
