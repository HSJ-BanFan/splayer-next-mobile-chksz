import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const assetsDir = resolve(
  process.argv[2] || fileURLToPath(new URL("../dist-android", import.meta.url)),
  "assets",
);
const files = await readdir(assetsDir);
const css = (
  await Promise.all(
    files
      .filter((file) => file.endsWith(".css"))
      .map((file) => readFile(resolve(assetsDir, file), "utf8")),
  )
).join("\n");
const shellRules = [...css.matchAll(/(?:^|[}\s])\.player-shell\s*\{([^}]+)\}/g)].filter((match) =>
  /(?:^|;)\s*height\s*:/.test(match[1]),
);
assert.equal(shellRules.length, 1, "构建产物必须包含唯一的 player-shell 高度规则");
const heights = [...shellRules[0][1].matchAll(/(?:^|;)\s*height\s*:\s*([^;]+)\s*(?=;|$)/g)].map(
  (match) => match[1].trim(),
);
assert.deepEqual(heights, ["100vh", "100dvh"], "shell 必须先声明 vh 回退，再声明 dvh");

const layoutFiles = files.filter((file) => /^MainLayout-.*\.js$/.test(file));
assert.ok(layoutFiles.length > 0, "构建产物必须包含 MainLayout");
for (const file of layoutFiles) {
  const layout = await readFile(resolve(assetsDir, file), "utf8");
  const shellClasses = layout.match(/["'`](player-shell[^"'`]*)["'`]/);
  assert.ok(shellClasses, "MainLayout 必须使用 player-shell 样式");
  assert.ok(!/\bh-dvh\b/.test(shellClasses[1]), "shell 不应再依赖 h-dvh 工具类");
}
console.log("Android shell CSS verified: 100vh -> 100dvh; no h-dvh utility on shell");
