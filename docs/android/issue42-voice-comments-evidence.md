# 语音评论与主播放恢复归属

## Summary

语音评论在主评论与楼中楼共用播放、暂停、拖动、时长、转写和失败重试控件
Android 使用服务内短生命周期 Media3 实例，复用主播放器服务的焦点，避免 WebView Audio 另起焦点 client
语音不进入 ExoPlayer 歌曲队列、音源缓存、播放统计或流媒体 scrobble

预览暂停归属同时绑定核心 trackToken、intentRevision、预览 token，以及原生媒体项、PlaybackIntent 和策略代次
专用 beginPreview/endPreview 不调用用户 pause/play，不推进主播放意图，不取消或补充实验恢复预算
主歌原本暂停时不获得恢复许可，结束只释放语音权限
手动播放、暂停、停止、切歌、策略变化、永久 LOSS 或硬中断撤销归属，通知栏恢复先释放语音输出
临时 LOSS 保留语音意愿但压制输出，只有真实 GAIN 才恢复；共存模式不申请焦点
录音、音频模式与播放配置事件调用既有硬中断判定，无新增焦点轮询或恢复状态机

语音媒体只经匿名 OkHttpDataSource 获取公网 HTTPS，不接受 file、content、明文、URL 凭据或私网目标
初始地址与每次重定向使用现有插件 URL 边界，真实建连使用 PluginSafeDns 拒绝私网 DNS 重绑定
语音连接池与未校验的歌曲连接隔离，不发送或保存宿主 Cookie，没有本地 QA 例外
不下载暂存、不写歌曲缓存，固定 1MB 目标缓冲和 5 秒最大缓冲时间限制解码器资源
准备期间转为 DUCK 时按当前合法权限和压低音量输出，不恢复被预览暂停的主歌

## Evidence

使用 Git loader 将上游待移植的 d2489f4a voicePlayer 代入同一回归测试：语音期间用户已暂停，关闭后实际调用了一次无参数 play，测试失败
当前实现通过同一测试，且没有新的用户 play 调用
该 red 对照针对上游移植风险，Android v1.4.1 本身尚未提供语音播放器

```sh
pnpm exec vitest run --config .probe/baseline.vitest.config.ts src/utils/voiceResumeRegression.spec.ts
pnpm exec vitest run src/utils/voiceResumeRegression.spec.ts
```

包含语音单实例、A/B 迟到事件、暂停与拖动、关闭在途启动、失败清理、后台释放、真实原生播放状态、主播放归属与 core 竞态、评论 UI、Android adapter 和 i18n 的相关回归共 111 项通过
四语言 voiceFailed 位于一致的键位置，i18n 键集合、顺序和占位符检查通过

```sh
pnpm exec vitest run src/i18n/index.spec.ts src/components/modals/MusicCommentsDialog.spec.ts src/utils/voicePlayer.spec.ts src/utils/voiceResumeRegression.spec.ts src/core/player/preview.spec.ts src/core/player/playbackGuards.spec.ts src/platform/android/adapters/playback.spec.ts
pnpm typecheck
pnpm android:build
```

完整 pnpm test 的 Node 部分 71 项通过
Web 首轮 2135 项通过、5 项失败，其中四项为原有测试的 5 秒冷加载超时，后续一项为超时后的在途请求计数串扰
原断言、原超时下，单 worker 复跑全部四个受影响文件为 50 项全通过，未修改这些测试或产品逻辑

```sh
pnpm test
pnpm exec vitest run --maxWorkers=1 --no-file-parallelism electron/main/services/playerPreloadReset.spec.ts electron/main/utils/proxy.spec.ts src/settings/categories/platformVisibility.spec.ts src/platform/android/adapters/playback.spec.ts
```

JVM 完整单测执行成功，新增 PlaybackPreviewPolicyTest 五项验证三种模式的有效恢复、原音乐暂停、媒体项变化、新意图/策略撤销、永久失焦/硬中断及临时失焦权限
后续原生修正重复执行 PlaybackPreviewPolicyTest 和 AudioFocusPolicyTest 成功，并成功生成隔离 debug APK

```sh
./gradlew :app:testDebugUnitTest --no-daemon --console=plain
./gradlew :app:testDebugUnitTest --tests com.splayer.next.plugins.PlaybackPreviewPolicyTest --tests com.splayer.next.plugins.AudioFocusPolicyTest :app:assembleDebug -PqaApplicationId=com.splayer.next.agenttest --no-daemon --console=plain
```

改动 TypeScript、Vue、JSON 的 ESLint/Prettier 和 git diff 检查通过
接入 #41 的 6511364 分页/插件刷新修正后，评论、语音、core、adapter、i18n 与两端评论服务相关回归共 137 项通过
安全 JVM 实验使用实际本地 TLS 服务和测试专用 socket 路由，产品客户端仍执行公网 URL、DNS、重定向与匿名 Cookie 校验
覆盖合法跨公网域 HTTPS 两跳、私网重定向、HTTPS 降级、URL 凭据以及私网 DNS 解析；测试路由不会进入产品
实际 VoicePreviewNetworkTest 六项和 PlaybackPreviewPolicyTest 六项均通过，安全客户端合法跳转实际收到两次请求且无 Cookie，三个非法重定向均只收到首跳请求且无 Cookie
准备期间 HELD → DUCKED → 临时失焦 → GAIN 的语音权限保持与恢复检查通过，主歌在有效预览期间仍被压制

