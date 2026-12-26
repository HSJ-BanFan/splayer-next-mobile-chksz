/**
 * Android Agent QA 实机验证与证据采集脚本
 *
 * 用法：node scripts/android-agent-qa.mjs <preflight|snapshot|verify-protected|restore|report> [options]
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROTECTED_PACKAGES = [
  "com.splayer.next",
  "com.splayer.next.m1test",
  "com.splayer.next.m2test",
  "com.splayer.next.m3test",
];

export const DEFAULT_TEST_PACKAGE = "com.splayer.next.agenttest";

const DEFAULT_OUTPUT_ROOT = join(tmpdir(), "orca-bot-scratch", "qa-prober", "splayer-qa");

const LOGCAT_TAGS = [
  "SplayerKeepalive:V",
  "SplayerPlayback:V",
  "SplayerSkip:V",
  "SplayerPlayer:V",
  "Capacitor:V",
  "MediaNtfLoader:V",
  "NotificationProvider:V",
  "LyricOverlay:V",
  "AndroidRuntime:E",
];

const KEY_LOG_PATTERNS = [
  /FATAL EXCEPTION/,
  /AndroidRuntime/,
  /SplayerKeepalive/,
  /SplayerPlayback/,
  /SplayerSkip/,
  /原生 JIT 补窗/,
  /原生插件兜底/,
  /native_lyric_prefetch/,
  /heart_mode action=/,
  /HTTP 401/,
  /PLUGIN_SCRIPT_ERROR/,
  /advance reason=/,
  /ackNativeQueueDelta/,
  /setNativeQueueSnapshot/,
];

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 30_000;

/**
 * 执行本地命令并返回原始结果
 * @param command - 可执行文件
 * @param args - 参数列表
 * @param options - 执行选项
 * @returns spawnSync 结果
 */
const runCommand = (command, args, options = {}) =>
  spawnSync(command, args, {
    encoding: "encoding" in options ? options.encoding : "utf8",
    maxBuffer: options.maxBuffer ?? MAX_BUFFER_BYTES,
    timeout: options.timeout ?? COMMAND_TIMEOUT_MS,
    windowsHide: true,
  });

/**
 * 执行 adb 命令并附带设备序列号
 * @param adb - adb 可执行文件
 * @param serial - 设备序列号
 * @param args - adb 参数
 * @param options - 执行选项
 * @returns spawnSync 结果
 */
const runAdb = (adb, serial, args, options = {}) => {
  const result = runCommand(adb, ["-s", serial, ...args], options);
  if (result.error) throw result.error;
  return result;
};

/**
 * 解析 adb devices -l 输出
 * @param output - 命令输出
 * @returns 设备列表
 */
export const parseDevices = (output) => {
  const devices = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("List of devices") || trimmed.startsWith("*")) continue;
    const parts = trimmed.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || !state) continue;
    const details = {};
    for (const part of parts.slice(2)) {
      const index = part.indexOf(":");
      if (index > 0) details[part.slice(0, index)] = part.slice(index + 1);
    }
    devices.push({ serial, state, details });
  }
  return devices;
};

/**
 * 查找本机 adb 可执行文件
 * @param env - 环境变量
 * @returns adb 路径或命令名
 */
export const resolveAdb = (env = process.env) => {
  const executable = process.platform === "win32" ? "adb.exe" : "adb";
  const candidates = [];
  if (env.ADB) candidates.push(env.ADB);
  for (const root of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT]) {
    if (root) candidates.push(join(root, "platform-tools", executable));
  }
  candidates.push(executable);
  for (const candidate of candidates) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    const probe = runCommand(candidate, ["version"], { timeout: 5_000 });
    if (!probe.error && probe.status === 0) return candidate;
  }
  throw new Error("未找到 adb，请设置 ADB 或 ANDROID_HOME");
};

/**
 * 选择唯一可用的 Android 设备
 * @param adb - adb 可执行文件
 * @param requestedSerial - 显式指定的设备序列号
 * @returns 设备信息
 */
