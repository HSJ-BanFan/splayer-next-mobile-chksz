# Android 插件系统

Android 版本没有 Node 主进程，插件脚本改在**渲染层的 Web Worker** 中执行。脚本语义、清单格式、权限模型与桌面端保持一致，宿主能力经 `postMessage` RPC 回到主线程，再落到已冻结的原生桥（`SplayerHttp` / `SplayerStore` / `SplayerPlayer` / `SplayerLibrary`）与渲染层播放核心上。

实现目录：`src/platform/android/plugin-host/`，在 `src/platform/android/api.ts` 中组装为 `window.api.plugins`。

## 目录与职责

| 文件                | 职责                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manifest.ts`       | 移植 `electron/main/plugins/loader.ts`：`gz_` + base64 + deflate 解压、头部 JSDoc 元数据解析、id 派生、授权推导、sha1 摘要、版本比较                               |
| `storage.ts`        | 插件数据存储，按桌面端配额（单插件 4 MB、键长 ≤ 64）落到 `data/plugins/data/<id>/`                                                                                 |
| `net.ts`            | 脚本下载、市场索引拉取、`splayer.request` 的网络转发（复用 OkHttp Cookie）；`arraybuffer` 经原生 base64 回传真实字节，Range 探测最多读 4 KiB，普通二进制最多 8 MiB |
| `sandbox.worker.ts` | Worker 内的沙箱：注入 `splayer` / `Buffer` / `lx` / `console`，执行脚本，处理动作调用与宿主回包                                                                    |
| `lx-shim.ts`        | LX 兼容层：`EVENT_NAMES` / `on` / `send` / `request` / `utils`，把 `inited` 的音源声明归一化后上报宿主，并挂载 `musicUrl` 分派器                                   |
| `buffer.ts`         | `Buffer` 垫片：`PluginBuffer`（`Uint8Array` 子类）与 `from` / `alloc` / `allocUnsafe` / `isBuffer` / `concat`，编码含 utf8、hex、base64、latin1、utf16le           |
| `crypto.ts`         | 纯 JS 的 `md5` / `sha1` / `sha256` / `hmac` / `randomBytes` / AES-CBC/ECB / RSA-PKCS#1 v1.5，不依赖 Node `crypto`                                                  |
| `zlib.ts`           | 纯 JS 的 `inflate` / `gunzip`（完整 DEFLATE 解码）与 `deflate` / `gzip`（存储块编码），不依赖 Node `zlib`                                                          |
| `sandbox.ts`        | 主线程侧的 Worker 管理：加载/调用超时、心跳探活、崩溃恢复、消息路由                                                                                                |
| `dispatch.ts`       | 宿主调用分发与权限校验，转成播放核心 / 曲库 / 网络 / 提示调用                                                                                                      |
| `player.ts`         | 播放控制桥，动态 import `@/core/player`、`@/stores/queue`、`@/stores/status` 避免循环依赖                                                                          |
| `runtime.ts`        | 插件运行时模型、设置值规整、动作调用入口                                                                                                                           |
| `search.ts`         | 音源搜索，把脚本候选规整为可播放 `Track`                                                                                                                           |
| `metadata.ts`       | 歌词 / 封面匹配，先定位 `musicInfo` 再调 `musicLyric` / `musicPic`                                                                                                 |
| `registry.ts`       | 安装、卸载、启停、权限、设置、更新检查、市场、状态广播、内置插件注入与保护                                                                                         |
| `index.ts`          | 组装 `PluginsApi`，含文件选择安装与 `list()` 兜底                                                                                                                  |

## 执行链路

```
插件管理 UI
  → window.api.plugins.*
  → registry.ts（状态、清单、偏好）
  → sandbox.ts（postMessage）
  → sandbox.worker.ts（new Function 执行脚本，注入 splayer）
  → 脚本调用 splayer.request / splayer.player.play / splayer.storage.get …
  → sandbox.worker 回传 hostCall
  → dispatch.ts 校验权限
  → net.ts / player.ts / 曲库 api / toast
  → 原生桥 SplayerHttp / SplayerPlayer / SplayerLibrary / SplayerStore
