# Android Agent QA 与自主维护方法

本文把 SPlayer Android 的离线验证、实机调试、证据采集、Issue 分诊和 Orca Bot 自主维护流程沉淀为仓库自持规范。目标不是让 Agent 只跑单测，而是像真实用户一样安装、操作、熄屏、断网、切歌、回前台，再把可复现的问题交给工程闭环。

## 角色与边界

- **QA Prober**：只读验证与分诊。按仓库文档运行离线/实机检查，查重后提交 GitHub Issue；不修改业务源码、不开业务分支、不提业务 PR。
- **Jarvis**：工程总控。消费 `ready-for-agent` 工单，启动隔离 Worker，推进修复、验证与 Ready PR；CI 失败时自愈，PR 合入后清理工作树。
- **Worker**：在隔离工作树中复现、修复、补测试、跑实机回归并提交 PR。
- **Owner**：审批合入默认分支、版本号、tag 与发版。Bot 不自动合入 `main`，不自动改版本号，不自动发版。
- **Samwise**：只做仓级结构护栏与文档/脚本固化，不改业务语义。

## 安全红线

1. **隔离测试包**：实机验证必须使用独立临时包，例如 `com.splayer.next.agenttest`。严禁安装、覆盖、启动、停止、清数据或卸载 `com.splayer.next`、`com.splayer.next.m1test`、`com.splayer.next.m2test`、`com.splayer.next.m3test`。
2. **构建隔离包**：使用 Gradle 参数 `-PqaApplicationId=com.splayer.next.agenttest`，不要临时改 `android/app/build.gradle` 后忘记还原。
3. **不记录凭据**：锁屏密码、Cookie、API Key、账号凭据、Token、签名 URL、设备序列号、本机绝对路径不得写入文档、日志、Issue、PR 或截图。需要登录的场景由 Owner 在测试包内完成，Agent 只检查登录态与结果。
4. **不绕过系统确认**：HyperOS 等 ROM 拦截 `adb install` 时，请 Owner 在设备上确认；不要绕过系统安全弹窗。
5. **不破坏设备状态**：测试结束后恢复常亮、电池模拟、WiFi、移动数据、飞行模式，并停止测试包；不卸载、不清数据。
6. **不制造噪音 Issue**：先查重、再复现、再聚类。纯体验偏好、无法复现的猜测、未脱敏日志不得建单。

## 环境与入口

```bash
adb devices -l
export ANDROID_SERIAL=<serial>
export ANDROID_HOME=<android-sdk>
```

Windows PowerShell 可使用 `$env:ANDROID_SERIAL="<serial>"` 与 `$env:ANDROID_HOME="<android-sdk>"`。多台设备同时连接时必须显式指定序列号，禁止让脚本自行猜测。

仓库提供统一入口：

```bash
pnpm qa:android preflight --serial <serial> --test-package com.splayer.next.agenttest
pnpm qa:android snapshot --serial <serial> --test-package com.splayer.next.agenttest --apk <apk>
pnpm qa:android verify-protected --snapshot <snapshot-dir>
pnpm qa:android restore --snapshot <snapshot-dir>
pnpm qa:android report --snapshot <snapshot-dir> --out <issue-evidence.md>
```

脚本默认把证据写入系统临时目录下的 `orca-bot-scratch/qa-prober/splayer-qa/<timestamp>/`。临时证据不提交仓库，Issue 只粘贴脱敏摘要或上传必要截图。

## 离线验证

