# 通知栏媒体控制器与通知内歌词

本文记录 Android 侧媒体通知（Media3 `MediaSessionService`）与通知内歌词的实现、诊断过程与验证状态。阶段一（诊断 + 实现 + 静态校验）已完成，真机验证见文末清单。

## 一、诊断证据

设备 `emulator-5554`（Android 13 / SDK 33），已装调试包 `com.splayer.next`，APK 内 Media3 `1.11.1`。

### 1. 播放本身正常，会话与元数据都在

用自建音源触发播放（渲染层 `window.api.player.load(...)`）：

```
status = { state: "playing", position: 3377, duration: 45000 }
```

```
$ adb shell dumpsys media_session
Media button session is com.splayer.next/androidx.media3.session.id.
  active=true
  state=PlaybackState {state=3, position=7088, buffered position=45000, speed=1.0, actions=733995}
  metadata: size=5, description=通知栏探针, SPlayer 测试歌手, Probe Album
```

说明 MediaSession 已建立、播放器状态与 title/artist/album 通路均正常。

### 2. 但通知从未被创建，前台服务也从未启动

```
$ adb shell dumpsys activity services com.splayer.next
ServiceRecord{f510f29 u0 com.splayer.next/.plugins.SplayerPlaybackService}
  Bindings: IntentBindRecord{... CREATE}
  startForegroundCount=0
```

```
$ adb shell dumpsys notification --noredact
AppSettings: com.splayer.next (10174) importance=NONE userSet=false
Notification List: 仅 pkg=android id=55（系统开发者通知）
```

```
$ adb logcat -d --pid=<app pid> | grep MediaNtf
（无输出）
$ adb logcat -d --pid=<app pid> | grep ExoPlayerImpl
I/ExoPlayerImpl: Init fa6b65d [AndroidXMedia3/1.11.1]
```

把应用退到后台（`input keyevent KEYCODE_HOME`）后重复以上三项，结论不变：播放器仍在播、`startForegroundCount=0`、没有任何通知记录，连通道 `splayer_playback` 都不存在——通知不是被隐藏，而是从未 post。

### 3. 通知权限从未申请

```
$ adb shell dumpsys package com.splayer.next | grep POST_NOTIFICATIONS -A 3
android.permission.POST_NOTIFICATIONS: granted=false
```

## 二、根因

1. Media3 1.11 的媒体通知由 `MediaSessionService` 内部的 `MediaNotificationManager` 负责，**只有 `addSession(MediaSession)` 才会创建它**。原实现只在 `onCreate` 里手工 `MediaSession.Builder(...)` 并用 `onGetSession` 暴露给控制器，从未 `addSession`，因此通知管理器不存在：无通道、无通知、无前台服务。这是「没有通知」的第一根因。
2. Android 13 起缺 `POST_NOTIFICATIONS` 时媒体通知被静默丢弃，而工程内没有任何运行时申请代码，应用级通道重要性还是 `NONE`。
3. 未配置 `DefaultMediaNotificationProvider`：没有自定义 small icon、没有封面大图来源、通知正文无法承载歌词行。
4. `applyNowPlaying` 用 `replaceMediaItem` + `seekTo` 刷新元数据，若把歌词塞进 metadata 会以推送频率反复重建媒体项并打断进度，所以歌词必须走「只重绘通知文本」的通道。
5. 会话没有设置 BitmapLoader 时，`DefaultMediaNotificationProvider` 取不到任何位图（它只查 `mediaSession.getBitmapLoader()`），通知的 `largeIcon` 恒为 null——封面问题与 `artworkUri` 是否设置无关。

## 三、实现

### 1. 让通知管理器真正工作

`android/app/src/main/java/com/splayer/next/plugins/SplayerPlayerPlugin.kt`：

