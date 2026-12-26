---
name: splayer-android-qa
description: Use when validating SPlayer Android like a real user, capturing real-device evidence, checking protected packages, or handing reproducible bugs to Orca bots through GitHub Issues.
---

# SPlayer Android Agent QA

先读 `AGENTS.md` 与 `docs/android/agent-qa-maintenance.md`。本技能只负责验证、取证、分诊和交接；业务源码修复交给隔离 Worker。

## 安全边界

- 只用独立临时包，例如 `com.splayer.next.agenttest`；用 `-PqaApplicationId=com.splayer.next.agenttest` 构建，不改版本号。
- 严禁触碰 `com.splayer.next`、`com.splayer.next.m1test`、`com.splayer.next.m2test`、`com.splayer.next.m3test`。
- 不记录锁屏密码、Cookie、API Key、账号凭据、Token、设备序列号或本机绝对路径。
- 不绕过系统安装确认；不卸载、不清数据；测试后恢复设备状态。
- 不自动合入 `main`、不改版本号、不打 tag、不发版。

## 快速流程

1. 确认设备与基线：

```bash
pnpm qa:android preflight --serial <serial> --test-package com.splayer.next.agenttest --apk <apk> --out <baseline-dir>
```

2. 跑离线门禁：

```bash
pnpm test
pnpm typecheck
pnpm lint
pnpm prettier --check .
cd android && ./gradlew :app:testDebugUnitTest --no-daemon --console=plain
```

3. 构建并安装隔离包：

```bash
pnpm android:build
cd android && ./gradlew :app:assembleDebug -PqaApplicationId=com.splayer.next.agenttest --console=plain
adb -s <serial> install -r <apk>
```

PowerShell 下请给属性参数加引号：`.\gradlew.bat :app:assembleDebug "-PqaApplicationId=com.splayer.next.agenttest" --console=plain`。

4. 按改动面执行实机矩阵：基础播放/系统媒体控制、熄屏后台、缓存离线、断网恢复、插件沙箱、心动模式、歌词/锁屏/通知栏/浮窗、视觉回归。具体命令见 `docs/android/agent-qa-maintenance.md`。

5. 采集证据并核验保护包：

```bash
pnpm qa:android snapshot --serial <serial> --test-package com.splayer.next.agenttest --apk <apk> --out <snapshot-dir>
pnpm qa:android verify-protected --snapshot <snapshot-dir>
pnpm qa:android restore --snapshot <snapshot-dir>
pnpm qa:android report --snapshot <snapshot-dir> --out <issue-evidence.md>
```

`verify-protected` 失败时立即停线，不建单、不继续测试。

## 判定与建单

- 先查重：`gh issue list --state open --search "<关键词>"` 或 `gh-axi issue list --state open`。
- 可复现的代码级 Bug：使用 `.github/ISSUE_TEMPLATE/agent-bug.yml` 或 `gh-axi issue create`，标 `bug` + `ready-for-agent`。
- 主观体验、需求权衡、缺验证工具、需 Owner 登录/设备：标 `ready-for-human`。
- 信息不足：标 `need-info`（不是 `needs-info`）。
- Issue 必须包含：基线 commit、APK SHA256、测试包、设备型号/Android 版本、复现步骤、预期、实际、证据摘要、受保护包核验、是否影响正式包。
- 不粘贴原始日志中的密钥、Cookie、Token、设备序列号或本机路径；截图先检查再上传。

## 交接

- QA Prober 只建单/更新 Issue，不改业务代码、不开业务 PR。
- 建单后动态查找在岗工程 Bot 交接 Issue 链接；Jarvis 通过 `ready-for-agent` 标签事件或每日巡检接手。
- Worker 修复后必须补离线测试与针对性实机回归，再开 Ready PR；CI 失败由 Jarvis 自愈，合入由 Owner 审批。
