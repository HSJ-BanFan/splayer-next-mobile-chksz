# Android 播放桥与原生播放器

本文档描述 SPlayer-Next Android 版「播放桥 + 原生播放器插件 + 播放器界面移动适配」这一层的实现：

在没有 Electron 主进程、没有 Node 环境的 WebView 里，渲染层如何继续用桌面版的 `window.api.player` /
`window.api.nowPlaying` 契约驱动 Media3 ExoPlayer 播放，以及播放器界面在手机上的布局取舍。

相关代码：

- `src/platform/android/adapters/playback.ts` —— `createPlayerApi` / `createNowPlayingApi` /
  `createAutomixApi` / `createMotionCoverApi` 四个工厂
- `src/platform/android/plugins/player.ts` —— 已冻结的原生播放器契约，只读
- `src/core/player/index.ts` —— 渲染层播放编排，Android 只加了一处早退保护
- `src/components/player/**` —— 播放条、全屏播放页、队列抽屉、歌词与封面
- `android/app/src/main/java/com/splayer/next/plugins/SplayerPlayerPlugin.kt` —— 原生播放插件与服务

## 总体结构

```
PlayerBar / 全屏播放页
  → src/core/player（loadToken / trackToken 竞态、队列真值、切歌裁决）
  → window.api.player（Android 适配器）
  → playerPlugin（Capacitor JSBridge，SplayerPlayer）
  → SplayerPlayerPlugin（参数校验、事件转发）
  → SplayerPlaybackService（MediaSessionService + ExoPlayer + MediaSession）
  → 事件 stateChanged / position / ended / error / fftData / command
  → 适配器按 token 过滤后投影成 PlayerEvent
  → handleEvent（src/core/player/events.ts）写 status store 与播放时间源
```

播放实体必须活在服务里：WebView 退到后台、Activity 被回收后音频要继续播放，
通知栏与锁屏控制也要继续可用。因此插件不持有 ExoPlayer，只通过同进程的
`SplayerPlayerBridge` 拿到服务实例，命令与事件都在主线程上转发。

## PlayerApi 映射

桌面版的 30 个方法在这里全部有实现，形状与 `shared/types/player.ts` 完全一致：

| 方法                                                                                                    | Android 实现                                                                                                    |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `load(source, options)`                                                                                 | `playerPlugin.load`，本地路径先经 `convertFileSrc` 转成 WebView 可读地址再还原成本地 URI                        |
| `play` / `pause` / `stop`                                                                               | 直通；`stop` 会递增本地 generation，让旧曲的迟到事件被丢弃                                                      |
| `seek(positionMs)`                                                                                      | 直通，负值收敛到 0                                                                                              |
| `setVolume` / `setSpeed`                                                                                | 直通，ExoPlayer 变速默认保音调                                                                                  |
| `getStatus()`                                                                                           | `playerPlugin.getStatus` 轮询，同时由 `stateChanged` 事件推送，位置事件约 5Hz                                   |
| `getStreamInfo()`                                                                                       | `NativeLoadResult`（格式、采样率）+ `extractMetadata`（位深、码率）+ 曲目质量兜底                               |
| `getCoverRaw()`                                                                                         | `extractMetadata` 的 `coverPath` → `convertFileSrc` → `fetch` → `data:image/jpeg;base64,...`，拿不到返回 `null` |
| `readLyricFile(path)`                                                                                   | 远程地址走 `httpPlugin.request`，本地文件走 `fetch(convertFileSrc(path))`                                       |
| `setEqualizerEnabled` / `setEqualizerBands` / `setPreampGain`                                           | 合并进本地均衡器状态后整组 `setEqualizer` 下发                                                                  |
| `setFftEnabled` / `getFftData`                                                                          | 直通；`fftData` 事件透传并缓存最近一帧供 `getFftData` 读取                                                      |
| `getOutputDevices` / `getDefaultDeviceName` / `getSelectedDeviceName`                                   | 返回单设备「系统输出」                                                                                          |
| `setOutputDevice` / `setPauseOnDeviceSwitch` / `reinit` / `setFadeDuration` / `setNormalizationEnabled` | 记录或空实现，保持 Promise 语义并返回成功                                                                       |
| `setPitch` / `setPitchSync`                                                                             | ExoPlayer 不支持独立变调，`setPitch` 非 0 返回失败；`setPitchSync` 恒为成功                                     |
| `syncPlayMode` / `syncQueueIndex` / `syncLikeState`                                                     | 只记录，用于通知栏的上一首/下一首与收藏状态                                                                     |
| `dispatch` / `respondQueue` / `respondSeek`                                                             | 无主进程可仲裁，记录后立即返回；队列真值在渲染层                                                                |
| `prepareNext` / `cancelPrepared` / `transitionPrepared`                                                 | 见下一节                                                                                                        |
| `onEvent(cb)`                                                                                           | 本地订阅集合，适配器把原生事件投影成 `PlayerEvent` 后分发                                                       |