- `SplayerPlaybackService.onCreate()`（原 343 行附近，改造尾部）：先 `setMediaNotificationProvider(SplayerNotificationProvider(this) { notificationLyric })`，再 `addSession(mediaSession)`。`setMediaNotificationProvider` 在 1.11 是 `protected`，必须早于 `addSession`，否则管理器已用默认 provider 建好。
- `sessionCallback.onConnect(...)`（244 行）：在 `MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS` 基础上加入 `ACTION_PREVIOUS` / `ACTION_NEXT` / `ACTION_TOGGLE_LIKE` 三个会话指令，否则对应按钮会被 Media3 的显示约束过滤掉。
- `private fun buildMediaButtons(liked: Boolean): List<CommandButton>`（611 行）：上一首（`ICON_SKIP_BACK` + `SLOT_BACK`）、播放/暂停（`Player.COMMAND_PLAY_PAUSE` + `SLOT_CENTRAL`）、下一首（`ICON_SKIP_FORWARD` + `SLOT_FORWARD`）、收藏（`ICON_HEART_FILLED/UNFILLED` + `SLOT_OVERFLOW`）。四个按钮始终存在、不禁用：队列真值在渲染层，能否切歌由事件裁决。
- `applyNowPlaying(metadata: MediaMetadata, liked: Boolean)`（561 行）：新增第二个参数，替换媒体项后同步按钮的喜欢状态。

### 2. 通知样式与歌词正文

- 顶层 `private class SplayerNotificationProvider(context, lyricText: () -> String) : DefaultMediaNotificationProvider(...)`（851 行）：通道 id `splayer_playback`（独立通道，避免沿用被降级过的旧通道设置）、`init { setSmallIcon(R.drawable.ic_stat_music) }`。
- 覆写 `getNotificationContentTitle` 用媒体项标题；覆写 `getNotificationContentText` 把歌手与当前歌词行拼成 `歌手 · 歌词`，缺一项时用另一项，都没有时回落默认。
- 大图封面由 `MediaMetadata.artworkUri` 交给会话的 BitmapLoader 加载；`updateNowPlaying`（1110 行）里本地曲目用抽出的封面文件，在线曲目用渲染层给的本地缓存地址或远程 http 地址，经 `resolveUri()` 还原 Capacitor 的 `/_capacitor_file_` 前缀。

### 3. 封面大图加载器

Media3 1.11 的 `DefaultMediaNotificationProvider.createNotification` 只从 `mediaSession.getBitmapLoader()` 取图：`bitmapLoader` 为空时 `largeIcon` 永远是 null，与 `artworkUri` 指向什么无关；而 `MediaSession` 内部**不给默认 loader**（`SimpleBitmapLoader` 私有实例化且明确拒绝 `file://`）。因此新增：

- 文件级 `private class NotificationBitmapLoader(context, client: OkHttpClient) : BitmapLoader`（1311 行）：`http/https` 走 OkHttp 下载、`content` 走 `contentResolver.openInputStream`、其余按文件路径读，单条 `artworkUri → Bitmap` 缓存，解码前 `inJustDecodeBounds` + `inSampleSize` 降到 ≤512px。
- `onCreate()`（344 行）在 `MediaSession.Builder(this, exo).setCallback(...)` 上追加 `setBitmapLoader(NotificationBitmapLoader(this, httpClient()))`。
- 全流程只使用稳定的 `androidx.media3.common.util.BitmapLoader`，没有引入 `@UnstableApi`（`DataSourceBitmapLoader` / `CacheBitmapLoader` 都是 `@UnstableApi`，未使用）。

### 4. 歌词推送与节流

- 原生 `updateNotificationLyric(line: String, next: String)`（581 行）：文本超过 40 字截断加省略号，与缓存文本比较后无变化直接返回。
- `scheduleNotificationRefresh()`（592 行）：`notificationRefreshPending` 去重后 `postDelayed(500ms)`，内部用 `onUpdateNotificationAsync(session, false)` 重绘一次。即**原生侧最多 2Hz，且只在文本真的变化时才排队**。
- `prepare(...)` 里换歌即清空 `lyricLine` / `lyricNextLine`，切歌立刻更新，不会残留上一首的歌词。
- 暂停时位置不再变化，歌词键值不变，因此不会重复推送，屏幕上保留最后一行。
- 歌词不写进 `MediaMetadata`，不触发 `replaceMediaItem`，所以不会打断进度或让通知闪烁。
- 「歌词当标题」模式：`updateNotificationLyric(line, next, asTitle)`（581 行）的第三个参数来自设置项 `system.notificationLyricAsTitle`，标题模式下 `getNotificationContentTitle` 返回当前歌词行、`getNotificationContentText` 返回 `歌名 · 歌手`，两个闭包都从 `@Volatile` 字段读取，切模式即时生效且不重建会话。

### 5. 渲染层

