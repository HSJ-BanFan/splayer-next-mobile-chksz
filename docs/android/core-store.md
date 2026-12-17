# Android 平台核心与存储适配

本文档描述 SPlayer-Next Android 版中「平台核心 / 存储适配 + 原生存储插件」这一层的实现方式：
渲染层如何在没有主进程、没有 Node 的前提下继续使用 `window.api` 的
config / system / theme / cache / stats / hotkey / update / aiModel 八组能力。

相关代码：

- `src/platform/android/adapters/core.ts` —— 八组适配器的工厂函数，被 `createAndroidApi()` 组装进 `window.api`
- `src/platform/android/core/*.ts` —— 具体实现（配置、系统、主题、缓存、统计、快捷键、更新、AI 模型）
- `src/platform/android/plugins/{http,store}.ts` —— 已冻结的原生插件契约，只读
- `android/app/src/main/java/com/splayer/next/plugins/SplayerStorePlugin.kt` —— 原生存储插件

## 总体思路

桌面版这些能力由 Electron 主进程实现（`electron/main/ipc/*`、`electron/main/store/*`）。
Android 版没有主进程，因此按能力来源分成三类处理：

| 能力类别            | 例子                                           | Android 实现                                                   |
| ------------------- | ---------------------------------------------- | -------------------------------------------------------------- |
| 纯 WebView 即可完成 | 配置读写、AI 模型配置、统计聚合、快捷键绑定    | 渲染层直接实现，数据落在 localStorage 或应用数据目录           |
| 需要设备能力        | 目录路径、文件读写、目录占用统计、远程请求落盘 | 通过 `SplayerStore` / `SplayerHttp` 原生插件                   |
| 桌面专属            | 显示文件管理器、DevTools、自动更新、全局快捷键 | 保留空实现但维持 Promise 形状，或在契约内返回"无更新/无快捷键" |

渲染层里仍然保持 `window.api` 的形状不变，因此 `src/` 下的业务代码不需要
`detectPlatform()` 分支。

## 配置存储（config）

桌面版配置存在 `{userData}/app-data/config/settings.json`，由主进程 `store` 维护。
Android 版把同一份 `SystemConfig` 存在 WebView 的 localStorage：

- 存储键：`splayer:settings`，值为整份 JSON
- 首次读取时与 `shared/defaults/settings.ts` 的 `defaultSystemConfig` 深合并，
  语义与主进程 `electron/main/store/utils.ts` 的 `deepMerge` 一致（数组整体替换、
  已存值优先、默认值新增字段自动补齐）
- 因此升级后新增的配置项无需迁移脚本即可拿到默认值

读写均支持 dot-path：

- `get("system.cache.songCache.enabled")` 复用 `@shared/utils/path` 的 `getByPath`
- `set("system.cache.songCache.enabled", false)` 复用 `setByPath`，自动补齐中间对象

`system.*` 与普通配置项走同一份存储，不再经过 IPC 到主进程。

为了让原生侧将来能读到同一份配置（例如开机自启、通知渠道、媒体库扫描），
每次写入后会在 200ms 防抖结束时把「完整 JSON 快照」异步镜像到原生偏好
（`SplayerStore.setPref({"key":"splayer:settings","value":"<json>"})`）。
镜像失败只记录告警，不影响前端配置生效。

`ConfigApi` 的其余方法：

- `getAll()` 返回深合并后的完整配置（克隆后交给 Pinia，避免共享引用）
- `reset()` 恢复到 `defaultSystemConfig`
- `replaceAll(config)` 用「默认值 + 传入值」深合并后整体覆盖
- `exportToFile(payload)` 通过隐藏的 `<a download>` 触发 WebView 下载
- `importFromFile()` 用隐藏的 `<input type="file">` 选择 JSON，区分
  `canceled | readFailed | parseFailed`

## 系统能力（system）

`system` 分组里真正有意义的实现：