秒与毫秒的单位差异与桌面一致：原生侧一律毫秒，渲染层不做二次换算（桌面 `toMs()` 的存在只是因为
Rust 引擎内部用秒）。

## 事件竞态

桌面版的防竞态靠主进程的 `load_token`，Android 版把它搬到渲染层适配器：

- 每次 `load` 递增 `generation`，用 `String(generation)` 作为 `NativeLoadOptions.token`
- 原生事件（`stateChanged` / `position` / `ended` / `error`）都带回自己的 `token`
- 适配器收到事件后与 `activeToken` 比对，不一致直接丢弃
- `load` 返回时若 token 已被更新，返回 `{ success: false, error: LOAD_SUPERSEDED }`，
  与桌面「新载入顶掉旧载入」的语义一致
- `error` 事件额外携带 `httpStatus`，适配器据此区分鉴权失败（401/403）与网络故障
- `stop()` 也递增 generation：停止后旧曲的 `position` / `ended` 不会再推进界面

`src/core/player` 侧原有的 `loadToken` / `trackToken` / `pendingLoad` 机制完全保留，
两层令牌互不干扰：适配器令牌管「原生事件是否属于当前载入」，
core 令牌管「异步返回是否还属于当前用户操作」。

## 队列真值与切歌

Android 没有主进程，队列、播放模式、切歌裁决全部留在渲染层 `src/core/player`，
`src/stores/queue.ts` 是唯一真值。适配器里的 `syncPlayMode` / `syncQueueIndex` /
`syncLikeState` 只是把状态记下来喂给通知栏。

预载与交接退化为「记录 pending → 直接 load」：

- `prepareNext(id, source)` 记录 `{ id, source }`，并明确返回 `{ ready: false }`
- `transitionPrepared(id, source, ...)` 命中记录时执行一次真实 `load`，未命中返回
  `{ success: false, error: PLAYBACK_FAILED }`
- `cancelPrepared(id)` 命中即清除

为什么 `prepareNext` 不返回 `ready: true`：渲染层的 `trySmartTransition` 会在曲尾前
5–9 秒（`TRANSITION_LOOKAHEAD_MS`）就调用 `transitionPrepared`，而 Android 侧没有原生
PCM 备用槽位也没有交叉淡入，`transitionPrepared` 只能立即切歌，返回 `ready: true`
会让当前曲目被提前 1–9 秒切断。因此 Android 一律走「曲尾自然切歌」。

`src/core/player/index.ts` 的 `trySmartTransition` 里加了一处早退：
`if (platform === "android") return;`。它是唯一一处 core 改动，作用是即使将来适配器
误报 `ready: true`，也不会出现提前切断。

原生通知栏 / 锁屏 / 蓝牙的「上一首、下一首、收藏」回到渲染层：
插件把标准播放指令（`onPlayerCommandRequest` 里的 `COMMAND_SEEK_TO_NEXT*` /
`COMMAND_SEEK_TO_PREVIOUS*`）和外部控制器的自定义指令（`ACTION_NEXT` / `ACTION_PREVIOUS` /
`ACTION_TOGGLE_LIKE`）都转成 `command` 事件（`{ type: "next" | "prev" | "toggleLike" }`），
适配器投影成对应的 `PlayerEvent`，由 `handleEvent` 调用 core 的 `nextTrack` /
`prevTrack` / 收藏逻辑。

播放列表里始终只有当前这一首，所以这些指令必须被拦截并返回失败，
否则 ExoPlayer 会自己空转（甚至把媒体项清空），而渲染层的队列不会前进。
播放与暂停不需要这条通道，MediaSession 自己就能处理，状态变化由 `stateChanged` 事件回推。

## nowPlaying 与通知栏

`NowPlayingApi` 在 Android 上同时承担两件事：