- 新增 `src/composables/useNotificationLyric.ts`：只在 `detectPlatform() === "android"` 时启用，在 `src/App.vue` 挂载一次。
- 时间源用 `useStatusStore().position`（原生 5Hz 位置推送），不用 RAF：退到后台 RAF 会停，而通知栏正是后台场景。
- 用 `findLyricIndex(media.parsedLyric, status.position + status.lyricOffsetMs)` 取当前行与下一行；文本取 `line.words` 拼接、回退 `translatedLyric`（与 `useProgressLyric` 同一约定）。
- 节流：`PUSH_INTERVAL_MS = 500`，键值为「当前行 + 下一行」，键不变直接返回；切歌或换歌词时 `force` 立即推送；首次同步时若没有可展示的歌词就不下发，避免为了改一行文字把播放服务拉起来。
- `onScopeDispose` 清理定时器。
- `src/platform/android/plugins/player.ts`：`NativeNowPlayingInfo` 增加 `coverUrl`，`SplayerPlayerPlugin` 增加 `setNotificationLyric`（入参 `line` / `next` / `asTitle`），适配器必须把 `asTitle` 透传给原生，否则开关只在原生侧生效、渲染层调用会被静默丢弃。
- `src/platform/android/adapters/playback.ts`：`createPlayerApi()` 的 player 分组增加 `setNotificationLyric`；`pushNowPlaying()` 通过 `nativeCoverUrl()` 挑选原生可读取的封面地址（http / file / Capacitor 本地地址，其余占位协议丢弃）。
- `shared/types/player.ts`：`PlayerApi` 增加可选方法 `setNotificationLyric?`，桌面端不实现即为空。

### 6. 通知权限

- `SplayerPlayerPlugin.ensureNotificationPermission()`（1209 行）：`SDK_INT < TIRAMISU` 直接返回；进程内只尝试一次；已授权则返回；否则 `activity.requestPermissions(arrayOf(POST_NOTIFICATIONS), REQUEST_POST_NOTIFICATIONS)`。
- 调用点在 `load()` 与 `play()` 开头，即首次开始播放时才申请，不会一进 App 就弹。
- 用 Activity 原生 API 而不是 Capacitor 的 `@Permission` 机制，避免依赖 Capacitor 版本差异；`checkSelfPermission` 在 `minSdk 26` 上直接可用，无需引入 `androidx.core`。

## 四、静态校验

| 命令                               | 结果           |
| ---------------------------------- | -------------- |
| `corepack pnpm run typecheck:node` | 通过（exit 0） |
| `corepack pnpm run typecheck:web`  | 通过（exit 0） |
| `prettier --check`（5 个改动文件） | 通过           |
| `eslint`（5 个改动文件）           | 通过（无输出） |

Kotlin 编译按分工约定留到构建窗口开放后执行。所有用到的 Media3 API 已用 AAR 反射脚本核对过实际签名与非 `@UnstableApi` 状态：`MediaSessionService.addSession`、`setMediaNotificationProvider`（protected）、`onUpdateNotificationAsync`、`isSessionAdded`、`DefaultMediaNotificationProvider` 构造与 `setSmallIcon`、`CommandButton` 的 `Builder` / `setSlots` / `SLOT_*` / `ICON_*`。

## 五、真机验证结果

构建装机后（`BUILD SUCCESSFUL`、`adb install -r -d` 成功）在 `emulator-5554` 实测，逐项通过：

1. **通知出现且为前台服务**：`dumpsys notification --noredact` 里 `id=1001`、`channel=splayer_playback`、`actions=4`、`compactActions=3`、`category=transport`、`vis=PUBLIC`；`dumpsys activity services` 里 `isForeground=true foregroundId=1001`。
2. **封面**：`android.largeIcon=Icon (Icon(typ=BITMAP size=132x132))`。logcat 证明走的是自建 loader：
   ```
   I MediaNtfLoader: loadBitmap uri=https://p1.music.126.net/...==/109951165566379710.jpg
   I MediaNtfLoader: loadAndCache scheme=https
   I MediaNtfLoader: decodeBytes bounds=1080x1080 sample=4
   I MediaNtfLoader: loadAndCache 成功 270x270
   ```