每次改动先跑与改动面最接近的离线测试，再跑完整门禁：

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm typecheck
pnpm lint
pnpm prettier --check .
```

Android 原生改动必须补跑 JVM 单测：

```bash
cd android
./gradlew :app:testDebugUnitTest --no-daemon --console=plain
```

Windows PowerShell 使用 `.\gradlew.bat :app:testDebugUnitTest --no-daemon --console=plain`。涉及 QuickJS 原生库、Media3 会话、通知、歌词时间轴、心动模式队列或后台保活的改动，离线测试通过后仍需实机回归。

## 构建与安装隔离包

```bash
pnpm android:build
cd android
./gradlew :app:assembleDebug -PqaApplicationId=com.splayer.next.agenttest --console=plain
```

PowerShell 下请给属性参数加引号：`.\gradlew.bat :app:assembleDebug "-PqaApplicationId=com.splayer.next.agenttest" --console=plain`。

产物通常位于 `android/app/build/outputs/apk/debug/`。安装前记录 APK SHA256，并确认包名：

```bash
sha256sum <apk>
adb -s <serial> install -r <apk>
adb -s <serial> shell dumpsys package com.splayer.next.agenttest
```

如果本次改动涉及 `libquickjs.so` 或原生库打包，追加 16KB 页对齐检查：

```bash
zipalign -P 16 -c -v 4 <apk>
```

启动测试包：

```bash
adb -s <serial> shell am start -n com.splayer.next.agenttest/com.splayer.next.MainActivity
```

通知权限在首次播放时由应用申请；桌面悬浮歌词权限只授予测试包：

```bash
adb -s <serial> shell appops set com.splayer.next.agenttest SYSTEM_ALERT_WINDOW allow
```

## 实机测试矩阵

### 1. 基础播放与系统媒体控制

- 启动、搜索、播放、暂停、恢复、上一首、下一首、拖动进度。
- 检查通知栏媒体卡、封面、播放/暂停/切歌按钮、进度推进。
- 用 `adb shell cmd media_session dispatch pause|play|next|previous` 验证系统媒体键反控。
- 用 `dumpsys media_session` 核对当前曲目、`state=PLAYING(3)`、`position` 推进与 `buffered position`。

### 2. 熄屏后台播放与长稳

```bash
adb -s <serial> shell svc power stayon false
adb -s <serial> shell dumpsys battery unplug
adb -s <serial> shell input keyevent 223
```

每 5 分钟只读采样，不点亮屏幕：

```bash
adb -s <serial> shell dumpsys power
adb -s <serial> shell dumpsys media_session
adb -s <serial> shell dumpsys meminfo com.splayer.next.agenttest
adb -s <serial> shell dumpsys battery
adb -s <serial> logcat -d -v threadtime -s SplayerKeepalive SplayerPlayback SplayerSkip AndroidRuntime:E
```

通过标准：`mScreenState=OFF`、PID 不重启、`PLAYING(3)` 持续、进度推进、自动切歌正常、原生 JIT 补窗有日志、无 `FATAL EXCEPTION`、PSS 无持续上涨趋势。常规回归至少 15–30 分钟；候选发版前跑 2 小时级长测。

### 3. 缓存离线播放

先在线播放并缓存多首曲目，确认 `cache/` 出现对应文件；再断网熄屏：

```bash
adb -s <serial> shell svc wifi disable
adb -s <serial> shell svc data disable
adb -s <serial> shell cmd connectivity airplane-mode enable
adb -s <serial> shell ping -c 1 -W 2 223.5.5.5
```

确认无默认网络后熄屏，观察本地缓存曲目连续自动切换与回前台对齐。结束后恢复网络，不要删除缓存文件。

### 4. 断网与恢复

播放中关闭 WiFi 约 3 分钟，确认无崩溃、无死循环重试；恢复网络后检查：

- `系统默认网络恢复` 日志出现；
- `原生 JIT 补窗完成 trigger=network_available` 出现；
- 播放自动恢复或切到下一首，`media_session` 回到 `PLAYING(3)`；
- 歌词预取在恢复后重新派发。

### 5. 插件沙箱与原生兜底

- 确认内置插件 `chksz.splayer-source` 已同步到原生，检查 `setNativePluginScripts` 日志。
- 用 VIP/灰色/多平台曲目触发 `NativeWindowReplenisher` → `NativePluginUrlResolver` → QuickJS 沙箱。
- 检查 `原生插件兜底命中`、`原生 JIT 补窗完成 appended=1`、`HTTP 401` 与 `PLUGIN_SCRIPT_ERROR` 计数。
- 验证 `URL.searchParams` 修改、SSRF 拦截、死循环超时、插件停用后零旧插件命中。
- 需要 API Key 时由 Owner 在测试包内填写；Agent 只记录“已配置/未配置”和长度，不读取或输出明文。

### 6. 心动模式后台补歌

需要已登录网易云账号的测试包。未登录时如实标记“未覆盖-需登录”，不要绕登录或读取凭据。

- 进入干净心动队列，确认 `heartMode=true`、`loopWindow=false`、`queueTrackIds` 为全量队列。
- 从真实队尾起播并熄屏，检查 `heart_mode action=schedule/dispatch/fetch/apply`。
- 核对 `apply appended=3`、新曲与初始队列 `OVERLAP=0`、不绕回 `#0`。
- 回前台核对 Pinia 队列总数、顺序、当前曲目、进度与原生 `media_session` 一致，`ackNativeQueueDelta` 不丢曲。

### 7. 歌词、锁屏、通知栏与浮窗

- 通知栏歌词标题/翻译随播放推进；切歌后不残留上一首歌词。
- 锁屏媒体卡显示封面、标题、进度与控制按钮；后台预取命中时显示实时歌词。
- 桌面悬浮歌词在应用前台与系统桌面均正常渲染，双行翻译不重叠。
- 长后台回前台后 UI 曲目、进度、队列与原生一致，无整页重载或播放重启。

### 8. 视觉与交互回归