- `update(payload)` 把当前曲目、时长、上一首/下一首、收藏状态转成
  `playerPlugin.updateNowPlaying`，原生侧写进 Media3 的通知栏元数据
- 歌词偏移 `setLyricOffset` / `onLyricOffsetChange` 必须有真实实现，
  否则全屏歌词页的偏移调节没有回推，界面会「按了不动」
  （偏移持久化在 localStorage，键 `splayer:lyric-offsets`，上限 200 条）

`requestSnapshot()` 返回最近一次 `update` 的内容加本地播放状态，
`onTrackChange` / `onLyricChange` / `onPositionSync` 在无桌面窗口的场景下是空订阅，
但仍然返回退订函数以维持契约。

通知栏元数据的刷新方式：Media3 的通知栏直接读「当前媒体项」的元数据，
所以 `updateNowPlaying` 会替换当前媒体项并在替换后回到原播放位置。
载入时媒体项元数据先置空，避免通知栏短暂显示上一首的曲名。

## 原生实现要点

- `SplayerPlaybackService : MediaSessionService` 持有 `ExoPlayer` 与 `MediaSession`，
  播放开始时由 Media3 自动提升为前台服务，通知栏与锁屏控制由 Media3 生成
- 音频焦点由 `SplayerPlaybackService` 自管：`setAudioAttributes(attributes, false)` 关闭 ExoPlayer 自管，
  `setHandleAudioBecomingNoisy(true)` 处理拔耳机；默认模式短暂丢失后留在焦点栈里等系统递回 `GAIN`，
  永久丢失（视频应用请求 `AUDIOFOCUS_GAIN` 后请求会被移出焦点栈）则监听 `AudioPlaybackConfiguration`
  播放活动，等对方停声或用户回到前台后重新申请焦点并自动续播；另提供唤醒后可以取消的设置项切换共存模式，
  细节见下一节
- 位置事件由服务内的 `Runnable` 每 200ms 推一次（5Hz），只在 `isPlaying` 时运行
- FFT：`Visualizer` 绑定播放会话 id，取波形做「抽样 DFT」，输出 64 段归一化到 0..1；
  单声道数据同时填 `ldata` / `rdata`，渲染层按索引读取，缺失索引按 0 处理
- 均衡器：`android.media.audiofx.Equalizer` 的 10 段 `setBandLevel`；
  前置增益没有对应环节，用 `LoudnessEnhancer` 近似
- 音频特效必须可失败：`Equalizer` / `LoudnessEnhancer` / `Visualizer` 在会话未激活、
  输出换路或效果被系统剥离时会抛 `RuntimeException: AudioEffect: set/get parameter error`
  （实测在主线程直接 FATAL，进程崩溃后音频停止、通知栏冻结在旧进度）。因此
  `applyEqualizer` 与 `setFftEnabled` 全部包在 `runCatching` 里，失败只记
  `SplayerPlaybackService` 日志并释放旧效果器；`releaseEqualizer` 会把
  `equalizerSessionId` 重置为 `C.AUDIO_SESSION_ID_UNSET`，下一次 `setEqualizer`
  到来时按新会话重建
- 元数据：`MediaMetadataRetriever` 读内嵌标题/艺术家/专辑/时长/码率/采样率/位深与内嵌封面；
  采样率与位深需要 Android 12+，低版本返回 0
- 封面落盘：`cacheDir/covers/<sha256 前 32 位>.jpg`，目录上限 400 个文件，
  超出后按修改时间清理最旧的
- 载入等待：`prepare()` 之后要等 `STATE_READY` 才 resolve，超时 15s 按失败返回，
  避免渲染层一直挂在 `loading`

## 音频焦点与共存模式

Android 设置分类「播放与音频共存」提供单选设置「音频共存策略」，键为
`system.player.androidAudioMode`，写入共享配置默认值 `resume`：

- `resume`（默认）：其他应用抢占或打断后暂停，结束后自动续播
- `coexist`（实验性）：尽量与其他应用同时播放，仍受系统策略与 ROM 限制

设置同步由 `src/platform/android/audio-mode.ts` 在配置加载完成后开始监听，并随设置变化调用
`SplayerPlayer.setAudioMode`。原生侧写入 `SplayerPlayerBridge.audioMode` 与偏好
`splayer_audio_focus`（不绑定播放服务，避免为存模式拉起前台通知）；服务存活时立即处理播放中切换，
服务被系统重启时在 `onCreate` 先读回偏好。