3. **歌词正文**：`android.text=周杰伦 · 录音工程 : 杨瑞代`，随播放换行（单个 window 内实测 20 次推送、7 个不同文本，行间隔 3.4–3.9 秒）。手动调 `setNotificationLyric({line:"故事的小黄花"})` 立即变 `周杰伦 · 故事的小黄花`。
4. **四个按钮**：`actions={ [0] "上一首" [1] "Pause" [2] "下一首" [3] "喜欢" }`，折叠视图显示前三个；`dumpsys media_session` 的 `custom actions` 同时列出三个自定义指令。
5. **反控生效**：`adb shell cmd media_session dispatch pause` → `state=2`；`dispatch play` → `state=3`；`dispatch next` / `previous` → 播放器立刻切歌（logcat 里 `SplayerPlayer methodName: load`）。通知里的按钮走同一条会话通道。
6. **暂停后通知保留**：文字与封面不变，服务仍 `isForeground=true foregroundId=1001`，不会被系统回收。
7. **点通知回 App**：HOME 退后台 → 展开通知栏 → 点通知体 → `topResumedActivity=com.splayer.next/.MainActivity`。
8. **进度**：`dumpsys media_session` 里 `state=3, position` 随播放推进、`buffered position=45000`，通知 `android.mediaSession=Token(...)`，进度条由系统按会话状态绘制。

截图：`scripts/out/notif-shade.png`（通知栏）、`scripts/out/notif-playing.png`（播放中，正文含歌词）、`scripts/out/notif-progress.png`（8 秒后进度推进）、`scripts/out/notif-return-app.png`（点通知回到 App）。

### 遗留与风险

- 插件来源的在线曲目如果 `track.cover` 为空，`pushNowPlaying` 送出的 `coverPath` / `coverUrl` 都是 null，这类曲目通知没有封面，属上游元数据缺失，不是 loader 问题。
- 歌词行取自渲染层 lyric store；切歌瞬间到新歌词解析完成之间正文只有歌手，属预期。
- 通知文案里的 `歌手 · 歌词` 只用固定分隔符，未做 i18n 分隔符适配。
- `docs/android/playback.md` 未改动（避免与其他并行改动冲突），本项目说明以本文为准。

## 六、2026-12-12 修订：改用 Media3 默认通知卡

第三～五节描述的自绘卡（`SplayerNotificationProvider` + `NotificationCard.kt` + `res/layout/notification_card.xml` + `receiveNotificationEvent`）已整体删除，原因与结论如下：

- 自绘卡用 RemoteViews 自己画进度条，数据由渲染层 `pushNowPlaying` / `receiveNotificationEvent` 推送；页面切后台被回收后没有推送，进度条就停更，且自绘卡的展开态与系统媒体卡布局在部分 ROM 上无法融合。
- 现在直接使用 Media3 的 `DefaultMediaNotificationProvider`（`SplayerPlaybackService.kt` 里 `NotificationChannelInfo(CHANNEL_ID_PLAYBACK, CHANNEL_ID_PLAYBACK, IMPORTANCE_LOW)`、`setNotificationId(NOTIFICATION_ID)`），通知仍带 `android.template=android.app.Notification$MediaStyle` 与 `android.mediaSession=Token(...)`，进度与播放状态全由 `MediaSession.PlaybackState` 驱动，主进程持有会话，渲染层是否活着与此无关。
- 后台实测（emulator-5554，Android 13）：HOME 后 t0 `state=3 position=50343` → 30s `76495` → 2min `174842`，通知卡片 10s 间隔截图在时间数字与进度条行（`y=944..956`）有像素变化；前台播放 PSS 从自绘卡时代的 119279 降到 111059（后台 2min 为 120256）。
- 渲染进程被杀不再终止音频：`MainActivity` 里注册 `WebViewListener.onRenderProcessGone` 返回 true，主进程继续持有会话；页面重建后由 `restoreLastTrack()` 调 `player.adoptNativeSession()` 接管仍在播放的原生会话（`state=playing` 时不再重新 `load`），实测重载前后会话 `position` 从 20440 连续到 32013、`reloadProbe` 变化说明 WebView 确实重建而播放未中断。**注意**：当时把渲染进程一律标成「不可见即可回收」（`setRendererPriorityPolicy(RENDERER_PRIORITY_IMPORTANT, true)`）会让后台的自动下一曲、通知栏歌词、收藏写回与桌面歌词一起停摆，现已改成只在会话结束（播放器回到 `STATE_IDLE` 或服务销毁）后才放弃渲染进程，详见 `docs/android/playback.md` 的「后台保活与生命周期」。
