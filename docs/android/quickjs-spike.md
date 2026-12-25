# Android QuickJS 选型与 PR-2A 冒烟验证

本文件记录阶段 2 / PR-2A（QuickJS Android 产物验证）的选型结论、对齐校验方法、回退方案、PR-2B 兼容契约边界及真机验证命令。

## 产物选型与兼容说明

| 项                          | 结论                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 选定产物                    | `io.github.dokar3:quickjs-kt-android:1.1.4`                                                                         |
| 单测辅助库                  | `io.github.dokar3:quickjs-kt-jvm:1.1.4`（仅用于 `quickjsTestNative` 提取桌面端动态库执行 JVM 单测，不打入任何 APK） |
| 开源许可                    | Apache-2.0                                                                                                          |
| AGP / SDK 适配              | 兼容当前 AGP `9.4.1`、`compileSdk 37`、`targetSdk 37`、`minSdk 26`                                                  |
| 覆盖 ABI                    | `armeabi-v7a`、`arm64-v8a`、`x86`、`x86_64`（四架构全覆盖，兼容 `universalApk true`）                               |
| 原生体积（`libquickjs.so`） | `arm64-v8a`: 990,944 B；`armeabi-v7a`: 729,680 B；`x86`: 976,732 B；`x86_64`: 982,784 B                             |

### AGP 9.4.1 内置 Kotlin 2.2 兼容策略

`quickjs-kt-android:1.1.4` 使用 Kotlin 2.4 元数据（`mv=[2,4,0]`）并声明传递依赖 `kotlin-stdlib:2.4.21` / `kotlinx-coroutines-core-jvm:1.11.0`，而当前工程由 AGP `9.4.1` 内置 Kotlin `2.2.10` 编译。`android/app/build.gradle` 采用以下隔离做法：

1. 依赖声明中 `exclude group: 'org.jetbrains.kotlin'` 与 `exclude group: 'org.jetbrains.kotlinx'`，继续复用工程已有的 `kotlin-stdlib:2.2.21` 与 `kotlinx-coroutines-core:1.9.0`。
2. 在 `:app` 的 `kotlin.compilerOptions.freeCompilerArgs` 中加入 `-Xskip-metadata-version-check`，允许 Kotlin 2.2 编译器消费 `quickjs-kt` 的公开 API 签名。
3. 实际已在 JVM 真实引擎单测与 `:app:minifyReleaseWithR8` 下验证无 `NoSuchMethodError`、无 `missing_rules.txt` 告警。

## 16KB ELF 页对齐与分包校验方法

### 校验工具与步骤

1. 构建全部四架构与 universal 包：

```bash
ANDROID_HOME=D:/02_Dev/Tools/android-sdk ./gradlew :app:assembleDebug
```

2. 使用 Android SDK Build-Tools `37.0.0` 的 `zipalign` 校验每个 APK 的 16KB 页对齐：

```bash
D:/02_Dev/Tools/android-sdk/build-tools/37.0.0/zipalign.exe -P 16 -c -v 4 android/app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
D:/02_Dev/Tools/android-sdk/build-tools/37.0.0/zipalign.exe -P 16 -c -v 4 android/app/build/outputs/apk/debug/app-armeabi-v7a-debug.apk
D:/02_Dev/Tools/android-sdk/build-tools/37.0.0/zipalign.exe -P 16 -c -v 4 android/app/build/outputs/apk/debug/app-x86-debug.apk
D:/02_Dev/Tools/android-sdk/build-tools/37.0.0/zipalign.exe -P 16 -c -v 4 android/app/build/outputs/apk/debug/app-x86_64-debug.apk
D:/02_Dev/Tools/android-sdk/build-tools/37.0.0/zipalign.exe -P 16 -c -v 4 android/app/build/outputs/apk/debug/app-universal-debug.apk
```