### 反应类型

焦点请求保留 `setWillPauseWhenDucked(true)`，让系统把 duck 请求交给服务监听器而不是自动压音量；
服务收到后选择压低自身输出，而不是一律暂停：

- **允许 duck 的短暂提示**（`AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK`）：只把 SPlayer 自身输出压到 20%，
  不改系统媒体音量，保持播放与进度；收到 `AUDIOFOCUS_GAIN` 后恢复用户音量。对方不归还焦点时靠观察任务兜底，
  连续安静 700ms 后恢复音量
- **不允许 duck 的中断**（`AUDIOFOCUS_LOSS_TRANSIENT` / `AUDIOFOCUS_LOSS`）：来电、录音、闹钟等先暂停，
  保存用户播放意图，收到当前请求的 `GAIN` 后自动续播；短暂丢失留在焦点栈等 `GAIN`，永久丢失
  （其他媒体应用以 `GAIN` 抢占）会作废旧请求代次，拒绝其迟到的 `GAIN` / `LOSS`，
  此时通过 `AudioPlaybackCallback` 与巡检观察活跃播放配置：
  先等自身音频轨停稳 400ms，观察到对方发声后再等其连续安静（前台 200ms / 后台 700ms），
  然后重新申请焦点并续播
- 短暂丢失已观察到对方发声但没等到 `GAIN` 时，使用后台 1.5s 静默去抖；
  始终未观察到对方发声时，现有后台兜底分别等待永久丢失 4s、短暂丢失 6s 的连续静默。
  静默可能来自视频缓冲，普通焦点申请成功也可能已经抢占对端，所以这条兜底不保证识别视频是否真正结束
- 用户切回应用（`MainActivity.onResume`）会补一次检查，
  永久丢失后按前台 200ms 去抖恢复；切回后台恢复后台去抖时长
- 用户主动暂停、停止或替换媒体时撤销旧恢复任务；显式播放建立新的播放意图，焦点暂停保留当前意图

### 恢复意图与取消边界

- 服务保存单一播放意图及其代次，实际 Exo 播放、缓冲和内部暂停状态不能重新创建已取消的意图
- 焦点巡检、静默收尾和网络恢复绑定当前意图与媒体上下文；暂停后再播放、替换同名媒体项或销毁服务，
  旧任务也不能操作后来的一轮播放。物理音频焦点请求继续使用独立的代次校验
- 应用与 MediaSession 的播放、暂停和停止进入相同服务命令；播放器已经暂停时，系统暂停／停止仍取消待恢复任务
- 网络恢复遵守当前焦点与旁路硬中断状态，不能因为网络可用就绕过视频打断重新开播
- 渲染层确认接管当前播放错误后，原生网络恢复和跳曲兜底一起退出，等待渲染层重新载入
- 拔耳机等系统取消事件撤销播放意图；普通缓冲和焦点内部暂停保留意图。取消恢复任务不停止后续系统网络监听

### 共存模式（`coexist`）

公开音频 API 的焦点回调只给出丢失类型，不提供「谁拿走了焦点」；活跃播放配置也不暴露归属与状态，
因此共存模式按以下边界实现：

- 起播时若已有其他音频（`isMusicActive` 或闹钟用途活跃配置）就不申请焦点，直接同时播放并登记掉出焦点栈；
  没有其他音频时仍申请焦点，以便继续接收来电、录音、闹钟与短暂提示的焦点事件
- 持有焦点期间收到其他媒体应用的永久 `LOSS`：不暂停，继续播放并等待拿回焦点。掉出焦点栈后，
  通过 `AudioPlaybackCallback` 与 500ms 巡检观察活跃播放配置；公开 API 拿不到配置归属，
  SPlayer 播放时自身固定贡献一条配置，配置数大于 1 时视为还有其他播放器，属于尽力识别。
  观察到对方发声后等其连续安静（前台 200ms / 后台 700ms）再重新申请焦点，播放不中断
- 掉出焦点栈的空窗期没有焦点回调，只能尽力旁路识别：`AudioManager.mode` 为通话/通信/响铃、
  存在非自身录音（按 `AudioRecordingConfiguration.clientAudioSessionId` 排除自身听歌识曲采集会话）、
  活跃播放配置含 `USAGE_ALARM`；命中后先暂停，条件解除并连续安静 700ms 后恢复播放。
  不同 ROM 对活跃录音与播放配置的可见性不同，识别不到时按未发生处理
