import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  buildIssueReport,
  compareProtectedPackages,
  parseArgs,
  parseDeviceState,
  parseDevices,
  parsePackageInfo,
  sanitizeText,
  summarizeLogcat,
  validateTestPackage,
} from "./android-agent-qa.mjs";

/**
 * 在离线命令桩下运行真实 restore 入口
 * @param t - 测试上下文，用于清理临时目录
 * @param statuses - 各恢复命令的退出码
 * @param json - 是否输出 JSON
 * @returns CLI 进程结果
 */
const runRestoreCli = (t, statuses, json) => {
  const root = mkdtempSync(join(tmpdir(), "splayer-restore-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const baseline = join(root, "baseline");
  mkdirSync(baseline);
  writeFileSync(
    join(baseline, "meta.json"),
    JSON.stringify({
      serial: "qa-offline-mock",
      testPackage: "com.splayer.next.agenttest",
      device: {
        stayOnWhilePluggedIn: "0",
        airplaneMode: false,
        wifiEnabled: true,
        mobileDataEnabled: false,
      },
    }),
  );
  const mockPath = join(root, "mock-adb.mjs");
  writeFileSync(
    mockPath,
    String.raw`import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

process.env.ADB = fileURLToPath(import.meta.url);
const statuses = ${JSON.stringify(statuses)};
let index = 0;
childProcess.spawnSync = (command, args) => {
  if (command !== process.env.ADB) throw new Error("Unexpected executable in offline probe");
  if (args.join(" ") === "devices -l") {
    return { status: 0, stdout: "List of devices attached\nqa-offline-mock device model:offline_fixture\n", stderr: "" };
  }
  if (args[0] !== "-s" || args[1] !== "qa-offline-mock" || args[2] !== "shell") {
    throw new Error("Unexpected command in offline probe");
  }
  if (index >= statuses.length) throw new Error("Unexpected extra restore command");
  const status = statuses[index++];
  return { status, stdout: "", stderr: status ? "offline fixture: command rejected\n" : "" };
};
syncBuiltinESMExports();
`,
  );
  return spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(mockPath).href,
      fileURLToPath(new URL("./android-agent-qa.mjs", import.meta.url)),
      "restore",
      "--serial",
      "qa-offline-mock",
      "--snapshot",
      baseline,
      ...(json ? ["--json"] : []),
    ],
    { encoding: "utf8", timeout: 10_000, windowsHide: true },
  );
};

for (const { name, statuses, ok } of [
  { name: "全部成功", statuses: [0, 0, 0, 0, 0, 0], ok: true },
  { name: "部分失败", statuses: [0, 0, 1, 0, 0, 0], ok: false },
  { name: "全部失败", statuses: [1, 1, 1, 1, 1, 1], ok: false },
]) {
  for (const json of [false, true]) {
    test(`restore CLI ${name}的${json ? "JSON" : "文本"}输出保留所有命令并传播状态`, (t) => {
      const child = runRestoreCli(t, statuses, json);
      assert.equal(child.error, undefined);
      assert.equal(child.signal, null);
      assert.equal(child.stderr, "");
      assert.equal(child.status, ok ? 0 : 1);
      const args = [
        ["shell", "am", "force-stop", "com.splayer.next.agenttest"],
        ["shell", "settings", "put", "global", "stay_on_while_plugged_in", "0"],
        ["shell", "dumpsys", "battery", "reset"],
        ["shell", "cmd", "connectivity", "airplane-mode", "disable"],
        ["shell", "svc", "wifi", "enable"],
        ["shell", "svc", "data", "disable"],
      ];
      if (json) {
        const result = JSON.parse(child.stdout);
        assert.equal(result.ok, ok);
        assert.equal(result.serial, "qa-offline-mock");
        assert.equal(result.testPackage, "com.splayer.next.agenttest");
        assert.deepEqual(
          result.commands,
          args.map((args, index) => ({ args, status: statuses[index] })),
        );
      } else {
        if (ok) assert.match(child.stdout, /已恢复设备状态并停止测试包/);
        else {
          assert.match(child.stdout, /恢复未完成/);
          assert.doesNotMatch(child.stdout, /已恢复设备状态并停止测试包/);
        }
        assert.match(child.stdout, /com\.splayer\.next\.agenttest/);
        assert.deepEqual(
          child.stdout.trim().split(/\r?\n/).slice(1),
          args.map((args, index) => `- ${args.join(" ")} (exit ${statuses[index]})`),
        );
      }
    });
  }
}