3. 读取 APK 内全部 `lib/*/libquickjs.so` 的 ELF Program Header（`PT_LOAD` 段的 `p_align`），确认四架构均为 `0x4000`（16384 字节）且在 APK 中以未压缩 `STORED`（`compress_type=0`）方式存放（或在 NDK 环境执行 `llvm-readelf -l libquickjs.so | grep LOAD`）。

## R8 / ProGuard 规则

`quickjs-kt-android` AAR 内置了基础 `proguard.txt`，本仓库在 `android/app/proguard-rules.pro` 追加了显式保留规则，覆盖：

- `com.dokar.quickjs.**` 的全部 `native <methods>`
- `QuickJs`、`QuickJsException`、`QuickJsInterruptedException`、`MemoryUsage`、`StackLocation`
- `com.dokar.quickjs.binding.**`、`com.dokar.quickjs.internal.**`
- `com.splayer.next.plugins.quickjs.**`

已通过 `.\gradlew.bat :app:minifyReleaseWithR8` 验证，产出 `mapping.txt` 与 `seeds.txt`，无缺失规则文件。

## 约束失败时的回退方案

若后续在真机兼容性、R8 或 Kotlin 升级中发现 `quickjs-kt-android:1.1.4` 存在阻塞：

1. **首要 Maven 回退：`app.cash.zipline:zipline-android:1.24.0`**（Apache-2.0 许可）
   - 与工程当前 `kotlin-stdlib:2.2.21` 完全同版本，同样包含四架构 `libquickjs.so` 且全部满足 `PT_LOAD p_align=0x4000`，具备 `InterruptHandler`、`memoryLimit`、`maxStackSize`。
   - 缺点：其公开 API 无 `define`/`asyncFunction` 与内置 Promise 微任务泵，需在 PR-2B 自行基于其内部桥接通道或 JNI 补充 JS 绑定与微任务调度层，且会额外引入 `okio` 与 `kotlinx-serialization`。
2. **源码编译兜底**：基于上游 QuickJS C 源码与 Android NDK r28+（链接参数 `-Wl,-z,max-page-size=16384`）自建精简 JNI 模块，仅暴露 `PR-2B` 所需的求值、微任务泵、中断钩子与对象绑定原语。

## 隔离边界与 PR-2B 兼容契约

- 本次新增代码全部隔离在 `com.splayer.next.plugins.quickjs` 包内（`QuickJsSmokeHarness.kt`），未接入 `MainActivity`、`SplayerPlaybackService` 或线上取址主路径；PR-2B 可直接将其替换为专属 `QuickJsRuntimeThread` 上的完整 `NativePluginSandbox`。
- `QuickJsSandboxBudget` 已显式预留 PR-2B 安全预算契约：`memoryLimitBytes`、`maxStackSizeBytes`、`evaluationTimeoutMs`、`maxResponseBytes` 及强制 `allowCookies = false`（对应仅允许 `CookieJar.NO_COOKIES` 匿名客户端，禁止接入宿主持久 Cookie 罐）。
- 冒烟环境已验证 `splayer.*` 宿主 API 最小子集与 `lx`（`lx-shim`）全局兼容占位，以及内置 `src/platform/android/builtin-plugins/chksz.splayer-source.js` 的顶层加载与死循环超时中断。

## 真机 / 模拟器验证命令（供协调器执行）

在连接真机或启动 Android 模拟器后，可执行以下离线仪器测试与手动验证：

```bash
# 1. 运行离线仪器测试（覆盖 libquickjs.so 加载、脚本求值与死循环中断）
ANDROID_HOME=D:/02_Dev/Tools/android-sdk ./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.splayer.next.plugins.quickjs.QuickJsSmokeInstrumentedTest

# 2. 若仅需安装 universal 包并单独拉起仪器测试
adb install -r android/app/build/outputs/apk/debug/app-universal-debug.apk
adb shell am instrument -w -e class com.splayer.next.plugins.quickjs.QuickJsSmokeInstrumentedTest com.splayer.next.test/androidx.test.runner.AndroidJUnitRunner
```
