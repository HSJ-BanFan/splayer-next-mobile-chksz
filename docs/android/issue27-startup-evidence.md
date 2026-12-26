# Issue #27 启动回归证据

2026-12-26 验证休眠冷启动的动画等待修复，关联 [Issue #27](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/issues/27)

## 环境与边界

- 基线为 `v1.3.0` / `b3727e3ba7ca0a506ebedd558f0d966dd55114c6`，与验证开始时拉取的 `origin/main` 一致
- 代理验证使用新建的 Android 15 / SDK 35 / Google APIs x86_64 AVD、独立数据盘和 `com.splayer.next.agenttest`；Owner 另完成 Xiaomi 原机隔离包复测
- 版本仍为 versionCode 15 / versionName 1.3.0，通过现有 `qaApplicationId` 参数隔离，未改包名、版本或签名配置源码
- 模拟器基线 APK SHA256 为 `a5066a640b0a2d701b180de94fcc542b0a32aeaf641a13d4dd8123d8fe951769`
- 模拟器修复 APK SHA256 为 `d6cdcf3663217ebfacd892377d0e5962a3ba0f946e588d7bc9bff8e90fcb9c33`
- 代理验证未操作 Xiaomi 平板、受保护包或已有模拟器；本次原机复测结果由 Owner 提供

## 根因与改动

`syncVisibility` 在页面隐藏时暂停启动层动画，`mount` 又同时等待 Vue 挂载与入场动画的 `finished` 信号。暂停动画不会完成，启动超时后错误层继续保留

入场与淡出现在同时等待动画完成和页面隐藏信号，任一到达即放行，并清理可见性监听。保留 15 秒启动看门狗、前台动画、实际挂载等待和播放初始化接口

## 模拟器改前与改后

同一 AVD 通过 adb 休眠后冷启动，等待 18 秒，再唤醒并解除非安全锁屏

| 检查           | 基线                                                                               | 修复后                                                                                             |
| -------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 休眠期间       | `hidden=true`，挂载根节点存在，启动层仍在，4 个入场动画均为 `paused/currentTime=0` | `hidden=true`，启动层已移除，无错误，界面已解除 inert                                              |
| 唤醒后         | 显示 `启动超时：停在 mount（visibility=visible）`                                  | `route=home`，启动层和错误层均不存在，无需重新加载                                                 |
| 普通前台冷启动 | 重新加载后可恢复                                                                   | 正常完成启动，首页可交互                                                                           |
| 真实启动卡死   | 原看门狗保留                                                                       | 注入不完成的图片解码，报 `启动超时：停在 assets（visibility=visible）`，移除注入并点重新加载后恢复 |
| 播放与队列     | 两条离线测试曲目及暂停原生会话                                                     | 页面重新加载后队列顺序、当前曲目、索引 0、暂停状态和 12,000ms 均保留，原生与界面一致               |

AVD 把超时回调推迟到唤醒后执行，因此改前错误的可见性为 `visible`，与原机报告的 `hidden` 不同。改前新装包处于首次引导，修复后另以已完成引导的测试配置确认真实首页

![改前唤醒后仍显示启动失败](evidence/issue27-before.png)

![修复后唤醒正常进入首页](evidence/issue27-after.png)

## 原机隔离包复测

以下结果由 Owner 提供，覆盖原工单的 Xiaomi 23046RP50C / Android 15 设备

- 成功安装隔离包 `com.splayer.next.agenttest`，versionCode 15 / versionName 1.3.0
- `force-stop` 后，在休眠锁屏状态冷启动，等待 18 秒再唤醒解锁，直接进入应用流程，无“启动失败”或“启动超时”
- 普通前台冷启动正常
- `logcat` 无 `FATAL` 或 `startupFailed`

原机锁屏或休眠冷启动及普通前台冷启动复测已完成。暂停动画的因果定位、故障注入与播放状态保留证据仍来自上面的独立模拟器验证

## 单测与构建

最终启动回归测试配合基线 `bootstrap.ts` 实际运行得到 `4 failed | 7 passed`，失败均为应到达的启动完成信号实际调用 0 次。修复后得到 `11 passed`

新增覆盖初始隐藏且 rAF 不派发、入场中途隐藏、淡出中途隐藏、取消淡出后的拒绝处理、可见性监听清理与隐藏态真正挂载卡死，原有前台过渡和错误处理测试继续通过

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec vitest run --config vitest.config.ts src/bootstrap.spec.ts
pnpm test
pnpm typecheck
pnpm lint
git ls-files -z | xargs -0 -n 100 pnpm exec prettier --check --ignore-unknown
pnpm android:build
pnpm exec cap copy android
cd android
./gradlew :app:assembleDebug :app:testDebugUnitTest -PqaApplicationId=com.splayer.next.agenttest --no-daemon --console=plain
```

结果为 65 项 Node 测试通过、231 个 Web 测试文件 / 1,970 项测试通过、typecheck 和 lint 通过、全部跟踪文件格式通过、Android 构建成功、47 个 JVM 测试套件 / 308 项测试通过，无失败或跳过

首次全量测试与 AVD 首次启动同时运行时有 4 项无关测试超过默认 5 秒，随后两次完整 `pnpm test` 均通过。格式检查只枚举跟踪文件，避免把 AVD 数据盘和生成资源当成源码检查

项目 `preflight`、`snapshot` 与基于初始快照的 `verify-protected` 均已执行，受保护包核验通过。启动超过 60 秒后用 `adb shell dumpsys meminfo com.splayer.next.agenttest` 采样，基线 PSS 为 116,217KB，修复后为 133,784KB；前者为空队列引导页，后者为两条队列及含推荐封面的首页，这两个样本只记录运行状态，不用于判断内存回归

## 复跑模拟器休眠场景

`QA_SERIAL` 必须指向独立新建 AVD，`QA_APK`、`QA_BASELINE` 与 `QA_SNAPSHOT` 指向本次隔离产物和证据目录。安装前完成项目 preflight，已有用户的场景需在测试包内先完成引导

```bash
pnpm qa:android preflight --serial "$QA_SERIAL" --test-package com.splayer.next.agenttest --apk "$QA_APK" --out "$QA_BASELINE"
adb -s "$QA_SERIAL" install -r "$QA_APK"
adb -s "$QA_SERIAL" shell am force-stop com.splayer.next.agenttest
adb -s "$QA_SERIAL" shell input keyevent 223
adb -s "$QA_SERIAL" shell am start -n com.splayer.next.agenttest/com.splayer.next.MainActivity
sleep 18
adb -s "$QA_SERIAL" shell input keyevent 224
adb -s "$QA_SERIAL" shell input keyevent 82
sleep 3
adb -s "$QA_SERIAL" exec-out screencap -p > startup-awake.png
pnpm qa:android snapshot --serial "$QA_SERIAL" --test-package com.splayer.next.agenttest --apk "$QA_APK" --out "$QA_SNAPSHOT"
pnpm qa:android verify-protected --snapshot "$QA_SNAPSHOT"
pnpm qa:android restore --snapshot "$QA_SNAPSHOT"
```

卡死反例使用独立 WebView CDP 的 `Page.addScriptToEvaluateOnNewDocument` 注入 `HTMLImageElement.prototype.decode = () => new Promise(() => {})`。重载后等待超过 15 秒并确认错误页，再删除注入并点击重新加载。该反例验证超时与重试，挂载阶段卡死另由单测直接覆盖