- 空窗期的短暂提示 duck 没有可靠公开信号，不额外承诺；主动抢回焦点才能继续监听，但会破坏共存
- Android 12+ 与厂商策略仍可能在应用不占焦点时淡化、静音或暂停 SPlayer，共存只是尽力而为

### 播放中切换模式

切换本身不改变当前播放/暂停，也不改变手动暂停的最高优先级：

- `resume` → `coexist`：正在播放就继续播，只改后续对媒体永久失去焦点的反应；若当前正因媒体永久抢占
  暂停等待续播，切到共存会结束这次等待并保持暂停，不自动开播
- `coexist` → `resume`：立即按默认模式处理。正在叠音时若活跃播放配置显示还有其他播放器，先暂停并进入等待，
  对方安静后申请焦点续播，不主动抢焦点；已掉出焦点栈且当前安静则申请焦点，失败同样暂停等待；
  提示 duck、旁路暂停与硬中断等待状态保持各自的恢复路径
- 窄屏设置项归属 `android` 分类的 `androidPlayback` 段；桌面端不显示该设置，默认值为 `resume` 保持原行为

验证：

- Kotlin 单测 `FocusRecoveryTest`、`AudioFocusPolicyTest`，以及运行实际服务、ExoPlayer 与 MediaSession 的 `FocusRecoveryServiceTest`
- 渲染层单测 `audio-mode.spec.ts`、`src/i18n/index.spec.ts`
- 真机需分别覆盖 B 站/抖音真实播放、来电、录音、闹钟、拔耳机、Android 12+ 机型与模拟器不作为共存结论

## 界面移动适配

原则是尽量复用桌面组件，只在窄屏（`useResponsiveLayout` 的 `isCompact`，≤1023.98px）与
能力判断（`can("windowControls")`、`can("desktopLyric")`、`can("automix")`）下切换形态，
不把 `platform === "android"` 散落到组件里。

- 播放条（`PlayerBar.vue`）：紧凑布局下按钮抬到 40px 触摸目标，左右内边距收窄
- 全屏播放页（`FullPlayer/index.vue`）：紧凑布局支持从顶部 96px 内下滑关闭，
  位移超过 96px 或速度超过 0.6 触发收起，否则回弹
- 队列：窄屏改成底部抽屉（`QueuePanel.vue` 用 `Teleport` + 72vh 面板 + 把手下滑关闭），
  宽屏仍是原来的右侧列；列表本体抽到 `QueueList.vue`，紧凑时删除按钮常驻且 44px
- 顶栏（`PlayerTopBar.vue`）：没有窗口管理器，全屏与窗口按钮按 `can("windowControls")` 隐藏，
  并留出 `env(safe-area-inset-top)`
- 布局（`ClassicLayout` / `FullCoverLayout` / `FullLyricLayout` / `AppleLayout`）：
  窄屏改成竖排（封面在上、歌词在下），队列列隐藏交给抽屉，
  内容区上下边界改成 `calc(... + env(safe-area-inset-*))`
- 底部控制（`PlayerBottomBar.vue`）：高度与内边距吸收 `env(safe-area-inset-bottom)`，
  窄屏只保留收起与收藏，其余操作留给二级菜单
- 歌词（`PlayerLyric.vue`）：窄屏字号改成 `clamp(18px, <原字号>, 7vw)`，避免长句折行过多
- 封面（`PlayerCover.vue`）：尺寸由父级 class 决定，窄屏用 `min(52vw, 30vh)` 之类的视口相关值

触摸目标统一 ≥44px，safe-area 只通过 `env()` 生效，桌面端这些值恒为 0，行为不变。

## 需要工程侧补齐的配置

`android/**` 不在本分区可改范围，以下内容需要 lead 补到工程里。

`android/app/build.gradle` 依赖（当前工程已具备）：

```gradle
implementation "androidx.media3:media3-exoplayer:${rootProject.ext.media3Version}"
implementation "androidx.media3:media3-session:${rootProject.ext.media3Version}"
implementation "androidx.media3:media3-datasource-okhttp:${rootProject.ext.media3Version}"
implementation "com.squareup.okhttp3:okhttp:${rootProject.ext.okhttpVersion}"
```

