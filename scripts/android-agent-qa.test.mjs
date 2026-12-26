import assert from "node:assert/strict";
import test from "node:test";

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