- 横屏/竖屏关键页面截图：播放页、队列、插件管理、歌词设置、通知栏、锁屏。
- 检查插件管理卡片是否截断、按钮是否竖排折行、迷你播放器封面是否长时间灰色占位。
- 截图只保留测试包界面；出现其他应用通知、账号信息或密钥时立即删除并重拍。

## 证据采集与保护包核验

测试开始前建立基线：

```bash
pnpm qa:android preflight --serial <serial> --test-package com.splayer.next.agenttest --apk <apk> --out <baseline-dir>
```

测试结束后采集快照：

```bash
pnpm qa:android snapshot --serial <serial> --test-package com.splayer.next.agenttest --apk <apk> --out <snapshot-dir>
```

快照包含 `meta.json`、设备状态、`dumpsys power/window/media_session/meminfo/battery`、测试包与受保护包信息、过滤后的 logcat、截图。随后核验受保护包：

```bash
pnpm qa:android verify-protected --snapshot <snapshot-dir>
```

核验失败时脚本返回非零退出码，必须停止建单并先排查是否误触受保护包。通过后恢复设备：

```bash
pnpm qa:android restore --snapshot <snapshot-dir>
```

恢复会尝试全部恢复命令并保留每条命令结果。任一命令失败时退出 1，JSON 返回 `ok: false`，文本提示恢复未完成；全部成功时退出 0，JSON 返回 `ok: true`。Agent 应先处理未完成的恢复；`report` 可用于保留失败证据，但不代表恢复已经成功。

最后生成脱敏 Issue 摘要：

```bash
pnpm qa:android report --snapshot <snapshot-dir> --out <issue-evidence.md>
```

脚本会移除本机路径、设备序列号、常见 API Key/Cookie/Token 字段；提交前仍需人工检查截图与日志。

## Issue 分诊与交接

1. **先查重**：`gh issue list --state open --search "<关键词>"` 或 `gh-axi issue list --state open`，同源问题合并到已有 Issue。
2. **再复现**：至少给出一次稳定复现；记录基线 commit、APK SHA256、测试包、设备型号/Android 版本、步骤、预期、实际、证据摘要。
3. **选模板**：使用 `.github/ISSUE_TEMPLATE/agent-bug.yml`，或 `gh-axi issue create --title ... --body-file ...`。
4. **打标签**：
   - 可复现的代码级 Bug：`bug` + `ready-for-agent`；
   - 主观体验、需求权衡、缺验证工具或需 Owner 登录/设备：`ready-for-human`；
   - 信息不足：`need-info`（注意不是 `needs-info`）；
   - 已确认：`confirmed`；已修复：`resolved`。
5. **交接**：QA Prober 建单后动态查找在岗工程 Bot 并交接 Issue 链接；Jarvis 通过 `ready-for-agent` 标签事件或每日巡检接手，启动隔离 Worker。

## Orca Bot 自主维护闭环

```text
QA Prober 巡检/外部 Issue 分诊
  → 读取仓库 AGENTS.md、docs/android/agent-qa-maintenance.md、.agents/skills/splayer-android-qa/SKILL.md
  → preflight / 离线测试 / 实机测试 / snapshot / verify-protected / restore
  → 查重并提交 GitHub Issue（ready-for-agent 或 ready-for-human）
  → Jarvis 消费 ready-for-agent 工单
  → 隔离 Worker 复现、修复、补测试、实机回归、开 Ready PR
  → Jarvis CI failed self-heal 修复失败检查
  → Owner 审批合入 main
  → Jarvis PR merged follow-up 清理工作树并检查后续依赖
```

仓库侧只提供可发现、可执行、可验证的规范与工具；Bot 侧不硬编码本项目业务规则。QA Prober 的通用技能应先读取目标仓库的 `AGENTS.md`、`docs/` 与 `.agents/skills/`，再按仓库声明的方式执行。

## 当前已知待跟进候选

以下条目来自历史实机验证，属于待复现/待决策候选，不应直接当作已确认缺陷：

- 原生自动切歌路径是否调度歌曲缓存；
- 缓存管理页占用统计是否与实际 `cache/` 文件一致；
- 横屏插件管理卡片过窄、按钮折行；
- 长后台回前台瞬间迷你播放器封面灰色占位；
- `LyricOverlay` debug 日志高频输出；
- 锁屏态冷启动偶发 `mount visibility=hidden`；
- 蓝牙 AVRCP/蓝牙歌词（无已连接蓝牙音频设备时无法覆盖）；
- 纯电池放电续航（USB 调试供电下无法覆盖）；
- 酷我/咪咕后台插件源覆盖范围。

发现新问题时，先按本文流程复现、采集证据、核验受保护包，再决定是否建 Issue。