export const selectDevice = (adb, requestedSerial) => {
  const result = runCommand(adb, ["devices", "-l"]);
  if (result.error) throw result.error;
  const devices = parseDevices(String(result.stdout ?? ""));
  const ready = devices.filter((device) => device.state === "device");
  if (requestedSerial) {
    const match = ready.find((device) => device.serial === requestedSerial);
    if (!match) throw new Error(`设备 ${requestedSerial} 未连接或未授权`);
    return match;
  }
  if (ready.length === 1) return ready[0];
  if (ready.length === 0) throw new Error("没有已授权的 Android 设备");
  throw new Error(
    `检测到多台设备，请用 --serial 或 ANDROID_SERIAL 指定：${ready
      .map((device) => device.serial)
      .join(", ")}`,
  );
};

/**
 * 校验隔离测试包名，拒绝触碰受保护包
 * @param testPackage - 测试包名
 * @returns 校验通过的测试包名
 */
export const validateTestPackage = (testPackage) => {
  if (PROTECTED_PACKAGES.includes(testPackage)) {
    throw new Error(`测试包名 ${testPackage} 属于受保护包，请使用新的临时后缀`);
  }
  if (!testPackage || !testPackage.startsWith("com.splayer.next.")) {
    throw new Error("测试包名必须以 com.splayer.next. 开头");
  }
  return testPackage;
};

/**
 * 解析 dumpsys package 输出
 * @param packageName - 包名
 * @param output - dumpsys package 输出
 * @returns 包信息
 */