test("parseDevices 只保留有效设备行", () => {
  const output = `List of devices attached
* daemon not running; starting now at tcp:5037
b938f6ef device product:liuqin model:23046RP50C device:liuqin transport_id:1
emulator-5554 offline transport_id:2
`;
  assert.deepEqual(parseDevices(output), [
    {
      serial: "b938f6ef",
      state: "device",
      details: {
        product: "liuqin",
        model: "23046RP50C",
        device: "liuqin",
        transport_id: "1",
      },
    },
    {
      serial: "emulator-5554",
      state: "offline",
      details: { transport_id: "2" },
    },
  ]);
});

test("validateTestPackage 拒绝正式包和受保护测试包", () => {
  assert.equal(validateTestPackage("com.splayer.next.agenttest"), "com.splayer.next.agenttest");
  assert.throws(() => validateTestPackage("com.splayer.next"), /受保护包/);
  assert.throws(() => validateTestPackage("com.splayer.next.m1test"), /受保护包/);
  assert.throws(() => validateTestPackage("com.splayer.next.m2test"), /受保护包/);
  assert.throws(() => validateTestPackage("com.splayer.next.m3test"), /受保护包/);
  assert.throws(() => validateTestPackage("com.other.app"), /必须以/);
});

test("parsePackageInfo 解析已安装与未安装包", () => {
  const installed = parsePackageInfo(
    "com.splayer.next",
    `Packages:
  Package [com.splayer.next] (abc):
    appId=10360
    versionCode=14 minSdk=26 targetSdk=37
    versionName=1.2.13
    firstInstallTime=2026-12-24 09:43:46
    lastUpdateTime=2026-12-25 10:25:21
    codePath=/data/app/~~abc/com.splayer.next-xyz/base.apk
    dataDir=/data/user/0/com.splayer.next
`,
  );
  assert.deepEqual(installed, {
    packageName: "com.splayer.next",
    installed: true,
    appId: "10360",
    versionCode: "14",
    versionName: "1.2.13",
    firstInstallTime: "2026-12-24 09:43:46",
    lastUpdateTime: "2026-12-25 10:25:21",
    codePath: "/data/app/~~abc/com.splayer.next-xyz/base.apk",
    dataDir: "/data/user/0/com.splayer.next",
  });
  assert.deepEqual(parsePackageInfo("com.splayer.next.agenttest", "Unable to find package"), {
    packageName: "com.splayer.next.agenttest",
    installed: false,
  });
});

test("compareProtectedPackages 能发现版本和更新时间变化", () => {
  const baseline = {
    "com.splayer.next": {
      installed: true,
      appId: "10360",
      versionCode: "14",
      versionName: "1.2.13",
      firstInstallTime: "2026-12-24 09:43:46",
      lastUpdateTime: "2026-12-25 10:25:21",
    },
  };
  assert.deepEqual(compareProtectedPackages(baseline, structuredClone(baseline)), {
    ok: true,
    changes: [],
  });
  const changed = structuredClone(baseline);
  changed["com.splayer.next"].versionCode = "15";
  const result = compareProtectedPackages(baseline, changed);
  assert.equal(result.ok, false);
  assert.deepEqual(result.changes, [
    {
      packageName: "com.splayer.next",
      field: "versionCode",
      before: "14",
      after: "15",
    },
  ]);
});

test("sanitizeText 移除路径、序列号和凭据", () => {
  const raw = [
    "D:\\99_Temp\\splayer-m3test\\app.apk",
    "Cookie: session=abc; token=xyz",
    "Authorization: Bearer abc.def",
    '{"apiKey":"secret123","token":"tok"}',
    '<string name="plugins.chksz.splayer-source.apiKey">secret456</string>',
    "https://example.com/api?apikey=secret789&vkey=abc&foo=bar",
    "device b938f6ef",
  ].join("\n");
  const sanitized = sanitizeText(raw, { serial: "b938f6ef" });
  assert.match(sanitized, /<local-path>/);
  assert.match(sanitized, /<device-serial>/);
  assert.match(sanitized, /Cookie: <redacted>/);
  assert.match(sanitized, /Authorization: <redacted>/);
  assert.match(sanitized, /apikey=<redacted>/);
  assert.match(sanitized, /vkey=<redacted>/);
  assert.doesNotMatch(sanitized, /secret123|secret456|secret789|abc\.def|b938f6ef/);
});

