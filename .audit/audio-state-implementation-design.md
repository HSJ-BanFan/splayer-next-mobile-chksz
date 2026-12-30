# Android 音频策略实施草图

基线 f662925e06f5fe73a307ef88a98d36853e78eba4，按主人接受的 design.md 实施，设备操作由 root 负责

## 选择

比较扁平枚举和分层 owner。扁平枚举会将策略、意图、焦点和硬原因相乘；选择 AudioPolicyStateMachine 单一 owner，服务提交事件、执行效果，ExoPlayer 保持引擎事实来源

- PlaybackIntent(desiredPlay, generation) 由 owner 持有，明确命令和媒体更替更新代次
- AudioFocusMode 和 policyGeneration 由 owner 持有，切换仅作废策略任务，不作废有效系统请求
- FocusAuthority 为 UNREQUESTED、HELD、TRANSIENT、DUCKED、LOST、DENIED；FOCUS_LOSS 后回调代次由原 tracker 作废
- OutputSuppression 为 NONE、FOCUS、HARD；hardInterruptions 是通话模式、录音、闹钟原因集合，解除一个原因不能清掉其余原因
- permission 由意图、权限、压制和硬原因共同计算，共存可无焦点输出，用户暂停和硬中断总是优先
- Event 包括 IntentChanged、PolicyChanged、FocusGranted、FocusDucked、FocusLost、FocusRequestResult、FocusAbandoned、HardObserved、HardReleased、ClearObservation、AuthorizeManualPlayback
- transition(event) -> effects，效果包括 PAUSE、RESUME、RESTORE_VOLUME、WATCH；服务集中执行效果，不复制可变焦点布尔状态

## 任务与边界

FocusCompensation 保存 intent + policyGeneration，保留 30 秒截止、2 秒连续静默、最多三次实际请求。观察与收尾任务也捕获两份归属。网络错误仍保存独立 ErrorRecoveryOwner，但起播必须通过统一 permission。硬原因查询复用原有观察调用，不添加仅为日志而存在的 AudioManager 查询

先运行完整 JVM 基线，再补服务可观察行为 pin，覆盖正常播放/临时/duck/永久/硬中断期间切换、暂停/停止与 GAIN/网络/任务交错、多硬原因和旧请求。移除旧字段反射，检查系统 request 计数、Exo playWhenReady/volume 和回调

## 有意保留的产品限制

长视频超过补偿窗口无法自动恢复；对端缓冲静默可能触发误抢。此重构不宣称全局修复 #32，不改变冷启动自动播放与明确播放授权，也不打开 Exo 自动焦点

## 进度

草图已实施，基线加四组 pin 384/384、服务 86/86 通过；冻结候选 385/385、服务 87/87 通过。增加独立硬门禁回归后最终 386/386、服务 88/88 通过，APK 业务行为没有变化

2026-12-30 root 接受本草图，确认 FocusAuthority、OutputSuppression、硬原因集合、owner 意图与任务双重归属；要求真实 transition 返回统一执行的 effects，ClearObservation 和手动 Play 均不越过硬中断

实现取舍：PolicyChanged 返回取消补偿、取消观察与必要暂停效果；IntentChanged 返回任务取消效果。申请入口导出 FocusAcquisition 与 mayRequestFocus，Android binder 执行留在服务。intent 保留 Volatile 供系统网络回调读取；其余变更在服务线程进行

发现基线实际缺陷：录音在明确 Play 之前已活跃时，旧服务先起播再因 LOSS 暂停，旧服务测试因此累计两次起播。按 root 明确要求的手动 Play 硬门禁，新实现先观察并暂停，GAIN 后只起播一次。原 pin XML 已保存在 build/baseline-results；此项单列为硬门禁修正，不宣称所有行为完全等价

root 后续明确授权此修正并要求独立 red 证明。manualPlaybackWhileRecordingNeverStartsOutput 在 f662925 固定业务源码上失败，断言“明确播放不能越过已活跃录音”；同测试在最终源码通过。基线源码和测试用独立 Gradle sourceSets/buildDirectory 运行，原始录音测试保留在 c864c6a2 基线 pin 提交和 baseline-results XML

4aaf0f19 包含 owner 重构、全部调用方迁移和明确硬输出修正，未额外拆开业务修正提交，因为统一播放许可是已接受状态机不变量，拆开会制造临时旁路。测试先提交 c864c6a2，可审阅原始行为。root 独立 review 无运行时回归，唯一 P3 枚举 KDoc 已按授权更正；未增加新审查轮次

所有运行证据位于 D:/99_Temp/issue32-audio-state-machine-20261230/build。首次完整 TS Node 71/71、Web 1976/1978，两个未改测试的 5000ms import 超时；相同文件在候选和隔离 f662925 基线限制两个 worker 后均 7/7 通过，原超时设置未变。最终全 Web 复验结果见 full-ts-web-recheck.log

最终交付依次完成格式化、diff check、typecheck、ESLint、web build、cap copy、完整 JVM 与隔离 x86_64/arm64 APK。后续文档与注释修改后按 root 要求重建带最终 commit 的 web/APK 并比较 DEX，设备测试由 root 执行，不宣称全局修复 #32