| 方法                                                                                       | Android 实现                                                                                                                 |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `platform` / `installType` / `osInfo`                                                      | 固定 `android` / `portable` / `{ type: "Android", arch, release }`，arch 与 release 先由 UA 推断，插件提供更准确值时异步覆盖 |
| `setLocale(locale)`                                                                        | 设置 `document.documentElement.lang`，并同步 vue-i18n 实例的 `locale`                                                        |
| `listFonts()`                                                                              | 原生插件提供系统字体时用插件结果，否则返回内置回退列表（`sans-serif/serif/monospace/Noto Sans CJK SC/...`）                  |
| `saveFile(data, fileName)`                                                                 | `<a download>` + Blob，交 WebView 下载器处理                                                                                 |
| `fetchRemoteBytes(url)`                                                                    | 走 `SplayerHttp.request({ saveTo })` 落盘，再用 `Capacitor.convertFileSrc` 以同源地址读回字节，读完删除临时文件              |
| `openLogsDir()`                                                                            | 返回插件给出的 `logs` 目录（仅展示路径）                                                                                     |
| `testNetworkProxy()`                                                                       | WebView 不接管系统代理，直接返回 `true`                                                                                      |
| `openSettings()` / `relaunch()`                                                            | 插件扩展存在时调用原生 Intent / 重启 Activity，否则降级（告警 / 重新加载 WebView）                                           |
| `toggleDevTools`、`showInExplorer`、`copyTrackFile`、`focusMainWindow`、`getPathForFile`   | 空实现，保持签名与 Promise 形状                                                                                              |
| `onProtocolUrl` / `consumePendingProtocolUrl` / `onOpenFiles` / `consumePendingAudioFiles` | 订阅插件的 Intent 事件；当前返回空值，长按打开音频交给曲库分区处理                                                           |

第三方请求一律不允许 `window.fetch` 直连：CORS 与 Cookie 都在原生 HTTP 插件里处理，
`httpPlugin` 也承担 Cookie 池与超时控制。

### 为什么要探测「可选扩展方法」

`src/platform/android/plugins/**` 是冻结契约，只有 `SplayerHttp / SplayerStore / SplayerPlayer / SplayerLibrary`
四个插件，其中没有系统类插件。系统级动作（打开应用设置页、读取系统字体、重启 Activity、
消费 Intent 队列）因此在 `src/platform/android/core/native-extensions.ts` 里以
**可选方法**的形式声明：

```ts
interface SplayerStoreExtensions {
  openAppSettings?(): Promise<void>;
  listFonts?(): Promise<{ fonts: string[] }>;
  relaunch?(): Promise<void>;
  getSystemInfo?(): Promise<{ arch: string; release: string }>;
  consumePendingAudioFiles?(): Promise<{ paths: string[] }>;
  consumePendingProtocolUrl?(): Promise<{ url: string | null }>;
}
```

原生侧实现同名方法后即刻生效，无需改渲染层代码；未实现时调用方必须降级而不能抛错
（例如 `consumePendingAudioFiles()` 返回 `[]`，`consumePendingProtocolUrl()` 返回 `null`）。

## 主题背景图（theme）

`theme.pickBackgroundImage()`：

1. 用隐藏的 `<input type="file" accept="image/*">` 选图（WebView 提供系统图片选择器）
2. `createImageBitmap` 解码后画到 canvas，长边限制在 2048px
3. 以 `image/jpeg` 质量 0.85 导出 **data URL** 返回
4. 压缩后的 Blob 尽力存入 IndexedDB（`splayer-android` / `theme-assets`），供后续清理与进一步优化

关键决策：返回值必须是自包含的 data URL。`src/stores/theme.ts` 的 pinia persist
会把 `imageBackground` 整体写进 localStorage，`blob:` URL 在刷新后立即失效；
同时 localStorage 单条配额有限，所以先降采样再编码，避免 30MB 级别的原图撑爆配额
（桌面版是 30MB 上限后拷到 `backgrounds` 目录并以 `cache://` 协议读取）。

`clearBackgroundImages()` 清空 IndexedDB 里的主题资源，渲染层同时把
`imageBackground.src` 置空，两步合起来才算清理完成。

