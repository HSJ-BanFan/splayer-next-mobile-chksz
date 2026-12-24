import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const syncScript = resolve(repoRoot, "scripts/sync-builtin-chksz.mjs");

/**
 * 运行内置插件同步脚本并返回结果
 * @param args - 命令行参数
 * @returns 子进程执行结果
 */
const runSync = (...args: string[]) =>
  spawnSync(process.execPath, [syncScript, ...args], {
    cwd: repoRoot,
    encoding: "utf-8",
  });

test("内置 ChKSz 插件与元数据文档版本、SHA-1 一致", () => {
  const tempSource = mkdtempSync(resolve(tmpdir(), "splayer-chksz-source-"));
  try {
    mkdirSync(resolve(tempSource, "dist"), { recursive: true });
    cpSync(
      resolve(repoRoot, "src/platform/android/builtin-plugins/chksz.splayer-source.js"),
      resolve(tempSource, "dist/chksz.splayer-source.js"),
    );
    cpSync(
      resolve(repoRoot, "licenses/chksz.splayer-source.LICENSE"),
      resolve(tempSource, "LICENSE"),
    );

    const check = runSync("--from", tempSource, "--check");
    assert.equal(check.status, 0, check.stderr || check.stdout);
  } finally {
    rmSync(tempSource, { recursive: true, force: true });
  }
});

test("sync-builtin-chksz 可同步新版本到全部位点且二次运行幂等", () => {
  const tempRoot = mkdtempSync(resolve(tmpdir(), "splayer-sync-chksz-"));
  const tempTarget = resolve(tempRoot, "target");
  const tempSource = resolve(tempRoot, "source");
  try {
    for (const relPath of [
      "src/platform/android/builtin-plugins/chksz.splayer-source.js",
      "src/platform/android/builtin-plugins/README.md",
      "licenses/chksz.splayer-source.LICENSE",
      "THIRD_PARTY_NOTICES.md",
      "docs/android/plugins.md",
    ]) {
      cpSync(resolve(repoRoot, relPath), resolve(tempTarget, relPath), { recursive: true });
    }

    mkdirSync(resolve(tempSource, "dist"), { recursive: true });
    const nextScript =
      "/**\n * @name ChKSz 音源\n * @id chksz.splayer-source\n * @version 9.8.7\n * @grant network\n */\nsplayer.register({});\n";
    const expectedSha1 = createHash("sha1").update(nextScript, "utf-8").digest("hex");
    writeFileSync(resolve(tempSource, "dist/chksz.splayer-source.js"), nextScript, "utf-8");
    cpSync(
      resolve(repoRoot, "licenses/chksz.splayer-source.LICENSE"),
      resolve(tempSource, "LICENSE"),
    );

    const beforeCheck = runSync("--from", tempSource, "--target", tempTarget, "--check");
    assert.notEqual(beforeCheck.status, 0);

    const first = runSync("--from", tempSource, "--target", tempTarget);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.match(first.stdout, /已同步至 v9\.8\.7/);
    assert.ok(
      readFileSync(
        resolve(tempTarget, "src/platform/android/builtin-plugins/README.md"),
        "utf-8",
      ).includes(expectedSha1),
    );
    assert.ok(
      readFileSync(resolve(tempTarget, "THIRD_PARTY_NOTICES.md"), "utf-8").includes("`v9.8.7`"),
    );
    assert.ok(
      readFileSync(resolve(tempTarget, "docs/android/plugins.md"), "utf-8").includes(
        "`chksz.splayer-source`（v9.8.7，MIT 许可",
      ),
    );

    const second = runSync("--from", tempSource, "--target", tempTarget);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.match(second.stdout, /无需更新/);

    const afterCheck = runSync("--from", tempSource, "--target", tempTarget, "--check");
    assert.equal(afterCheck.status, 0, afterCheck.stderr || afterCheck.stdout);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