`media3Version = 1.11.1`、`okhttpVersion = 5.5.1`，定义在 `android/variables.gradle`。
`media3-common`、`media3-datasource` 由上述坐标传递引入；`ListenableFuture` 来自
`media3-session` 自带的 Guava 依赖，不需要额外声明。

`AndroidManifest.xml` 增补：

```xml
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />

<service
    android:name="com.splayer.next.plugins.SplayerPlaybackService"
    android:exported="false"
    android:foregroundServiceType="mediaPlayback">
    <intent-filter>
        <action android:name="androidx.media3.session.MediaSessionService" />
    </intent-filter>
</service>
```

`MainActivity.java` 注册插件：

```java
registerPlugin(com.splayer.next.plugins.SplayerPlayerPlugin.class);
```

Android 13+ 的通知栏需要 `POST_NOTIFICATIONS` 运行时授权，未授权时播放正常但通知栏不出现，
建议在首次播放前用 Capacitor 的权限接口申请。

## 已知限制

- 不支持交叉淡入与自动混音：`automix` 适配器保持合法 stub，`getStatus` 返回
  `state: "missing"` 并带三个 `unsupported` 子模型
- 不支持独立变调（`setPitch` 非 0 返回失败），变速保音调（`setPitchSync` 恒成功）
- 内嵌歌词暂未解析：`MediaMetadataRetriever` 不暴露 USLT/内嵌 LRC，`extractMetadata`
  的 `lyrics` 恒为空串，歌词走在线或外挂文件
- 远程音源不做元数据提取（需要整段探测），封面与内嵌信息由流媒体分区的协议侧负责
- 输出设备切换、独占模式、淡入淡出时长、响度归一化在 Android 上都是空实现，
  仅保持接口语义
- 通知栏的「上一首/下一首」按钮依赖自定义会话指令，Media3 版本升级时需要回归验证

## 服务绑定

Media3 的 `MediaSessionService` 只对带 `SERVICE_INTERFACE` action 的 intent 返回 binder。
`SplayerPlayerPlugin.ensureBound()` 因此必须写成
`Intent(context, SplayerPlaybackService::class.java).setAction(MediaSessionService.SERVICE_INTERFACE)`；
早期版本漏了这个 action，`onBind` 返回空 binder，`onServiceConnected` 永不回调，排队命令留在
`pending` 里，渲染层的 `player.setVolume` Promise 永远悬空 —— 表现为启动卡在 mount 阶段。

兜底三件套：`onNullBinding` 里按失败处理、`SERVICE_BIND_TIMEOUT_MS`（3s）看门狗拒绝排队命令、
插件销毁时 `failPending()` 让所有等待中的调用以错误结束。

## 验证

```bash
cd 'D:\Project\App\SPlayer-Next-Mobile'
corepack pnpm typecheck:web > typecheck-playback.log 2>&1; "exit=$LASTEXITCODE"
```

Kotlin 部分用本机已装的 SDK 编译（JDK 21 + Gradle 9.8.2）：

```bash
$env:JAVA_HOME='C:\Program Files\Java\jdk-21.0.11'
$env:ANDROID_HOME='D:\Soft\.build\android-sdk'
& 'D:\Soft\.build\gradle-9.8.2\bin\gradle.bat' -p android :app:assembleDebug --console=plain
```

`gradlew` 在本机会卡在下载 Gradle 发行版（`Connect timed out`），所以直连本地安装的 Gradle。

## 后台保活与生命周期

音频跑在 `SplayerPlaybackService` 里，但**播放编排在渲染层**：自动下一曲、通知栏歌词推送、
收藏写回、桌面歌词文本都由页面驱动。所以后台真正要守的不是「音频别停」（服务已经保证了），
而是「页面渲染进程别死」。

- **前台服务状态**：播放开始时 Media3 把 `SplayerPlaybackService` 提升为前台服务
  （Manifest 里 `foregroundServiceType="mediaPlayback"`，通知走 `DefaultMediaNotificationProvider`），
  进程因此不进 cached 分组，不会被 App Freezer 冻结，MediaSession 的按键、`onCustomCommand`
  在后台照常工作。暂停后服务仍是前台，只有 `onTaskRemoved` 且未在播放时才 `stopSelf()`。