export const parsePackageInfo = (packageName, output) => {
  const text = String(output ?? "");
  const installed = !/Unable to find package/i.test(text) && /Package \[/.test(text);
  if (!installed) return { packageName, installed: false };
  const read = (pattern) => text.match(pattern)?.[1]?.trim() ?? null;
  return {
    packageName,
    installed: true,
    appId: read(/appId=(\d+)/),
    versionCode: read(/versionCode=(\d+)/),
    versionName: read(/versionName=([^\s]+)/),
    firstInstallTime: read(/firstInstallTime=([^\n]+)/),
    lastUpdateTime: read(/lastUpdateTime=([^\n]+)/),
    codePath: read(/codePath=([^\n]+)/),
    dataDir: read(/dataDir=([^\n]+)/),
  };
};

/**
 * 读取指定包信息
 * @param adb - adb 可执行文件
 * @param serial - 设备序列号
 * @param packageName - 包名
 * @returns 包信息
 */
export const getPackageInfo = (adb, serial, packageName) => {
  const result = runAdb(adb, serial, ["shell", "dumpsys", "package", packageName]);
  return parsePackageInfo(packageName, String(result.stdout ?? ""));
};

/**
 * 解析设备状态原始输出
 * @param raw - 原始命令输出集合
 * @returns 结构化设备状态
 */
export const parseDeviceState = (raw) => {
  const read = (text, pattern) =>
    String(text ?? "")
      .match(pattern)?.[1]
      ?.trim() ?? null;
  const batteryText = String(raw.battery ?? "");
  const wakefulness = read(raw.power, /mWakefulness=(\w+)/);
  const screenState =
    read(raw.power, /mScreenState=(\w+)/) ??
    (wakefulness === "Asleep" ? "OFF" : wakefulness === "Awake" ? "ON" : null);
  return {
    model: String(raw.model ?? "").trim() || null,
    androidRelease: String(raw.release ?? "").trim() || null,
    sdk: Number.parseInt(String(raw.sdk ?? "").trim(), 10) || null,
    screenSize: String(raw.wmSize ?? "").trim() || null,
    wakefulness,
    screenState,
    stayOn: read(raw.power, /mStayOn=(true|false)/),
    stayOnWhilePluggedIn: String(raw.stayOn ?? "").trim() || null,
    airplaneMode: String(raw.airplane ?? "").trim() === "1",
    wifiEnabled: String(raw.wifi ?? "").trim() === "1",
    mobileDataEnabled: String(raw.mobileData ?? "").trim() === "1",
    battery: {
      acPowered: /AC powered: true/.test(batteryText),
      usbPowered: /USB powered: true/.test(batteryText),
      status: Number.parseInt(read(batteryText, /status:\s*(\d+)/) ?? "", 10) || null,
      level: Number.parseInt(read(batteryText, /level:\s*(\d+)/) ?? "", 10) || null,
      temperature: Number.parseInt(read(batteryText, /temperature:\s*(\d+)/) ?? "", 10) || null,
    },
  };
};

/**
 * 采集设备当前状态
 * @param adb - adb 可执行文件
 * @param serial - 设备序列号
 * @returns 结构化设备状态
 */
export const getDeviceState = (adb, serial) => {
  const read = (args) => String(runAdb(adb, serial, args).stdout ?? "").trim();
  return parseDeviceState({
    model: read(["shell", "getprop", "ro.product.model"]),
    release: read(["shell", "getprop", "ro.build.version.release"]),
    sdk: read(["shell", "getprop", "ro.build.version.sdk"]),
    wmSize: read(["shell", "wm", "size"]),
    power: read(["shell", "dumpsys", "power"]),
    battery: read(["shell", "dumpsys", "battery"]),
    stayOn: read(["shell", "settings", "get", "global", "stay_on_while_plugged_in"]),
    airplane: read(["shell", "settings", "get", "global", "airplane_mode_on"]),
    wifi: read(["shell", "settings", "get", "global", "wifi_on"]),
    mobileData: read(["shell", "settings", "get", "global", "mobile_data"]),
  });
};

/**
 * 读取当前仓库状态
 * @param cwd - 仓库目录
 * @returns 仓库状态
 */
export const getRepoState = (cwd = process.cwd()) => {
  const git = (args) => {
    const result = runCommand("git", ["-C", cwd, ...args]);
    if (result.error || result.status !== 0) return null;
    return String(result.stdout ?? "").trim();
  };
  const status = git(["status", "--porcelain"]);
  return {
    root: git(["rev-parse", "--show-toplevel"]),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
    commit: git(["rev-parse", "HEAD"]),
    dirty: Boolean(status),
  };
};

/**
 * 计算 APK 的 SHA256
 * @param apkPath - APK 路径
 * @returns SHA256 或 null
 */
export const getApkSha256 = (apkPath) => {
  if (!apkPath) return null;
  const absolute = resolve(apkPath);
  if (!existsSync(absolute)) throw new Error(`APK 不存在：${absolute}`);
  return createHash("sha256").update(readFileSync(absolute)).digest("hex");
};

/**
 * 采集受保护包基线
 * @param adb - adb 可执行文件
 * @param serial - 设备序列号
 * @param testPackage - 当前测试包名
 * @returns 受保护包信息映射
 */
export const collectProtectedBaseline = (adb, serial, testPackage) => {
  const packages = {};
  for (const packageName of PROTECTED_PACKAGES) {
    if (packageName === testPackage) continue;
    packages[packageName] = getPackageInfo(adb, serial, packageName);
  }
  return packages;
};

/**
 * 对比受保护包基线
 * @param baseline - 基线包信息
 * @param current - 当前包信息
 * @returns 对比结果
 */
export const compareProtectedPackages = (baseline, current) => {
  const changes = [];
  const names = new Set([...Object.keys(baseline ?? {}), ...Object.keys(current ?? {})]);
  const fields = [
    "installed",
    "appId",
    "versionCode",
    "versionName",
    "firstInstallTime",
    "lastUpdateTime",
  ];
  for (const packageName of names) {
    const before = baseline?.[packageName] ?? { installed: false };
    const after = current?.[packageName] ?? { installed: false };
    for (const field of fields) {
      if ((before[field] ?? null) !== (after[field] ?? null)) {
        changes.push({
          packageName,
          field,
          before: before[field] ?? null,
          after: after[field] ?? null,
        });
      }
    }
  }
  return { ok: changes.length === 0, changes };
};

/**
 * 解析命令行参数
 * @param argv - 参数列表
 * @returns 命令与选项
 */
export const parseArgs = (argv) => {
  const [first = "help", ...rest] = argv;
  const command = first === "--help" || first === "-h" ? "help" : first;
  const options = { _: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === "--json") {
      options.json = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      options.help = true;
      continue;
    }
    if (token.startsWith("--")) {
      const key = token.slice(2).replace(/-([a-z])/g, (_, char) => char.toUpperCase());
      const next = rest[index + 1];
      if (next === undefined || next.startsWith("--")) {
        options[key] = true;
      } else {
        options[key] = next;
        index += 1;
      }
      continue;
    }
    options._.push(token);
  }
  return { command, options };
};

