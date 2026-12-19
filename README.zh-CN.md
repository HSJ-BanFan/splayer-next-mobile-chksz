<div align="center">

<img alt="SPlayer-Next" width="120" height="120" src="public/icons/favicon.png" />

<h2>SPlayer-Next 安卓版</h2>

<p>一个以歌词为核心的安卓音乐播放器</p>

[![Release](https://img.shields.io/github/v/release/HSJ-BanFan/splayer-next-mobile-chksz)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest)
[![License](https://img.shields.io/github/license/HSJ-BanFan/splayer-next-mobile-chksz)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/blob/main/LICENSE)
[![Stars](https://img.shields.io/github/stars/HSJ-BanFan/splayer-next-mobile-chksz)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/stargazers)

[English](./README.md) | **简体中文**

</div>

---

> **社区分发说明**：本仓库是基于 SPlayer-Next-Mobile 的社区构建版本，随安装包内置开源
> **ChKSz 音源插件**（`chksz.splayer-source`，MIT 许可，默认启用，可在「设置 → 插件」中停用），
> 并移植了网易云**心动模式**。本构建不是 SPlayer-Next / SPlayer-Next-Mobile 的官方发布版本，
> 与 SPlayer-Dev、LiuyeStudio 无隶属或背书关系。第三方许可与网络服务说明见
> [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

> 本项目的原始发布地址只有 GitHub，其他渠道均为第三方转载发布，与本项目无关！

## 为什么内置 ChKSz 音源插件？

**播放器负责界面、歌词和音频播放，音源插件负责向第三方服务查询歌曲播放地址。**
本社区构建内置 [ChKSz 音源插件](https://github.com/HSJ-BanFan/splayer-chksz-plugin)，
是为了让用户安装 APK 后就能体验音源插件与播放器的配合，不必再找脚本、下载并手动导入。

- **它补充什么**：为网易云音乐、QQ 音乐和酷狗音乐曲目补充播放地址；渠道可用时，也提供插件搜索及歌词、封面兜底
- **何时用到它**：播放内置平台曲目时，通常先尝试官方取址，再由插件兜底；插件搜索是独立入口，不代表每首歌都由 ChKSz 解析，也不会把已取得的官方完整地址自动升级到更高音质
- **是否需要 Key**：应用不附带 ChKSz API Key。插件的「波点免费源兜底（酷我接口）」默认开启，无 Key 可先尝试这条渠道；使用 ChKSz API 的解析、搜索等功能需配置自己的 Key，受服务额度与可用性限制
- **是否必须使用**：插件默认启用，可在「设置 → 插件」中查看配置或停用。不使用它也可以播放本地音乐、连接自建流媒体服务器，或使用其他兼容插件

**快速体验**：[下载并安装最新版 APK](#安装) → 在「设置 → 插件」确认 ChKSz 已启用 →
回到搜索页搜索网易云、QQ 音乐或酷狗曲目并尝试播放。需要 ChKSz 渠道时，
再按 [插件上手说明](https://github.com/HSJ-BanFan/splayer-chksz-plugin#用安卓移动端快速体验) 配置个人 Key。

> 内置插件不等于附带音乐文件、平台会员或版权授权，也不保证所有歌曲、全部音质都能播放。
> 请求由设备发往第三方服务；开启波点兜底时会发送歌名、歌手及匹配后的歌曲 ID。
> 仅使用你有权访问的内容，网络与许可说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 功能

### 播放

- 基于 Media3 / ExoPlayer，注册真实 `MediaSession`：锁屏、通知栏、蓝牙耳机、车机上的播放控制都能用
- 前台服务保活：切后台、渲染进程按播放会话保持不被回收，WebView 被系统回收后播放不中断，回到应用自动接管仍在运行的播放会话
- 通知栏媒体控制、队列感知的上一首/下一首、可配置的切歌行为
- 倍速/音调、睡眠定时、播放模式（列表/单曲/随机）、播放历史

### 歌词

- 支持 LRC、增强 LRC、QRC、YRC、TTML，逐字高亮与翻译
- 本地同名 `.lrc`、内嵌歌词、在线歌词，支持单曲偏移
- **桌面歌词浮窗**：可拖动、可锁定、悬浮在其他应用之上；横排/竖排、字号/颜色/描边可调，长句按演唱进度自动滚动，切句动画平滑
- 通知栏歌词（歌词作标题模式）

### 音乐库

- MediaStore 扫描与增量更新，文件夹、专辑、艺术家视图
- 本地歌单存入 SQLite，收藏、播放次数统计
- 封面取自标签，按显示尺寸缓存缩略图

### 流媒体

- Subsonic 系（Navidrome / OpenSubsonic / Airsonic / Gonic / LMS）、Jellyfin、Emby
- 服务端搜索、歌单、收藏、回传播放状态；凭据经 Android Keystore 加密存储
- 索引同步进 SQLite，按快照原子切换，同步失败不会清空已有索引

### 在线音乐

- 网易云音乐、QQ 音乐、酷狗、酷我、咪咕，经插件平台层接入
- 扫码/手机号/导入 Cookie 登录，搜索、专辑/艺术家/歌单浏览、每日推荐
- 内置开源 **ChKSz 音源插件**（默认启用，可在「设置 → 插件」停用）：优先走官方接口，官方不可用时由插件补齐取址、搜索、歌词与封面
- **心动模式**（网易云原生）：种子歌曲置顶、AI 推荐、列表内自动续推「更多推荐」并以分隔条区分，退出时恢复原队列
- 安卓端各平台能力有差异，见 [docs/android/platforms.md](docs/android/platforms.md)

### 听歌识曲

- 采集系统播放的声音（Android 10+）或内置麦克风，取一段音频做在线指纹匹配
- 识别结果可直接在应用内播放或搜索

### 其他

- 声明式设置架构，Material 3 配色的浅色/深色主题
- 在线音源与脚本插件机制，随安装包内置 ChKSz 音源插件
- 搜索页保留内置平台 tab，并单独提供带音源下拉的插件入口，与桌面端交互一致；平台顺序与显隐可在设置中调整
- 更新检查、外链跳转、可选音质的下载
- 四种界面语言（简体中文 / 繁體中文 / English / 日本語），首次启动跟随系统语言，插件可继续扩展；
  加速镜像下载默认关闭，需在设置里确认风险后才启用

## 插件

在线音源与控制类扩展都是用户自己安装的 JavaScript 插件，脚本格式与桌面版一致，并且兼容
**LX Music 音源脚本**——现成的 LX 脚本不用改就能跑。

- **音源插件**：通过 `splayer.register({ sources })` 或 LX 接口声明音源，响应搜索、取址、
  歌词与封面请求
- **控制类插件**：注册事件、控制项、设置与菜单，并在设置里获得独立页面
- **语言插件**：通过 `splayer.register({ locales })` 给界面加语言，语言选择器里与内置四种并排；
  插件停用或卸载后该语言随之消失，详见 [docs/android/plugins.md](docs/android/plugins.md)

安装方式有四种：导入本地 `.js` 文件、粘贴 URL、在设置 → 插件里的内置市场中挑选，或在系统里用本应用打开 `.js` 文件（自动导入）。

市场数据来自公开索引仓库 [LiuyeStudio/SPlayer-Plugins](https://github.com/LiuyeStudio/SPlayer-Plugins)
与上游 [SPlayer-Dev/plugins](https://github.com/SPlayer-Dev/plugins)：设置 → 插件 → 插件索引里可增删、
停用索引，多个索引并发拉取后按插件 ID 合并，靠前的优先，单个索引拉不动不影响其余。

脚本运行在 Web Worker 沙箱中，不进入页面、也不进入原生代码。沙箱只注入 `splayer`、`lx`、
`Buffer` 与 `console`：

- 网络请求只能走 `splayer.request` / `lx.request`，复用应用的 HTTP 栈与 Cookie，受权限与超时约束
- `crypto` / `zlib` / `buffer` 是纯 JS 实现，需要 md5 / sha / AES / RSA / inflate 的脚本无需 Node
- 权限 `network` / `control` / `ui` / `library` / `api` 按插件授予，可在插件详情页关闭

桌面端由主进程完成的能力在安卓上存在差异：

| 能力                                             | 安卓端                           |
| ------------------------------------------------ | -------------------------------- |
| `require()` / Node 内置模块（`fs`、`process`）   | 不可用                           |
| `splayer.music.searchOnline`、`splayer.api.call` | 不支持，需脚本自行发请求         |
| `arraybuffer` 响应                               | 支持真实字节（原生 base64 回传） |
| AES 模式                                         | 仅 CBC / ECB（128 / 192 / 256）  |
| RSA                                              | 仅 PKCS#1 v1.5 公钥加密          |
| `splayer.notify`                                 | 降级为应用内 toast               |

播放事件（`trackChange` / `lineChange` / `positionSync`）目前只登记、不下发。完整的兼容性对照
见 [docs/android/plugins.md](docs/android/plugins.md)。

## 系统要求

- Android 8.0（API 26）及以上
- 听歌识曲的「桌面音频」需要 Android 10（API 29）及以上
- Android 13 及以上需要授予通知权限才能显示媒体控制
- 国产 ROM 建议把本应用加入电池优化白名单，否则激进的后台清理仍可能中断播放

## 安装

从 [最新 Release](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest) 下载与设备架构匹配的 APK 安装。侧载需要允许「安装未知来源应用」。

> **签名说明**：本仓库使用自有的发布签名密钥，与上游 SPlayer-Next-Mobile 官方安装包签名不同。虽然包名仍为 `com.splayer.next`，但若设备上已安装上游官方包，会因签名不一致无法直接覆盖，请先卸载旧版本（会清除应用数据）再安装。

以下链接始终下载**最新正式版**：大多数手机选 **arm64-v8a**，不确定架构时选 **universal**。发布流程自动提供固定名称的安装包，后续发版不需要修改这里的下载链接。

| 安装包                                                                                                                                   | 适用架构                           |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| [arm64-v8a（点击下载）](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-arm64-v8a.apk)     | 64 位 ARM，2017 年后的绝大多数手机 |
| [armeabi-v7a（点击下载）](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-armeabi-v7a.apk) | 32 位 ARM，较老的设备              |
| [x86_64（点击下载）](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-x86_64.apk)           | x86_64 模拟器与平板                |
| [x86（点击下载）](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-x86.apk)                 | x86 模拟器与平板                   |
| [universal（点击下载）](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-universal.apk)     | 全架构通用，体积最大               |

[下载 SHA-256 校验文件](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SHA256SUMS.txt)，可用于核对安装包是否完整。

### 国内下载（加速镜像）

建议优先从 [最新 Release](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest) 直链下载。如 GitHub 访问困难，可在完整 Release 资源地址前拼接第三方加速代理前缀（例如 [ghfast.top](https://ghfast.top/)），或使用应用内「设置 → 其他设置 → 加速镜像」功能——该功能默认关闭，开启前会提示第三方代理风险。第三方代理无法验证包体是否被替换或篡改，请自行核对校验值。

## 从源码构建

需要 Node.js 20+、pnpm、JDK 21、Android SDK（platform 37 + build-tools）、Gradle 9。

```bash
pnpm install

# 前端产物 + Capacitor 同步
pnpm android:build        # vite build --config vite.config.android.ts
pnpm android:sync         # 构建并 cap sync android

# 调试包
cd android && ./gradlew :app:assembleDebug

# 发布包（需要 android/keystore.properties）
cd android && ./gradlew :app:assembleRelease
```

`android/keystore.properties`（不入库）需要 `storeFile`、`storePassword`、`keyAlias`、`keyPassword` 四项，参考 `android/keystore.properties.example`。

常用检查：

```bash
pnpm typecheck            # tsc + vue-tsc
pnpm lint                 # eslint
pnpm test                 # node 测试 + vitest
```

## 目录结构

```
src/                     Vue 3 渲染层（页面、组件、store、服务）
  platform/android/      安卓平台适配层，实现桌面版同名接口
android/app/src/main/    Kotlin 侧：Capacitor 插件、ExoPlayer 播放会话、
                         歌词浮窗、MediaStore 音乐库、流媒体传输
shared/                  跨进程类型、默认值、契约
docs/android/            架构、播放、音乐库、流媒体、播放页设计说明
tools/probe/             本地真机排查脚本（不属于应用本体）
```

渲染层是纯 Vue 3 应用；播放、音乐库、流媒体传输、歌词浮窗、识曲采集这些平台相关能力，
统一通过 `src/platform/android/` 适配层与 Capacitor 插件注入，共享服务保持平台无关。

## 文档

安卓相关的设计说明在 [docs/android](docs/android)，建议从
[architecture.md](docs/android/architecture.md) 开始，再看
[playback.md](docs/android/playback.md)、[library.md](docs/android/library.md)、
[streaming.md](docs/android/streaming.md)、[player-ui.md](docs/android/player-ui.md)，插件运行时见
[plugins.md](docs/android/plugins.md)。

## 参与开发

欢迎提 PR。为了 PR 能顺利合并，需要注意以下几点：

- 添加新功能的 PR：建议在提交前先创建 Issue 说明，以确认这个功能是否确实需要
- 修复 bug 的 PR：请提供修复前后的说明及重现方式
- 其他类型的 PR：适当附上说明

贡献代码步骤：

1. 参照[从源码构建](#从源码构建)设置开发环境
2. Fork 并克隆本仓库代码，切换至 `dev` 分支进行开发
3. 提交 PR 至 `dev` 分支

仓库约定：

- 注释与提交信息遵循仓库约定（Conventional Commits + 中文摘要，如 `fix: 修复后台切歌后歌词不刷新`）
- 提交前跑 `pnpm typecheck`、`pnpm lint`、`pnpm test` 与 Prettier
- 新增原生能力：在 `android/app/src/main/java/com/splayer/next/plugins/` 下加 Capacitor 插件，
  并在 `src/platform/android/` 补对应适配器

## 鸣谢

感谢最初的 [SPlayer](https://github.com/SPlayer-Dev/SPlayer) 与
[SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer-Next) 项目——本应用的设计、界面思路与
歌词引擎都源于它们。

本应用按自己的节奏演进：会加入安卓特有的能力，行为也可能与上游不同。上游的新功能与修复
**不会**自动合并过来，上游发了什么，这个应用不一定会有。

## 许可

见 [LICENSE](LICENSE)。