```

时序要点：

1. `plugins.list()` 首次调用触发 `initPluginRegistry()`：建目录、读偏好、读 `registry.json`、重读脚本源码，再注入随应用内置的插件脚本，然后对启用的插件逐个 `start()`。
2. `start()` 通过 `sandbox.loadPlugin()` 下发 `{kind:"loadPlugin"}`（同时下发已持久化的 `userSettings`，冷启动不会把已保存的 Key / 开关覆盖成默认值），10 秒内未收到 `{kind:"ready"}` 判定 `PLUGIN_LOAD_TIMEOUT`。
3. 脚本同步执行完即回 `ready`（携带此刻已知的音源能力）；脚本里延迟调用的 `lx.send("inited")` 与 `splayer.register({ sources })` 都会立刻补发 `sourcesUpdate`，宿主按合并方式并入运行时状态，不依赖两条路径的先后顺序。`splayer.register({ events, controls, settings, menus })` 另回 `registered`。
4. 动作调用（`musicUrl` / `musicSearch` / `musicLyric` / `musicPic` / `menuClick`）单次超时 20 秒，超时会向 worker 下发 `cancel`。
5. worker 每 10 秒收一次心跳，连续 3 次无响应视为崩溃：终止 worker、全部调用以 `PLUGIN_WORKER_CRASHED` 失败，并按 2s / 8s / 30s 退避重启，超过 3 次后相关插件置为错误态。

## `splayer.register` 支持的字段

脚本用它声明自己贡献的能力，可以分多次调用，宿主按合并方式并入同一份注册；Worker 侧先把入参结构化拷贝一遍，非纯对象、非字符串、含保留键的成员在回到主线程前就被丢掉（不报错，只丢该成员）。

| 字段       | 类型                                  | 作用                                                                               |
| ---------- | ------------------------------------- | ---------------------------------------------------------------------------------- |
| `sources`  | `Record<string, SourceCapability>`    | 音源声明，键是音源 key，值与 `lx.send("inited")` 的 `sources` 同构，两条路径都生效 |
| `events`   | `PlaybackEventKind[]`                 | 声明要接收的播放事件（`trackChange` / `lineChange` / `positionSync` 等）           |
| `controls` | `boolean`                             | 声明具备播放控制能力                                                               |
| `settings` | `PluginSettingItem[]`                 | 插件设置项声明，落到 `plugins.<id>.settings` 并由插件详情页渲染                    |
| `menus`    | `PluginMenuItem[]`                    | 右键菜单项声明，点击回落到脚本的 `menuClick` 动作                                  |
| `locales`  | `Record<string, { label; messages }>` | 界面语言声明，见下节                                                               |

## 插件语言

脚本可以用 `locales` 往宿主里加界面语言：既能补一份全新语言，也能只为内置语言追加/覆盖词条。宿主把它并入 vue-i18n，语言选择器（引导页与「设置 → 通用 → 语言」）里与内置四种语言并排展示，选中后走与内置语言完全相同的持久化与切换链路（`settings.locale` → `i18n.global.locale` → 主进程 `system:setLocale`）。

```js
splayer.register({
  locales: {
    "zh-Hant-HK": { label: "香港繁體", messages: { player: { play: "播放" } } },
    "en-US": { label: "English", messages: { player: { prev: "Previous track" } } },
  },
});
```

实现：`src/i18n/plugin-locales.ts`，注册与撤销接在 `src/platform/android/plugin-host/registry.ts` 的 `onRegistered` 与 `stop()` 上——脚本的 `locales` 经 Worker 结构化拷贝、主线程 `sandbox.ts` 的 `registered` 分发、`registry.ts` 落到 i18n。

- 合并是「深合并到副本」：内置词条仍从 `src/i18n/locales/*.json` 静态导入，插件词典只写进运行时副本，插件停用或卸载后该语言整条消失，内置语言回到静态基线。
- 语言标签与词条一样是插件提供的纯文本，不做二次翻译。
- 当前正在使用的插件语言随插件消失时，回落到系统语言（归一化后只会是内置语言，通常是简体中文，系统是繁体或日语时则保留对应语言）；回落结果会写回偏好，下次启动不会再切回来。
- 主进程托盘/缩略图栏的翻译表只有内置语言，插件语言在那里按 `en-US` 处理。
- 插件在加载完成前拿不到自己的词典，启动时若偏好语言正是插件语言，`src/main.ts` 的 watcher 会跳过它，等语言注册到位后自动补上。

校验与上限（越界只丢弃该语言并记录一次 warn，不影响其余声明）：

| 项       | 限制                                                                       |
| -------- | -------------------------------------------------------------------------- |
| 语言代码 | 匹配 `^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{2,8})*$`                                 |
| 展示名   | 非空字符串，≤ 64 字                                                        |
| 词条结构 | 纯对象，叶子只允许字符串，不得含 `__proto__` / `constructor` / `prototype` |
| 词条深度 | ≤ 4 层                                                                     |
| 键数     | ≤ 5000                                                                     |
| 体积     | ≤ 65536 字节（序列化后按 UTF-8 计）                                        |
| 语言数量 | 每个插件 ≤ 8 个                                                            |
| 代码占用 | 先到先得，同一 code 已由别的插件声明时忽略后来的声明                       |

## 存储布局

```
{data}/plugins/
├── registry.json          # { version: 1, plugins: Record<id, PluginManifest> }，不含内置插件
├── scripts/<id>.js        # 解压后的明文脚本，越界脚本缺文件时会在下次启动清理对应条目
└── data/<id>/<key>.json   # splayer.storage 数据，单插件合计上限 4 MB
```

内置插件来自 `src/platform/android/builtin-plugins/`，经 Vite `?raw` 打进前端产物，只在内存中注入运行时，不写入 `registry.json` 与 `scripts/`；启用状态、权限、设置和 `data/<id>/` 存储与其他插件共用同一套持久化，应用升级内置版本时保留这些数据。内置插件可在插件列表中禁用，但不可卸载或在线更新（提示随应用更新）；用户安装同 id 插件时以用户版本为准，且可正常卸载/更新。

偏好（`storePlugin` 的 key-value）：

- `plugins.<id>.enabled`：`"1"` / `"0"`
- `plugins.<id>.permissions`：JSON，未持久化的权限默认允许
- `plugins.<id>.settings`：JSON，键值来自 `splayer.register({ settings })` 的声明

## 权限

权限语义与桌面端一致：`network` / `control` / `ui` / `library` / `api`，默认全部授予，可在插件详情页关闭。每次宿主调用都会在分发前校验：

| 能力                            | 所需权限  |
| ------------------------------- | --------- |
| `request`、`music.searchOnline` | `network` |
| `player.*`                      | `control` |
| `music.searchLibrary`           | `library` |
| `api.call`                      | `api`     |
| `notify`、`menuClick` 结果回传  | `ui`      |

未授予时返回 `PLUGIN_PERMISSION_DENIED`，脚本侧表现为 Promise 拒绝。

## 插件类型与安装入口

插件按注册的能力分两类，由 `plugin-host/registry.ts` 的 `derivePluginKind()` 推导，渲染层只读结果、不硬编码：

- **音源插件**：注册了 `sources`，或脚本里出现 LX 标记（`lx.`、`globalThis.lx`、`EVENT_NAMES`、`musicUrl` / `musicSearch` / `musicLyric` / `musicPic` / `musicComment` / `sources:`），或名称含「音源 / 音乐源 / 乐源」
- **控制类插件**：注册了 `events` / `controls` / `menus`，或源码带控制痕迹，且没有音源痕迹；只有 `settings` 不算控制类插件
- 两类同时命中时 `kind` 取「音源」，`kinds` 保留两个标签；都判不出时 `kind` 为 `unknown`，不做归类

设置页的「插件管理」按「全部 / 音源插件 / 控制类」切换已安装列表，列表下方是一条通栏入口卡片，点进去是独立的市场页面（路由 `/plugins/market`，`src/pages/PluginMarketPage.vue`），返回条回到插件管理。类别标签只出现在市场卡片上，详情弹窗仍显示类型标签，并在「能力」里列出已注册的音源 key。

四个安装入口都汇到 `installFromSource()`，与桌面端一致：

| 入口         | 实现                                       | 说明                                                                            |
| ------------ | ------------------------------------------ | ------------------------------------------------------------------------------- |
| 本地导入     | `pickAndInstall()`                         | 隐藏 `<input type="file" accept=".js">` 唤起系统选择器，用 `File.text()` 取文本 |
| 在线导入     | `installFromUrl(url)`                      | 下载后同样进 `installFromSource()`                                              |
| 插件市场     | `installFromMarket()` → `installFromUrl()` | 条目来自 `market()`，市场数据没有类别时按名称与描述推断，判不出则不打标签       |
| 系统打开方式 | `consumePendingPlugin()`                   | 原生读文本后同样进 `installFromSource()`，见下节                                |

`installFromSource()` 写入解压后的明文脚本、更新 `registry.json`、写 `plugins.<id>.enabled = "1"`，随后 `start()`；同 ID 安装视作覆盖，旧脚本文件会被删除。脚本解析或首次加载失败时返回 `{ ok: true, id, warning }`，UI 提示「插件已安装，但加载失败：…」，卡片同时展示错误详情，不再把失败静默成「装好了却用不了」。

## 内置插件与元数据兜底

Android 分发版本内置开源音源插件 `chksz.splayer-source`（v0.10.2，MIT 许可，脚本来源与校验值见 `src/platform/android/builtin-plugins/README.md` 和 `THIRD_PARTY_NOTICES.md`）。它声明 `wy` / `tx` / `kg` 三个音源及其搜索、取址、歌词、封面动作，安装后默认启用；用户可在设置 → 插件中停用（禁用状态跨重启保留），也可以直接通过脚本自带的 `@updateUrl` 在线检查并应用更新，无需等待官方插件市场或重装 APK。

元数据匹配（`plugin-host/metadata.ts`）与桌面端 `electron/main/plugins/metadata.ts` 对齐：

- 平台曲目（网易云 / QQ / 酷狗）直接构造 `musicInfo`；其他平台或跨源匹配先调用 `musicSearch`，按名称全等或相似度、歌手命中、20 秒时长硬门槛和置信度打分挑选最佳候选
- `musicLyric` / `musicPic` 统一以 `{ source, musicInfo }` 包装调用；歌词接受 `lyric` 或仅有 `awlyric` 的结果
- 插件取词失败、未声明动作或无结果时回退到宿主在线歌词匹配（`lyrics/online-fallback`），不会让整条歌词链路失败

## 插件市场索引

市场不内置条目，只内置「索引地址」。索引是一份 `registry.json`，形如 `{ plugins: MarketPlugin[] }`，字段与 `shared/types/plugin.ts` 的 `MarketPlugin` 一致；发布在索引仓库的 `registry` 分支，由仓库里的 `build-registry` workflow 生成：本仓库收录的 `plugins/*.js` 取脚本头，`seed.json` 里镜像收录的外部插件原样带入。

默认两个内置索引，顺序即合并优先级：

| 索引                | 地址                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------- |
| LiuyeStudio（本站） | `https://raw.githubusercontent.com/LiuyeStudio/SPlayer-Plugins/registry/registry.json` |
| SPlayer Plugins     | `https://raw.githubusercontent.com/SPlayer-Dev/plugins/registry/registry.json`         |

市场页顶部的索引卡片里可以停用内置索引、添加自建索引、恢复默认，设置页不再单独提供索引入口。自定义地址要求 https，且路径以 `registry.json` 结尾（`localhost` / `127.0.0.1` / `::1` 放行 http，方便本地起服务调试），校验规则见 `shared/utils/market.ts` 的 `isRegistryUrl()`。

合并逻辑同样在 `shared/utils/market.ts`：`loadMarketIndexes()` 用 `Promise.allSettled` 并发拉取全部启用索引，`parseMarketIndex()` 按安装时的规则把小写化后的 `id` 作为主键，`mergeMarketIndexes()` 按该主键去重、靠前索引优先，失败的索引只记进 `errors`，市场页据此在顶部提示「N 个索引拉取失败」。宿主入口是 `plugin-host/registry.ts` 的 `listMarketPlugins(sources?)`，未传 sources 时用 `stores/settings.ts` 的 `marketSourceUrls`；索引列表存 `marketSources`，升级时由 `reconcileMarketSources()` 补回新加的内置索引、剔除重复地址。

投稿走索引仓库的 Issue 模板（新建插件 / 更新插件），校验与审核由 workflow 完成，详见 [docs/plugins/index.md](../plugins/index.md)。

## 从系统打开 .js 直接安装

第四个安装入口：在文件管理器、浏览器下载列表或聊天软件里点开一个 `.js`，选本应用打开即可直接导入，不用再进设置页走本地导入。

`AndroidManifest.xml` 的 `MainActivity` 里共两个 intent-filter：一个认 `content://`（Android 按扩展名推断出的 js 类型各厂商写法不同，故列全常见 MIME），一个认 `file://` 且只收 `.js` 结尾的路径。

```xml
<intent-filter>
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <data android:scheme="content" />
    <data android:mimeType="application/javascript" />
    <data android:mimeType="text/javascript" />
    <data android:mimeType="application/x-javascript" />
    <data android:mimeType="text/x-javascript" />
    <data android:mimeType="application/ecmascript" />
    <data android:mimeType="text/ecmascript" />
</intent-filter>

<intent-filter>
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <data android:scheme="file" android:host="*" android:pathPattern=".*\\.js" />
    <data android:mimeType="application/javascript" />
    <data android:mimeType="text/javascript" />
    <data android:mimeType="application/x-javascript" />
    <data android:mimeType="text/x-javascript" />
    <data android:mimeType="application/ecmascript" />
    <data android:mimeType="text/ecmascript" />
</intent-filter>
```

覆盖的打开场景：

| 场景                                | 送进来的地址                                                  | 命中方式                            |
| ----------------------------------- | ------------------------------------------------------------- | ----------------------------------- |
| 文件管理器里点 .js                  | `content://`（DocumentsProvider）                             | MIME（多数为 `text/javascript`）    |
| 浏览器下载完成后的「打开」          | `content://`（DownloadProvider，常 `application/javascript`） | MIME                                |
| 聊天软件「用其他应用打开」          | `content://`                                                  | MIME                                |
| 老式应用或 `adb` 直接给的 `file://` | `file:///sdcard/x.js`                                         | `host="*"` + `pathPattern` 认扩展名 |

只声明 `.js` 相关类型，不抢 `text/plain` 与 `application/octet-stream`：一旦放开，用户点开任意文本都会被拉进本应用。

数据通路（原生读文本，渲染层照既有流程安装）：

```
文件管理器点 .js
  → ACTION_VIEW content:// / file://
  → MainActivity.handleScriptImportIntent() → PendingScriptImport.accept(context, uri)
  → 后台线程读出脚本文本（SplayerSystemPlugin 之后再来取）
  → SplayerSystemPlugin.consumePendingPlugin() 返回 {status,name,text} 或 {status,name,error}
  → plugin-host/pending-import.ts
  → registry.installFromSource(text)  （与本地导入同一条尾链）
  → toast：已从系统导入插件「<名字>」
```

| 环节                | 实现位置                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------ |
| 受理与读取          | `PendingScriptImport.kt`（单例 object，`accept(context, uri)` / `consume(callback)`）      |
| 原生 → 渲染层的取走 | `SplayerSystemPlugin.consumePendingPlugin()`，另有 `scriptImport` 事件通知前台会话立刻来取 |
| 启动接线            | `src/main.ts` 的 `installPlatformFeatures()` 动态 import `installScriptImport()`           |

读取细节与上限：

- 单脚本上限 **9 MB**（`PendingScriptImport.MAX_SCRIPT_BYTES`），与在线导入的 `INSTALL_URL_MAX_SIZE`（`shared/defaults/plugin-api.ts`）同一数量级；`content://` 先按 `OpenableColumns.SIZE` 预检，再按 8 KB 分块读取并逐次检查累计大小，绝不整份读进内存。
- 解码先按 UTF-8，出现替换字符时改用 GB18030 再解一次，第三方音源脚本常见的 GBK 编码不会把 `@name` 等头部字段读成乱码。
- 读取失败按「脚本超过 9 MB 上限」「脚本文件为空」「无法打开脚本」「不支持的脚本来源：<scheme>」等明确文案上报，不含兜底路径。

幂等与重复导入的防护：

- **同一次 intent 只处理一次**：`onCreate` 只在 `savedInstanceState == null` 时受理，旋转屏幕、`configChanges` 未覆盖的重建、`recreate()` 拿到的是同一个 intent，不会第二次读取。
- **一次取走即清空**：`PendingScriptImport.consume()` 取走结果后把待消费任务置空，重复调用返回空；同一份脚本正在被认领读取时，后来的调用按「没有待导入脚本」处理。
- **串行消费**：`pending-import.ts` 用一条 promise 串起所有触发（冷启动、`scriptImport` 事件、`visibilitychange` 回前台），没有待导入脚本的那一次直接返回，同一脚本不会装两遍。
- **冷启动不丢**：渲染层没就绪时脚本留在原生侧，等 `installScriptImport()` 接上后主动取一次；取之前先调 `plugins.list()` 完成注册表初始化，否则安装会抢在初始化之前写 `registry.json`，随后初始化按文件重建实例会把同一个插件启动两次。
- **安全边界不变**：脚本仍走 `installFromSource()` 的清单解析与授权推导，权限默认全授予是既有语义（可在插件详情页关闭），不因「从系统打开」额外放权或自动启用。

真机验证步骤：

```bash
# 冷启动：把脚本推到设备并交给本应用打开
adb push plugin.js /sdcard/Download/plugin.js
adb shell am start -a android.intent.action.VIEW \
  -d file:///sdcard/Download/plugin.js -t application/javascript com.splayer.next

# 热启动：应用在前台时再次触发，应只弹一次导入成功提示
adb shell am start -a android.intent.action.VIEW \
  -d "content://com.android.providers.downloads.documents/document/1" \
  -t text/javascript com.splayer.next

# 查看当前能被谁打开，确认本应用出现在候选里
adb shell cmd package query-activities -a android.intent.action.VIEW \
  -d file:///sdcard/Download/plugin.js -t application/javascript

# 旋转屏幕后不应重复导入
adb shell settings put system accelerometer_rotation 1
adb shell settings put system user_rotation 1
```

## 与桌面端的差异

`splayer.utils` 与 `lx.utils` 已按桌面端签名补齐 `crypto` / `zlib` / `buffer` / `base64`，纯 JS 实现，不依赖 Node 内置模块。仍存在的差异：

| 能力                                                      | Android 状态                                      | 原因                                                                                       |
| --------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `splayer.music.searchOnline`                              | 抛 `PLUGIN_UNKNOWN`                               | Android 无内置在线平台服务，脚本应改用 `request` 自行请求                                  |
| `splayer.api.call`                                        | 抛 `PLUGIN_UNKNOWN`                               | 平台 API 由桌面主进程提供                                                                  |
| `request` 的 `responseType: "arraybuffer"`                | 返回真实字节（原生以 base64 回传）                | 原生侧按 `maxBodyBytes` 限长读取，带 Range 的探测最多 4 KiB、普通请求最多 8 MiB            |
| AES 模式                                                  | 仅 `aes-128/192/256-(cbc\|ecb)`                   | 其余模式（gcm / ctr / cfb）未实现，调用即抛错                                              |
| RSA                                                       | 仅 PKCS#1 v1.5 公钥加密，含 LX 的 NO_PADDING 变体 | 不支持私钥解密与签名                                                                       |
| `zlib.deflate` / `gzip`                                   | 输出存储块（不压缩）                              | 只实现解码，编码侧保证互操作而非体积                                                       |
| 播放事件（`trackChange` / `lineChange` / `positionSync`） | 仅登记，不下发                                    | 渲染层暂无与桌面 `playbackBridge` 等价的统一事件源，接通需改 `runtime.ts` 与 `registry.ts` |
| 系统通知（`splayer.notify`）                              | 降级为应用内 toast                                | Capacitor 无系统通知插件                                                                   |
| `plugins.install(filePath)`                               | 需原生侧给出可读路径，`content://` 直接返回原因   | WebView 无法访问 `content://` URI；实际入口是 `pickAndInstall`                             |
| 脚本 `locale` / `appVersion`                              | 固定 `navigator.language` / `"android"`           | 渲染层无主进程版本注入                                                                     |

`resolveUrl` 与 `search` 失败时抛出带 `code` 的错误（其返回类型没有 `ok` 字段，与桌面端一致，调用方已 `try/catch`）；`invokeMenu`、`matchLyric`、`matchCover`、`market` 失败时返回 `{ ok: false, error }`。

## 原生后台 QuickJS 沙箱（PR-2B）

当 WebView 在后台冻结或熄屏时，原生播放服务（`SplayerPlaybackService`）通过 `com.splayer.next.plugins.quickjs.NativePluginSandbox` 在专属 `QuickJsRuntimeThread` 上执行启用插件，为 `NativeWindowReplenisher` 的后台 JIT 补窗提供 VIP、灰色、多平台与插件源曲目兜底解析：

- **双协议兼容**：同时支持 `splayer.*` 原生插件协议（`register` / `on` / `request` / `storage` / `getSetting` / `utils`）与 LX 脚本兼容层（`lx.EVENT_NAMES` / `on` / `send` / `request` / `utils`），并屏蔽 `fetch`、`XMLHttpRequest`、`WebSocket`、`Worker` 等危险全局入口。
- **匿名网络与 SSRF 防护**：强制派生自 `SplayerHttpClients.anonymousClient`（`CookieJar.NO_COOKIES`），剥离响应头 `Set-Cookie` / `Set-Cookie2`；禁用自动重定向并逐跳复核目标与 HTTPS 降级；挂载 `PluginSafeDns` 在建连前核验解析出的全部 IP 防止 DNS 重绑定。URL 判定规则与 `src/platform/android/online/urlPolicy.ts` 共享 `src/platform/android/online/urlPolicyVectors.json` golden vectors。
- **硬上限与生命周期**：响应体上限 `8MB`、Range 探测与单次请求头/正文小上限 `4KB`、网络连接/默认读取超时 `15s`（最大 `60s`）、脚本中断 `12s`、QuickJS 内存上限 `32MB` / 栈上限 `1MB`；支持 epoch / generation 取消与服务销毁时的完整释放。
- **有界缓存**：`NativePluginResultCache` 仅保存轻量可播 URL 与过期时间（LRU 128 条、正缓存 5 分钟并受远端 `expire - 30s` 约束、负缓存 1 分钟），不保留 `TrackDetail` 或大段响应。
- **脚本来源**：按 `plugins/registry.json`、`plugins/scripts/*.js` 与 `splayer_store` 偏好懒加载，并暴露 `SplayerPlayerPlugin.setNativePluginScripts` 供后续同步内存内置脚本（如随 Vite `?raw` 打包的 `chksz.splayer-source.js`）。

详情与真机验证命令见 [quickjs-spike.md](./quickjs-spike.md)。

## 验收

```bash
corepack pnpm typecheck:web
corepack pnpm exec prettier --check "src/platform/android/**/*.ts" "docs/android/plugins.md"
corepack pnpm exec eslint "src/platform/android/**/*.ts"
```

插件运行时另有两套 Node 侧脚手架，都不进构建产物：`.probe/crypto-diff.mts` 把 `crypto` / `zlib` / `buffer` 的结果与 Node 内置实现逐项比对；`.probe/lx-host.mts` 直接 import `sandbox.worker.ts` 并桩掉 `self` / `postMessage`，用真实音源脚本跑「加载 → 注册音源 → 搜索 → 取址」四步，结果写进 `.probe/out/`，由 `.probe/report.mts` 汇总成表。两者都要带 `--tsconfig tsconfig.web.json` 运行，否则 `@shared/*` 解析失败。

`src/platform/capabilities.ts` 中 `ANDROID_CAPABILITIES.plugins` 已置为 `true`，设置里的「插件管理」在 Android 上正常出现。真机验证只需重新构建 APK：`corepack pnpm android:build` → `corepack pnpm exec cap sync android` → `gradle -p android :app:assembleDebug`。

## 脚本兼容性提示

- 只用 `splayer.request` + `splayer.utils`（buffer / base64 / crypto / zlib）+ `splayer.storage` 的脚本可直接运行。
- 沙箱里的 `Buffer` 是 `Uint8Array` 子类垫片，覆盖 `from` / `alloc` / `allocUnsafe` / `isBuffer` / `concat` / `toString(enc)` / `slice` / `subarray` / `write*` / `read*`，不是真正的 Node `Buffer`：`Buffer.poolSize`、`stream`、`fs` 相关 API 不存在。
- 依赖 Node 内置模块（`require("fs")`、`require("crypto")` 等）的脚本无法运行：worker 内没有 `require` 与 `process`，`fetch` / `XMLHttpRequest` / `WebSocket` / `importScripts` / `postMessage` 均被替换为抛错桩，网络访问必须走 `splayer.request` 以受权限与超时约束。

## LX 兼容层

沙箱除注入 `splayer` 外，还注入 `lx`（见 `src/platform/android/plugin-host/lx-shim.ts`）并把 `window` 指向 worker 全局，因此按浏览器写法取 `window.lx` 的脚本也能运行。实现对齐桌面端 `electron/main/plugins/lx-shim.ts`，同一份脚本无需改动。

- `lx.EVENT_NAMES`：`request` / `inited` / `updateAlert`，脚本导入时报 `Cannot read properties of undefined (reading 'EVENT_NAMES')` 即该层缺失。
- `lx.on(eventName, handler)`：返回 Promise，只接受 `request` 事件，其余事件以 `The event is not supported: <name>` 拒绝。`request` 处理器接收 `{ source, action, info }`，`info.musicInfo` 已按音源补全 `songmid`、`songId`、`hash`、`strMediaMid` 等字段。
- `lx.send("inited", { sources })`：只允许一次，重复调用以 `Script is inited` 拒绝。音源声明经归一化后立刻上报宿主，`status.sources` 因此不再为空：`qualitys` 与 `qualities` 两种写法都认（`128k`→`lq`、`192k`→`sq`、`320k`→`hq`、`flac`→`lossless`、`flac24bit`→`hi-res`），`actions` 按 `musicUrl` / `musicSearch` / `lyric` / `pic` / `comment` 映射到宿主动作，一个都认不出的源直接丢弃。脚本自己没发过 `inited` 时，宿主在脚本执行完后补发一次 `{ status: true, openDevTools: false }`，只通知脚本、不重复上报音源。
- `lx.send("updateAlert", { log, updateUrl, version })`：只允许一次，上报为插件更新提示（带 `updatedAt` 时间戳）。
- `musicUrl` 分派器在装载 LX 层时就写入处理器表：宿主 `resolveUrl` → `musicUrl` 动作 → 换成 LX 形参 `{ type: "128k" | "192k" | "320k" | "flac" | "flac24bit", musicInfo }` → 脚本的 `request` 处理器 → 返回值取 `url`（字符串或 `{ url }`），其余形态抛 `PLUGIN_HANDLER_ERROR`。
- `musicSearch` 分派器同样走脚本的 `request` 处理器：宿主搜索 → `{ action: "musicSearch", source, info: { keyword, page, pagesize, limit } }` → 脚本返回 `{ list, total?, hasMore? }`（也认 `data` / `songs` / `result` 数组）→ 归一成宿主候选（`songmid` / `id` / `songId` / `hash` 取 id，`interval` 秒转毫秒，`extra` 保留 `songmid` 与 `hash` 供取址回填）。声明了 `musicSearch` 但没有搜索能力的脚本会抛自身错误，宿主按 `PLUGIN_HANDLER_ERROR` 上报。
- `lx.request(url, options, callback)`：返回中止函数（与桌面端一致，不是 Promise）。自动补 Chrome User-Agent；字符串 / `Uint8Array` / `ArrayBuffer` / 对象 body 分别透传、透传、透传、JSON 序列化；`form` 与 `formData` 走 `application/x-www-form-urlencoded`；回调签名为 `(err, { statusCode, statusMessage, headers, bytes, raw, body }, body)`，JSON 解析失败时 `body` 保留原字符串。
- `lx.utils.crypto`：`md5(str)`（hex）、`aesEncrypt(buffer, mode, key, iv)`、`rsaEncrypt(buffer, key)`（左补零到 128 字节后走 RSA_NO_PADDING）、`randomBytes(size)`；`lx.utils.buffer`：`from` / `bufToString`；`lx.utils.zlib`：`inflate` / `deflate`（返回 Promise）。另保留 `str2b64` / `b642str` / `buf2b64` / `b642buf` 四个编码转换工具。
- worker 内提供 `requestAnimationFrame` / `cancelAnimationFrame` / `performance.now` 兜底，脚本里做节流或动画不会被卡住。
