# 语音评论与主播放恢复归属

## Summary

语音评论在主评论与楼中楼共用播放、暂停、拖动、时长、转写和失败重试控件
Android 使用服务内短生命周期 MediaPlayer，复用主播放器服务的焦点，避免 WebView Audio 另起焦点 client
语音不进入 ExoPlayer 歌曲队列、音源缓存、播放统计或流媒体 scrobble

预览暂停归属同时绑定核心 trackToken、intentRevision、预览 token，以及原生媒体项、PlaybackIntent 和策略代次
专用 beginPreview/endPreview 不调用用户 pause/play，不推进主播放意图，不取消或补充实验恢复预算
主歌原本暂停时不获得恢复许可，结束只释放语音权限
手动播放、暂停、停止、切歌、策略变化、永久 LOSS 或硬中断撤销归属，通知栏恢复先释放语音输出
临时 LOSS 保留语音意愿但压制输出，只有真实 GAIN 才恢复；共存模式不申请焦点
录音、音频模式与播放配置事件调用既有硬中断判定，无新增焦点轮询或恢复状态机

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
临时 fixture 在独立 .probe 下构建，使用真实 core、Android bridge 和语音工具，暴露主歌/语音操作与原生状态供集中 PCM 验证
设备声音、外部打断与内存样本由集中 QA 提供，本记录不将 JVM/状态日志作为实际声音证据

## Merge Danger

影响范围为语音评论 UI、主播放的可撤销临时压制及独立 Android 语音解码器
原生桥、播放策略与语音 UI 必须一并交付或回退，不能仅发布 JS 语音模块
回退 #42 的独立提交即可保留 #41 的普通富评论浏览
发布前需确认 system 永久 LOSS 不抢回焦点、coexist 不绕过硬中断、experimental 预算保持，以及通知栏恢复无双播