/**
 * 脱敏日志与报告中的敏感信息
 * @param text - 原始文本
 * @param options - 脱敏选项
 * @returns 脱敏文本
 */
export const sanitizeText = (text, options = {}) => {
  let output = String(text ?? "");
  if (options.serial) {
    output = output.split(options.serial).join("<device-serial>");
  }
  output = output.replace(/file:\/\/\/[A-Za-z]:\/[^\s"'`<>|]+/g, "file:///<local-path>");
  output = output.replace(/\b[A-Za-z]:[\\/][^\s"'`<>|]+/g, "<local-path>");
  output = output.replace(/\/(?:Users|home)\/[^\s"'`<>|]+/g, "<local-path>");
  output = output.replace(/^(\s*(?:Cookie|Set-Cookie|Authorization)\s*:\s*).*$/gim, "$1<redacted>");
  output = output.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1<redacted>");
  output = output.replace(
    /("(?:api[_-]?key|apikey|token|cookie|authorization|password|passwd|secret|vkey|sign|guid|auth)"\s*:\s*")[^"]*(")/gi,
    "$1<redacted>$2",
  );
  output = output.replace(
    /(<string[^>]*(?:api[_-]?key|apikey|token|cookie|password|secret)[^>]*>)[^<]*(<\/string>)/gi,
    "$1<redacted>$2",
  );
  output = output.replace(
    /([?&](?:api[_-]?key|apikey|token|cookie|vkey|sign|guid|auth|key)=)[^&\s"'`]+/gi,
    "$1<redacted>",
  );
  output = output.replace(
    /\b(api[_-]?key|apikey|token|cookie|authorization|password|passwd|secret|vkey|sign|guid|auth)\b(\s*[:=]\s*)([^\s,;&"']+)/gi,
    "$1$2<redacted>",
  );
  return output;
};

/**
 * 汇总关键日志计数
 * @param logcat - logcat 文本
 * @returns 关键指标计数
 */
export const summarizeLogcat = (logcat) => {
  const text = String(logcat ?? "");
  const count = (pattern) => (text.match(pattern) ?? []).length;
  return {
    fatalExceptions: count(/FATAL EXCEPTION/g),
    androidRuntimeErrors: count(/AndroidRuntime/g),
    autoAdvances: count(/advance reason=/g),
    jitReplenished: count(/原生 JIT 补窗完成/g),
    pluginFallbackHits: count(/原生插件兜底命中/g),
    lyricPrefetchApplied: count(/native_lyric_prefetch applied/g),
    heartModeApplied: count(/heart_mode action=apply/g),
    http401: count(/HTTP 401/g),
    pluginScriptErrors: count(/PLUGIN_SCRIPT_ERROR/g),
  };
};

/**
 * 格式化受保护包表格行
 * @param packageName - 包名
 * @param info - 包信息
 * @returns Markdown 表格行
 */
const formatPackageRow = (packageName, info) => {
  if (!info?.installed) return `| \`${packageName}\` | 未安装 | - | - | - | - |`;
  return `| \`${packageName}\` | 已安装 | ${info.appId ?? "-"} | ${info.versionCode ?? "-"} | ${info.versionName ?? "-"} | ${info.firstInstallTime ?? "-"} / ${info.lastUpdateTime ?? "-"} |`;
};

/**
 * 生成脱敏后的 Issue 证据摘要
 * @param input - 快照元数据与日志
 * @returns Markdown 文本
 */
export const buildIssueReport = ({ meta, logcat }) => {
  const serial = meta.serial;
  const summary = summarizeLogcat(logcat);
  const keyLines = String(logcat ?? "")
    .split(/\r?\n/)
    .filter((line) => KEY_LOG_PATTERNS.some((pattern) => pattern.test(line)))
    .slice(-60)
    .map((line) => sanitizeText(line, { serial }))
    .join("\n");
  const device = meta.device ?? {};
  const repo = meta.repo ?? {};
  const protectedRows = Object.entries(meta.protectedBaseline ?? {})
    .map(([packageName, info]) => formatPackageRow(packageName, info))
    .join("\n");
  const testInfo = meta.testPackageInfo ?? {};
  const lines = [
    "## 环境",
    `- 基线提交：\`${repo.commit ?? "unknown"}\``,
    `- 分支：\`${repo.branch ?? "unknown"}\``,
    `- 工作区：${repo.dirty ? "有未提交改动" : "干净"}`,
    `- 测试包：\`${meta.testPackage ?? "unknown"}\`（${testInfo.installed ? `versionCode ${testInfo.versionCode ?? "-"} / versionName ${testInfo.versionName ?? "-"}` : "未安装"}）`,
    `- APK SHA256：\`${meta.apkSha256 ?? "未记录"}\``,
    `- 设备：${device.model ?? "unknown"} / Android ${device.androidRelease ?? "unknown"} (SDK ${device.sdk ?? "unknown"}) / ${device.screenSize ?? "unknown"}`,
    `- 采集时间：${meta.timestamp ?? "unknown"}`,
    "",
    "## 复现步骤",
    "1. ",
    "",
    "## 预期行为",
    "",
    "## 实际行为",
    "",
    "## 证据摘要",
    `- 自动切歌：${summary.autoAdvances}`,
    `- 原生 JIT 补窗完成：${summary.jitReplenished}`,
    `- 原生插件兜底命中：${summary.pluginFallbackHits}`,
    `- 原生歌词预取 applied：${summary.lyricPrefetchApplied}`,
    `- 心动模式 apply：${summary.heartModeApplied}`,
    `- FATAL EXCEPTION：${summary.fatalExceptions}`,
    `- AndroidRuntime：${summary.androidRuntimeErrors}`,
    `- HTTP 401：${summary.http401}`,
    `- PLUGIN_SCRIPT_ERROR：${summary.pluginScriptErrors}`,
    "",
    "### 关键日志",
    "```text",
    keyLines || "未捕获到关键日志",
    "```",
    "",
    "## 受保护包核验",
    "| 包名 | 状态 | appId | versionCode | versionName | 安装/更新时间 |",
    "| --- | --- | --- | --- | --- | --- |",
    protectedRows || "| - | - | - | - | - | - |",
    "",
    "## 脱敏说明",
    "- 已移除本机绝对路径、设备序列号、API Key/Cookie/Token；提交前请再次检查截图与日志。",
  ];
  return `${lines.join("\n")}\n`;
};

/**
 * 查找最新快照目录
 * @param root - 快照根目录
 * @returns 最新快照目录或 null
 */
export const findLatestSnapshot = (root = DEFAULT_OUTPUT_ROOT) => {
  if (!existsSync(root)) return null;
  const directories = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name))
    .filter((directory) => existsSync(join(directory, "meta.json")))
    .sort(
      (left, right) =>
        statSync(join(right, "meta.json")).mtimeMs - statSync(join(left, "meta.json")).mtimeMs,
    );
  return directories[0] ?? null;
};

/**
 * 读取基线文件或快照目录
 * @param options - 命令行选项
 * @returns 基线文件路径与数据
 */
export const loadBaseline = (options = {}) => {
  let target = options.baseline ?? options.snapshot;
  if (!target) target = findLatestSnapshot();
  if (!target) throw new Error("未找到基线快照，请传入 --baseline 或 --snapshot");
  const absolute = resolve(target);
  const file = statSync(absolute).isDirectory()
    ? [join(absolute, "meta.json"), join(absolute, "preflight.json")].find((candidate) =>
        existsSync(candidate),
      )
    : absolute;
  if (!file || !existsSync(file)) throw new Error(`基线文件不存在：${absolute}`);
  return { file, data: JSON.parse(readFileSync(file, "utf8")) };
};

/**
 * 执行 preflight 检查
 * @param options - 命令行选项
 * @returns 检查结果
 */
const runPreflight = (options) => {
  const adb = resolveAdb();
  const device = selectDevice(adb, options.serial ?? process.env.ANDROID_SERIAL);
  const testPackage = validateTestPackage(options.testPackage ?? DEFAULT_TEST_PACKAGE);
  const result = {
    timestamp: new Date().toISOString(),
    serial: device.serial,
    testPackage,
    apkSha256: getApkSha256(options.apk),
    repo: getRepoState(),
    device: getDeviceState(adb, device.serial),
    protectedBaseline: collectProtectedBaseline(adb, device.serial, testPackage),
    testPackageInfo: getPackageInfo(adb, device.serial, testPackage),
  };
  if (options.out) {
    const outputDir = resolve(options.out);
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, "preflight.json"), `${JSON.stringify(result, null, 2)}\n`);
  }
  return result;
};

/**
 * 采集实机证据快照
 * @param options - 命令行选项
 * @returns 快照目录与元数据
 */
const runSnapshot = (options) => {
  const adb = resolveAdb();
  const device = selectDevice(adb, options.serial ?? process.env.ANDROID_SERIAL);
  const testPackage = validateTestPackage(options.testPackage ?? DEFAULT_TEST_PACKAGE);
  const timestamp = new Date().toISOString();
  const outputDir = resolve(
    options.out ?? join(DEFAULT_OUTPUT_ROOT, timestamp.replace(/[:.]/g, "-")),
  );
  mkdirSync(outputDir, { recursive: true });
  const meta = {
    timestamp,
    serial: device.serial,
    testPackage,
    apkSha256: getApkSha256(options.apk),
    repo: getRepoState(),
    device: getDeviceState(adb, device.serial),
    protectedBaseline: collectProtectedBaseline(adb, device.serial, testPackage),
    testPackageInfo: getPackageInfo(adb, device.serial, testPackage),
  };
  writeFileSync(join(outputDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  writeFileSync(join(outputDir, "device-state.json"), `${JSON.stringify(meta.device, null, 2)}\n`);
  writeFileSync(join(outputDir, "repo.json"), `${JSON.stringify(meta.repo, null, 2)}\n`);
  writeFileSync(
    join(outputDir, "packages.json"),
    `${JSON.stringify(
      { protectedBaseline: meta.protectedBaseline, testPackageInfo: meta.testPackageInfo },
      null,
      2,
    )}\n`,
  );
  const writeDump = (args, fileName) => {
    const result = runAdb(adb, device.serial, args);
    writeFileSync(join(outputDir, fileName), String(result.stdout ?? ""));
    if (result.status !== 0) {
      writeFileSync(join(outputDir, `${fileName}.stderr.txt`), String(result.stderr ?? ""));
    }
  };
  writeDump(["shell", "dumpsys", "power"], "dumpsys-power.txt");
  writeDump(["shell", "dumpsys", "window"], "dumpsys-window.txt");
  writeDump(["shell", "dumpsys", "media_session"], "dumpsys-media-session.txt");
  writeDump(["shell", "dumpsys", "meminfo", testPackage], "dumpsys-meminfo.txt");
  writeDump(["shell", "dumpsys", "battery"], "dumpsys-battery.txt");
  writeDump(
    ["shell", "dumpsys", "activity", "services", testPackage],
    "dumpsys-activity-services.txt",
  );
  writeDump(["shell", "dumpsys", "package", testPackage], "dumpsys-package-test.txt");
  for (const packageName of Object.keys(meta.protectedBaseline)) {
    writeDump(["shell", "dumpsys", "package", packageName], `dumpsys-package-${packageName}.txt`);
  }
  const logcat = runAdb(adb, device.serial, [
    "logcat",
    "-d",
    "-v",
    "threadtime",
    "-t",
    "20000",
    "-s",
    ...LOGCAT_TAGS,
  ]);
  writeFileSync(join(outputDir, "logcat.txt"), String(logcat.stdout ?? ""));
  const screenshot = runCommand(adb, ["-s", device.serial, "exec-out", "screencap", "-p"], {
    encoding: null,
  });
  if (!screenshot.error && screenshot.status === 0 && Buffer.isBuffer(screenshot.stdout)) {
    writeFileSync(join(outputDir, "screencap.png"), screenshot.stdout);
  } else {
    writeFileSync(
      join(outputDir, "screencap-error.txt"),
      String(screenshot.stderr ?? screenshot.error?.message ?? "screencap failed"),
    );
  }
  return { outputDir, meta };
};

/**
 * 核验受保护包是否被触碰
 * @param options - 命令行选项
 * @returns 核验结果
 */
const runVerifyProtected = (options) => {
  const baseline = loadBaseline(options);
  const adb = resolveAdb();
  const serial = options.serial ?? process.env.ANDROID_SERIAL ?? baseline.data.serial;
  const device = selectDevice(adb, serial);
  const testPackage = validateTestPackage(
    options.testPackage ?? baseline.data.testPackage ?? DEFAULT_TEST_PACKAGE,
  );
  const current = collectProtectedBaseline(adb, device.serial, testPackage);
  const comparison = compareProtectedPackages(baseline.data.protectedBaseline ?? {}, current);
  return {
    baseline: baseline.file,
    serial: device.serial,
    testPackage,
    ...comparison,
    current,
  };
};

/**
 * 尝试恢复设备状态并汇总所有命令状态
 * @param options - 命令行选项
 * @returns 包含整体成功标记与各命令状态的恢复结果
 */
const runRestore = (options) => {
  const baseline = options.baseline || options.snapshot ? loadBaseline(options) : null;
  const adb = resolveAdb();
  const serial = options.serial ?? process.env.ANDROID_SERIAL ?? baseline?.data.serial;
  const device = selectDevice(adb, serial);
  const testPackage = validateTestPackage(
    options.testPackage ?? baseline?.data.testPackage ?? DEFAULT_TEST_PACKAGE,
  );
  const deviceState = baseline?.data.device ?? null;
  const commands = [];
  const run = (args) => {
    const result = runAdb(adb, device.serial, args);
    commands.push({ args, status: result.status ?? 1 });
  };
  run(["shell", "am", "force-stop", testPackage]);
  if (deviceState?.stayOnWhilePluggedIn && /^\d+$/.test(String(deviceState.stayOnWhilePluggedIn))) {
    run([
      "shell",
      "settings",
      "put",
      "global",
      "stay_on_while_plugged_in",
      String(deviceState.stayOnWhilePluggedIn),
    ]);
  } else {
    run(["shell", "svc", "power", "stayon", "false"]);
  }
  run(["shell", "dumpsys", "battery", "reset"]);
  run([
    "shell",
    "cmd",
    "connectivity",
    "airplane-mode",
    deviceState?.airplaneMode ? "enable" : "disable",
  ]);
  run(["shell", "svc", "wifi", deviceState?.wifiEnabled === false ? "disable" : "enable"]);
  run(["shell", "svc", "data", deviceState?.mobileDataEnabled ? "enable" : "disable"]);
  return {
    serial: device.serial,
    testPackage,
    ok: commands.every((command) => command.status === 0),
    commands,
  };
};

/**
 * 生成 Issue 证据摘要
 * @param options - 命令行选项
 * @returns Markdown 文本
 */
const runReport = (options) => {
  const snapshotDir = options.snapshot ? resolve(options.snapshot) : findLatestSnapshot();
  if (!snapshotDir) throw new Error("未找到快照，请传入 --snapshot");
  const metaPath = join(snapshotDir, "meta.json");
  if (!existsSync(metaPath)) throw new Error(`快照缺少 meta.json：${metaPath}`);
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  const logcatPath = join(snapshotDir, "logcat.txt");
  const logcat = existsSync(logcatPath) ? readFileSync(logcatPath, "utf8") : "";
  const report = buildIssueReport({ meta, logcat });
  if (options.out) {
    const outputFile = resolve(options.out);
    mkdirSync(dirname(outputFile), { recursive: true });
    writeFileSync(outputFile, report);
  }
  return report;
};

/**
 * 打印 preflight 摘要
 * @param result - 检查结果
 */
const printPreflight = (result) => {
  console.log(
    `设备: ${result.device.model ?? "unknown"} / Android ${result.device.androidRelease ?? "unknown"} (SDK ${result.device.sdk ?? "unknown"})`,
  );
  console.log(
    `测试包: ${result.testPackage} (${result.testPackageInfo.installed ? "已安装" : "未安装"})`,
  );
  console.log(
    `仓库: ${result.repo.branch ?? "unknown"} @ ${result.repo.commit?.slice(0, 12) ?? "unknown"}${result.repo.dirty ? " (有未提交改动)" : " (干净)"}`,
  );
  console.log(`受保护包: ${Object.keys(result.protectedBaseline).join(", ")}`);
  if (result.apkSha256) console.log(`APK SHA256: ${result.apkSha256}`);
};

/**
 * 打印 snapshot 摘要
 * @param result - 快照结果
 */
const printSnapshot = (result) => {
  console.log(`证据目录: ${result.outputDir}`);
  console.log(
    `设备: ${result.meta.device.model ?? "unknown"} / Android ${result.meta.device.androidRelease ?? "unknown"}`,
  );
  console.log(`测试包: ${result.meta.testPackage}`);
};

/**
 * 打印受保护包核验结果
 * @param result - 核验结果
 */
const printVerify = (result) => {
  console.log(`受保护包核验: ${result.ok ? "通过" : "失败"}`);
  for (const change of result.changes) {
    console.log(
      `- ${change.packageName} ${change.field}: ${change.before ?? "null"} -> ${change.after ?? "null"}`,
    );
  }
};

/**
 * 打印设备恢复状态与各命令结果
 * @param result - 恢复结果
 */
const printRestore = (result) => {
  console.log(
    result.ok
      ? `已恢复设备状态并停止测试包 ${result.testPackage}`
      : `设备状态恢复未完成，请检查以下命令结果（测试包 ${result.testPackage}）`,
  );
  for (const command of result.commands) {
    console.log(`- ${command.args.join(" ")} (exit ${command.status})`);
  }
};

/**
 * 打印帮助信息
 */
const printHelp = () => {
  console.log(`用法: node scripts/android-agent-qa.mjs <command> [options]

命令:
  preflight         检查设备、仓库与受保护包基线
  snapshot          采集设备状态、日志、截图与包信息
  verify-protected  对比受保护包基线，发现变化返回非零
  restore           恢复设备网络/电池/常亮状态并停止测试包
  report            生成脱敏后的 Issue 证据摘要

选项:
  --serial <id>         指定 adb 设备序列号，也可用 ANDROID_SERIAL
  --test-package <name> 隔离测试包名，默认 ${DEFAULT_TEST_PACKAGE}
  --apk <path>          记录 APK SHA256
  --out <dir>           preflight/snapshot 输出目录，或 report 输出文件
  --baseline <path>     verify-protected/restore 使用的基线文件或快照目录
  --snapshot <dir>      verify-protected/restore/report 使用的快照目录
  --json                输出 JSON
  --help                显示帮助`);
};

/**
 * 执行命令行入口并传播核验或恢复失败状态
 */
const main = () => {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === "help" || options.help) {
    printHelp();
    return;
  }
  if (command === "preflight") {
    const result = runPreflight(options);
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else printPreflight(result);
    return;
  }
  if (command === "snapshot") {
    const result = runSnapshot(options);
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else printSnapshot(result);
    return;
  }
  if (command === "verify-protected") {
    const result = runVerifyProtected(options);
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else printVerify(result);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "restore") {
    const result = runRestore(options);
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else printRestore(result);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "report") {
    const report = runReport(options);
    if (options.out) console.log(`已生成 Issue 摘要：${resolve(options.out)}`);
    else console.log(report);
    return;
  }
  throw new Error(`未知命令：${command}`);
};

const entry = process.argv[1] ? resolve(process.argv[1]) : "";
if (entry && entry === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