## 缓存（cache）

缓存目录统一来自插件 `getPaths()`，数据根与缓存根是两个不同的物理目录：

```
data/            # context.getExternalFilesDir(null)
├── database/
├── logs/
└── stats.json   # 播放统计

cache/           # context.cacheDir
├── covers/  artists/  backgrounds/  songs/  motion-covers/
└── lyric/  lyric-ttml/  lyric-match/
```

- `getStats()` 返回 8 个分类（id 与桌面 `electron/main/ipc/cache.ts` 完全一致：
  `covers/artists/backgrounds/songs/motionCovers/lyric/lyricTTML/lyricMatch`），
  每项含 `kind`（`file`/`db`）与 `path`，占用由 `statDir` 递归统计；目录不存在按 0 上报
- `getDir()` 优先返回用户配置的 `cache.dir`，未配置时为插件给出的缓存根
- `clear(id)` 删除并重建对应目录；`clearAllByKind(kind)` 按介质批量清理
- `pickDir()` / `resetDir()` 在 Android 上没有「选择目录」与「目录非空」语义：
  `pickDir()` 返回 `{ ok: false, dir, reason: "canceled" }`，`resetDir()` 清空文件类缓存后
  返回默认缓存根

### 歌曲缓存

`cache.song` 由 `src/platform/android/core/song-cache.ts` 实现：

- 索引存在 localStorage（`splayer:song-cache`），键为渲染层给的 cacheKey
  （形如 `o:kugou:id:ext:level`、`s:serverId:originalId:r<rev>`，**不含扩展名**），
  值为 `{ path, size, at }`
- `fetch(cacheKey, source, streamUrl)` 先查索引；未命中时用
  `httpPlugin.request({ url, saveTo: { filename, suffix } })` 落盘到 `cache/songs`，
  后缀从 URL 推断（`mp3/flac/m4a/aac/ogg/opus/wav`）
- `lookup(cacheKey)` 检查文件是否存在后返回 `Capacitor.convertFileSrc(path)`
- 索引最多 400 条，超出按最后访问时间淘汰并删除文件；`clearSongCache()` 清空索引与目录

注意与桌面的**有意偏差**：桌面 `cache.song.lookup` 返回本地文件路径，播放由主进程读文件；
Android 返回的是 `https://localhost/_capacitor_file_...` 形式的同源地址，
这样 `<audio>` 元素才能直接播放（渲染层 `audioSource.ts` 把它当作播放源使用）。

取消语义：原生请求无法中断，`cancel(cacheKey)` 只做标记，响应返回后丢弃已落盘文件。

## 统计（stats）

`stats.json` 落在数据根目录，结构：

```json
{
  "version": 1,
  "totals": { "playCount": 0, "listenedMs": 0 },
  "plays": [{ "track": {}, "startedAt": 0, "listenedMs": 0 }],
  "favorites": [{ "track": {}, "at": 0, "action": "add" }]
}
```

- `plays` 保留最近 2000 条、`favorites` 保留最近 1000 条，`totals` 为全量累计计数，
  因此「总播放时长 / 总播放次数」不会被窗口淘汰影响
- `recordPlay` / `recordFavorite` 在契约里是同步方法（桌面用 `ipcRenderer.send`），
  Android 侧只更新内存并安排防抖落盘（1s），页面 `pagehide` 时立即 flush
- 今日/本周/上周按**本地时区**计算，周起点为周一
- `streakDays` 从今天向前回溯「有播放记录」的连续天数
- `getPlayHistoryDaily(days)` 返回按日期升序的补齐序列（缺失日为 0），
  `getPlayHistoryHourly()` 返回固定 24 桶
- `getTopTracks` / `getRecentTracks` 按 cacheKey 等价的曲目键去重，
  专辑/歌手维度按 `album.name` / `artists[0].name` 归并
- 会话结算前（切歌、播完、退出）进行中的一首不计入落盘记录，读取时由
  `src/core/player/stats.ts` 的 `peekLivePlay()` 提供快照，经 `setLivePlay()` 并入聚合结果，
  「总播放次数 / 总收听时长」在读数上补上这一条