补充原音乐已暂停时的 HELD → 临时 LOSS → DUCK 回归，旧策略在全套 433 项 JVM 单测中仅该项失败：DUCK 错误恢复了预览权限
修正让有效预览的临时失焦始终保持 FOCUS 压制，真实 GAIN 才解除；不改变普通 HELD → DUCK 的合法压低输出
临时 fixture 在独立 .probe 下构建，使用真实 core、Android bridge 和语音工具，暴露主歌/语音操作与原生状态供集中 PCM 验证
设备声音、外部打断与内存样本由集中 QA 提供，本记录不将 JVM/状态日志作为实际声音证据

### 实验模式预览暂停后的永久失焦恢复

集中 QA 的固定音调实测暴露了补偿资格遗漏：主歌正在播放时开始语音，原生预览暂停主歌，外部 MEDIA 持续 120 秒后结束，主歌在随后 25 秒仍暂停且 PCM 静音，没有建立补偿账户
`handleFocusLoss` 仅检查 `exo.isPlaying`，预览主动暂停后的有效主歌归属因此被漏掉

修正先认领仍匹配当前媒体项、播放意图、策略代次且没有硬中断的 `ownsPause` 预览，再执行永久失焦撤销
实验模式把这份有效归属纳入原主歌补偿资格，继续使用既有静默观察、同代账户和最多三次真实焦点申请
原主歌预暂停、手动暂停/停止/换歌或已被硬中断撤销的预览不能据此新建账户

```text
当前主歌正在播放 → 预览 ownsPause → 主歌临时暂停
永久 LOSS 前认领有效归属 → 撤销语音 → 原补偿账户等待对端安静
静默满足原门禁 → 有限申请焦点 → 仅恢复仍有效的主歌意图
```

服务级红测使用真实 SplayerPlaybackService、ExoPlayer 和系统焦点影子边界：105 项中 3 项失败，分别为有效预览后的两分钟等待恢复、旧重复 LOSS 保留账户和等待、重复预览不续充三次预算
其余 102 项通过，原主歌预暂停及手动/硬中断撤销回归均未出现新补偿
修后 JVM 全集 440 项全部通过，新增回归同时确认账户建立后的手动暂停/停止/换歌立即撤销、旧重复 LOSS 不替换等待、成功恢复和后续预览永久 LOSS 不续充三次申请额度
`pnpm typecheck`、`pnpm android:build`、`pnpm lint` 与 `git diff --check` 均通过
Markdown 的 Prettier 检查通过；仓库 Prettier 无 Kotlin 解析器，Kotlin 改动沿用已有格式并通过原生编译与完整 JVM 验证

```sh
bash gradlew :app:testDebugUnitTest --tests com.splayer.next.plugins.FocusRecoveryServiceTest --max-workers=2 --no-daemon --console=plain
bash gradlew :app:testDebugUnitTest --max-workers=2 --no-daemon --console=plain
pnpm typecheck
pnpm android:build
pnpm lint
```

本次最终修正的设备 PCM 与真实 120 秒恢复、视频回归由集中 QA 换最终包后复测，旧包的 experimental 失败保留为改前证据，不能作为修后通过依据

### DUCK期间结束预览后的GAIN恢复

集中 QA 在真实主歌播放、语音与外部 DUCK 交接中发现另一独立遗漏：语音在 DUCK 期间自然结束，GAIN 后 15 秒主歌仍暂停且 PCM 未恢复
有效预览已被消费，但 `endPreview` 只返回 HELD 下的立即恢复结果，没有保留等待归属，GAIN 因输出压制为 NONE 只恢复音量

修正仅在同媒体项、意图和策略的有效 `ownsPause` 预览请求恢复、当前 DUCK 且无其他压制/硬中断时留下 FOCUS 压制
主歌仍不能在 DUCK 中起播，真实 GAIN 沿原统一策略恢复；不创建焦点请求、轮询或补偿账户
原歌预暂停、拒绝恢复、错媒体/token、手动取消以及临时失焦/硬中断均不能绕过原权限

策略与服务级红测 119 项中 2 项失败：有效预览 DUCK 结束未留下 FOCUS 等待、真实 GAIN 后主歌未恢复
修后 JVM 全集 446 项全部通过，新增 6 项策略/服务回归覆盖有效等待与真实 GAIN 恢复、预暂停/拒绝恢复/错媒体/token不制造等待、手动暂停/停止/换歌撤销、临时LOSS和硬中断压制，以及不新增焦点申请或预算
`pnpm typecheck`、`pnpm android:build`、`pnpm lint`、Markdown Prettier 和 `git diff --check` 通过；Kotlin 仍沿用仓库格式并通过原生编译
临时工具同时补上 duck/prepare-duck 的主歌实际 PCM 恢复断言，旧 `fixed-focus-duck` 证据重算为 fail，原始报告保留，不能只以语音压低播放判通过

```sh
bash gradlew :app:testDebugUnitTest --tests com.splayer.next.plugins.PlaybackPreviewPolicyTest --tests com.splayer.next.plugins.FocusRecoveryServiceTest --max-workers=2 --no-daemon --console=plain
bash gradlew :app:testDebugUnitTest --max-workers=2 --no-daemon --console=plain
```

集中 QA 已报告前一修正 `4f363d30` 的真实实验模式恢复通过：外部 MEDIA 120 秒后约 3 秒恢复，实际补偿申请一次
本次 DUCK 修正的最终包声音验证仍由集中 QA 独立执行，不能以此前包或状态日志当作本次修后声音证据

## Merge Danger

影响范围为语音评论 UI、主播放的可撤销临时压制及独立 Android 语音解码器
原生桥、播放策略与语音 UI 必须一并交付或回退，不能仅发布 JS 语音模块
回退 #42 的独立提交即可保留 #41 的普通富评论浏览
发布前需确认 system 永久 LOSS 不抢回焦点、coexist 不绕过硬中断、experimental 预算保持，以及通知栏恢复无双播