- **WebView 暂停策略**：Capacitor 的 `BridgeActivity.onPause` 只把生命周期转给插件
  （`node_modules/@capacitor/android/.../Bridge.java` 的 `onPause()` 遍历 `handleOnPause()`），
  不调用 `WebView.onPause()` 或 `pauseTimers()`，所以切后台后页面 JS 仍在执行。
  但 Chromium 对不可见页面会限流定时器（`setTimeout` / `setInterval` 最低间隔约 1s），
  因此后台链路一律挂在原生主动下发的事件上，不用 RAF：位置 5Hz（`position`，同时驱动
  `useNotificationLyric` 的歌词行推进）、`ended`、`trackAdvanced`、`command`。
- **渲染进程回收策略**：`MainActivity.attachRendererKeepAlive()` 订阅 `RendererKeepAlive`，
  **会话还在**就调用 `WebView.setRendererPriorityPolicy(RENDERER_PRIORITY_IMPORTANT, false)`
  （不放弃不可见的渲染进程）。判据是播放器状态而不是「是否正在出声」：
  服务的 `onPlaybackStateChanged(state)` 把 `sessionAlive = state != Player.STATE_IDLE`
  与状态名转给 `RendererKeepAlive.update(...)`，因此**暂停、缓冲、单曲播完（`ENDED`）期间都保活**，
  只有会话真正结束（显式 `stop()` 后回到 `IDLE`，或服务 `onDestroy`）才复位为 `waived=true`
  （内存优先，先杀界面）。Activity `onDestroy` 注销监听。
  之所以把暂停也算进来：暂停后退后台同样会被系统回收，用户回前台看到的还是整页重载 + 悬浮歌词被关。
- **为什么不加「空闲即停服务」的收尾**：Media3 的 `MediaSessionService` 不会因 `STATE_IDLE` 自动
  `stopSelf()`，但本服务的两个真正退场路径已经覆盖——`onTaskRemoved` 且未在播放时 `stopSelf()`、
  进程被回收后系统以空 intent 重启时 `stopSelf()`。插件对服务持 `BIND_AUTO_CREATE` 绑定
  （`SplayerPlayerPlugin.ensureBound()`，仅在 `handleOnDestroy()` 里 unbind），绑定期间 `stopSelf()`
  既不会销毁服务，还会让下一次 `startForeground` 的通知生命周期变得不确定，所以不在 `stop()` 里加
  `stopSelf()`；界面真正退场时绑定消失，服务随之销毁。
- **兜底**：渲染进程仍可能因崩溃或极端内存压力被回收，此时 `onRenderProcessGone` 返回 true
  让进程活着、音频继续；回到前台 `rebuildRenderer()` 重建页面，`restoreLastTrack()` 里
  `player.adoptNativeSession()` 接管仍在播放的原生会话（`state=playing` 时不重新 `load`）。
- **桌面歌词浮窗**：`SplayerLyricOverlayPlugin.handleOnDestroy()` 会 `release()` 原生浮窗，
  所以渲染进程死一次、页面重建一次，浮窗就被关一次——这是必须不让会话期间的渲染进程被回收的第二个理由。
- **配置变化**：`MainActivity` 的 `configChanges` 已含
  `orientation|screenSize|uiMode|density|fontScale|locale|...`，系统字体大小调整也不会重建 Activity。

### 后台保活验证方法

```bash
adb logcat -c
adb logcat -s SplayerKeepalive   # 会话进出时各出现一次「渲染进程保活 sessionAlive=true/false state=READY/IDLE」
adb shell dumpsys activity services com.splayer.next | grep -E "isForeground|foregroundId"
adb shell "ps -A | grep sandboxed_process"   # WebView 渲染进程
```

1. 播放中按 HOME 退后台，等 10 分钟以上（低内存机型更快），期间反复确认：
   渲染进程 pid 不变、通知栏歌词继续换行、曲终自动接下一首、通知栏「上一首/下一首/收藏」都生效。
2. 回到前台不应出现整页重载：界面、滚动位置与桌面歌词保持原样，logcat 里没有新一轮
   Capacitor 启动日志与 `adoptNativeSession` 调用。
3. 暂停后按 HOME 退后台，同样等 10 分钟再回前台，仍然**不应**重载、桌面歌词仍在
   （logcat 此前的最后一次是 `sessionAlive=true state=READY`，暂停不会让它变成 false）。
4. 显式停止播放（或播放结束且服务退场）后才出现 `sessionAlive=false`；此后允许系统回收渲染进程，
   回前台可能整页重载，但队列与播放位置由 `adoptNativeSession` 恢复。
5. 后台期间改系统字体大小再回前台，界面不应重建。