- `getLibraryStats()` 由本地曲库索引聚合：`libraryIndex.allTracksLite()` 取曲目快照，
  `libraryStats.aggregateLibraryStats()` 统计歌曲数、按专辑名/歌手名去重的专辑与歌手数、
  总时长、总体积与 codec 分布，不再返回全零结构

## 快捷键（hotkey）

Android 没有全局快捷键，因此：

- `getAll / set / reset / setGlobalEnabled` 读写 localStorage（`splayer:hotkeys`），
  首次读取与 `shared/defaults/hotkeys.ts` 的 `defaultHotkeyConfig` 深合并
- `probe()` 恒为 `"invalid"`，`getConflicts()` 恒为 `[]`
- `onTrigger` / `onConflicts` 返回空退订函数
- `setRecording()` 空实现

能力表里 `hotkey` 为 `false`，UI 不会展示该分组，但契约仍保持可用。

## 更新（update）

Android 端通过 GitHub Releases 检查并分发应用内更新，渲染层实现见
`src/platform/android/core/update-api.ts`：

- 检查：优先以原生 HTTP 请求 Releases Atom 源（`releases.atom`，不占用 GitHub REST API
  匿名配额）解析版本、更新说明与发布时间；失败时回退 GitHub REST API，两条链路均支持已开启的加速镜像。
  Atom 源不提供附件列表，附件地址按发布脚本的 `SPlayer-Next-<version>-<abi>.apk` 命名约定合成。
- 比对：`compareVersion` 将发布版本与构建期注入的 `__APP_VERSION__` 对比，更高版本进入
  `phase: "available"`，由更新弹窗展示说明并触发下载。
- 下载与安装：`SplayerUpdate` 原生插件前台服务下载安装包（多个候选地址依次重试），下载完成后拉起系统安装器覆盖安装。
  未授予「安装未知应用」权限时，点击「安装」会直接打开本应用的系统授权页并返回可读提示，
  弹窗展示具体失败原因（含原生错误信息），返回授权后再次点击「安装」即可拉起系统安装器。
  应用启动或从安装器返回时会对齐持久化安装状态：更新完成后清理旧安装包并回到 `idle`，
  取消安装则退回 `downloaded` 以便再次点击「安装」，不会停留在「正在安装更新」。
- 触发时机：冷启动且开启「自动检查更新」时静默检查一次；应用回到前台或重新获得焦点时按 10 分钟节流重新检查；
  手动入口在「设置 → 关于 → 检查更新」。Android 仅跟进 GitHub 正式 Release，不提供桌面端的多通道切换。

## AI 模型（aiModel）

配置存在 localStorage（`splayer:ai-models`），结构对齐主进程：

```json
{ "models": [{ "id", "name", "protocol", "baseUrl", "model", "apiKey" }], "activeModelId": null }
```

校验规则复刻 `electron/main/services/ai/model.ts`：

- `name` / `model` 去空白后非空，`baseUrl` 去掉尾部斜杠且必须匹配 `^https?://`
- `protocol` 只接受 `openai-compatible` / `anthropic`
- 未提供新 `apiKey` 且没有旧值时拒绝保存
- 首个模型自动成为 `activeModelId`；删除当前激活模型时置空；`setActive` 校验存在性

对外只暴露 `hasApiKey`。**风险**：桌面用 `safeStorage` 加密密钥，Android 没有等价物，
密钥以明文存放在 WebView localStorage 中，仅限本应用沙箱可见。

## 原生存储插件（SplayerStore）

`SplayerStorePlugin` 实现冻结契约里的全部 12 个方法，全部为 `@PluginMethod`，
入参与返回值都是 `JSObject`：