test("parseDeviceState 解析电源、网络和电池字段", () => {
  const state = parseDeviceState({
    model: "23046RP50C",
    release: "15",
    sdk: "35",
    wmSize: "Physical size: 1800x2880",
    power: "mWakefulness=Asleep\nmScreenState=OFF\nmStayOn=false",
    battery: "AC powered: false\nUSB powered: true\nstatus: 2\nlevel: 92\ntemperature: 300",
    stayOn: "0",
    airplane: "0",
    wifi: "1",
    mobileData: "0",
  });
  assert.deepEqual(state, {
    model: "23046RP50C",
    androidRelease: "15",
    sdk: 35,
    screenSize: "Physical size: 1800x2880",
    wakefulness: "Asleep",
    screenState: "OFF",
    stayOn: "false",
    stayOnWhilePluggedIn: "0",
    airplaneMode: false,
    wifiEnabled: true,
    mobileDataEnabled: false,
    battery: {
      acPowered: false,
      usbPowered: true,
      status: 2,
      level: 92,
      temperature: 300,
    },
  });
});

test("parseDeviceState 在缺少 mScreenState 时按唤醒态推导屏幕状态", () => {
  const state = parseDeviceState({
    power: "mWakefulness=Asleep\nmStayOn=false",
    battery: "USB powered: true\nstatus: 2\nlevel: 65",
  });
  assert.equal(state.wakefulness, "Asleep");
  assert.equal(state.screenState, "OFF");
});

test("summarizeLogcat 统计关键链路指标", () => {
  const summary = summarizeLogcat(
    [
      "I SplayerPlayback: advance reason=1 mediaId=occ:1",
      "W SplayerKeepalive: 原生 JIT 补窗完成 trigger=transition appended=1",
      "W SplayerKeepalive: 原生插件兜底命中 plugin=chksz.splayer-source",
      "W SplayerKeepalive: native_lyric_prefetch applied trackId=1",
      "W SplayerKeepalive: heart_mode action=apply appended=3",
      "E AndroidRuntime: FATAL EXCEPTION: main",
      "W SplayerKeepalive: HTTP 401",
      "W SplayerKeepalive: PLUGIN_SCRIPT_ERROR",
    ].join("\n"),
  );
  assert.deepEqual(summary, {
    fatalExceptions: 1,
    androidRuntimeErrors: 1,
    autoAdvances: 1,
    jitReplenished: 1,
    pluginFallbackHits: 1,
    lyricPrefetchApplied: 1,
    heartModeApplied: 1,
    http401: 1,
    pluginScriptErrors: 1,
  });
});

test("buildIssueReport 生成脱敏后的 Issue 摘要", () => {
  const meta = {
    timestamp: "2026-12-26T10:00:00.000Z",
    serial: "b938f6ef",
    testPackage: "com.splayer.next.agenttest",
    apkSha256: "abc123",
    repo: { branch: "main", commit: "deadbeef", dirty: false },
    device: {
      model: "23046RP50C",
      androidRelease: "15",
      sdk: 35,
      screenSize: "Physical size: 1800x2880",
    },
    protectedBaseline: {
      "com.splayer.next": {
        installed: true,
        appId: "10360",
        versionCode: "14",
        versionName: "1.2.13",
        firstInstallTime: "2026-12-24 09:43:46",
        lastUpdateTime: "2026-12-25 10:25:21",
      },
    },
    testPackageInfo: {
      installed: true,
      versionCode: "14",
      versionName: "1.2.13",
    },
  };
  const logcat = [
    "I SplayerPlayback: advance reason=1",
    "W SplayerKeepalive: 原生 JIT 补窗完成 appended=1",
    "E AndroidRuntime: FATAL EXCEPTION: main",
    "D local D:\\secret\\path\\file.txt",
    "D url https://example.com/api?apikey=secret789",
  ].join("\n");
  const report = buildIssueReport({ meta, logcat });
  assert.match(report, /## 环境/);
  assert.match(report, /FATAL EXCEPTION：1/);
  assert.match(report, /原生 JIT 补窗完成：1/);
  assert.match(report, /com\.splayer\.next/);
  assert.doesNotMatch(report, /b938f6ef|D:\\secret|secret789/);
});

test("parseArgs 解析 kebab-case 选项", () => {
  assert.deepEqual(
    parseArgs([
      "snapshot",
      "--serial",
      "b938f6ef",
      "--test-package",
      "com.splayer.next.agenttest",
      "--json",
    ]),
    {
      command: "snapshot",
      options: {
        _: [],
        serial: "b938f6ef",
        testPackage: "com.splayer.next.agenttest",
        json: true,
      },
    },
  );
});