| 方法         | 参数           | 返回                              | 说明                                                 |
| ------------ | -------------- | --------------------------------- | ---------------------------------------------------- |
| `getPrefs`   | —              | `{ values }`                      | SharedPreferences 全量快照                           |
| `setPref`    | `key`, `value` | —                                 | 写单个键                                             |
| `setPrefs`   | `values`       | —                                 | 批量写，单次提交                                     |
| `removePref` | `key`          | —                                 | 删除键                                               |
| `readText`   | `path`         | `{ text }`                        | UTF-8 读文本                                         |
| `writeText`  | `path`, `text` | `{ size }`                        | 自动建父目录                                         |
| `exists`     | `path`         | `{ exists }`                      | 文件或目录存在性                                     |
| `remove`     | `path`         | —                                 | 文件删除 / 目录递归删除                              |
| `list`       | `path`         | `{ entries }`                     | 直接子项，含 `path/name/isDirectory/size/modifiedAt` |
| `mkdir`      | `path`         | —                                 | 递归建目录                                           |
| `statDir`    | `path`         | `{ bytes, files }`                | 目录递归占用，目录不存在返回 0                       |
| `getPaths`   | —              | `{ data, cache, logs, database }` | 四个应用目录，缺失时自动创建                         |

### 目录与路径安全

- `data` = `context.getExternalFilesDir(null)`（不可用时退化为 `context.filesDir`）
- `cache` = `context.cacheDir`
- `logs` = `data/logs`，`database` = `data/database`
- 所有带 `path` 的方法都先做校验：必须为绝对路径，且 `canonicalPath` 必须等于或位于
  `data` / `cache` 根之下，越界直接 `reject("路径越界：仅允许访问应用数据目录与缓存目录")`
- 规范化（`canonicalFile`）在校验前完成，因此 `..` 与符号链接逃逸都会被拦下

文件 IO 通过 `bridge.execute {}` 放到工作线程，避免主线程读写；
`SharedPreferences` 用 `apply()` 异步提交。

偏好文件名固定为 `splayer_store`，与渲染层镜像键 `splayer:settings` 配套。

## 接线与依赖（尚未落地的部分）

当前仓库的 Android 工程尚未启用 Kotlin，也没有注册任何原生插件，因此以下两项
需要由构建配置负责人补齐后，本文档描述的链路才会真正跑通：

1. `android/build.gradle` / `android/app/build.gradle` 启用 Kotlin：
   `classpath "org.jetbrains.kotlin:kotlin-gradle-plugin:<version>"` 与
   `apply plugin: "kotlin-android"`（`android/app/build.gradle`），JVM target 与本工程一致（Java 21）
2. `MainActivity` 中注册插件：`registerPlugin(SplayerStorePlugin::class.java)`

Manifest 无需新增权限：读写的是应用私有目录，不需要 `READ/WRITE_EXTERNAL_STORAGE`；
`INTERNET` 已存在。若后续要实现「打开系统通知设置」「重启 Activity」，
仅需系统 Intent（`Settings.ACTION_APP_NOTIFICATION_SETTINGS` / `ACTION_APPLICATION_DETAILS_SETTINGS`），
同样不需要额外权限。

## 验证

```bash
corepack pnpm typecheck:web > typecheck-core-store.log 2>&1; echo "exit=$?"
```

本层只新增 `src/platform/android/**` 与一个 Kotlin 文件，不改动 `shared/types/**`、
`electron/**`、`src/platform/android/plugins/**`，因此桌面零回归；
`createAndroidApi()` 只在 `detectPlatform() === "android"` 时被调用。

## 已知限制

- `convertFileSrc` 在 `@capacitor/core` 9 不通过具名导出暴露，必须使用
  `Capacitor.convertFileSrc(path)`；`cache.song.lookup` 与 `fetchRemoteBytes` 都依赖这一点
- 统计与 AI 模型存在 localStorage，WebView 数据被清理时会一起丢失（曲库、缓存不受影响）
- 歌曲缓存在 WebView 进程重启后仍有效，但索引重建依赖 `exists` 校验，因此不会返回失效路径
- 没有系统字体枚举与 Intent 队列时，字体列表为内置回退，深链与「用其他应用打开」暂不生效
