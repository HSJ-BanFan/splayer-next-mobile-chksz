# 外壳布局与设置界面的移动端适配

本文说明渲染层外壳（侧边栏、导航栏、播放栏）与设置界面在 Android 上的适配方式，以及按能力开关（`can(...)`）隐藏桌面专有功能的规则。桌面端为宽屏且能力全开，所有改动都以 `isCompact` / `can(...)` 分支隔离，桌面视觉与行为保持不变。

## 能力门控

门控统一走 `src/platform/capabilities.ts` 的 `can(capability)`，不在业务组件里散落 `platform === "android"` 判断。只有无法用能力表达的概念（如系统设置页、开发者工具）才判平台。

| 设置区块                                                 | 门控条件                                                                      |
| -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 桌面歌词、灵动岛歌词                                     | `can("desktopLyric")`、`can("dynamicIsland")`；外部歌词分类整体由三者任一决定 |
| 任务栏歌词                                               | `can("taskbarLyric")`（且仅 Windows）                                         |
| 快捷键分类                                               | `can("hotkey")`                                                               |
| AI 模型 / MCP                                            | `can("aiModel")`、`can("mcp")`                                                |
| 外部 API                                                 | `can("externalApi")`                                                          |
| 插件管理分类                                             | `can("plugins")`                                                              |
| 自动更新段、关于页检查更新按钮                           | `can("autoUpdate")`                                                           |
| 自动混音（过渡模式选项与参数）                           | `can("automix")`                                                              |
| 在线平台账号（平台登录、平台配置）                       | `can("onlinePlatform")`                                                       |
| 动态封面相关设置项                                       | `can("motionCover")`                                                          |
| 系统配置里的窗口项（无边框窗口、记忆窗口位置、关闭行为） | `can("windowControls")`                                                       |
| 听歌识曲入口（搜索框旁按钮与弹窗）                       | `can("audioCapture")`                                                         |
| 桌面窗口控制按钮（最小化/最大化/关闭）                   | `can("windowControls")`                                                       |

Android 上 `plugins` 与 `onlinePlatform` 均已置为 `true`：插件脚本在 Web Worker 沙箱运行（见 [plugins.md](./plugins.md)），网易云走渲染层纯 TS 实现（见 [online.md](./online.md)），因此「插件管理」与「平台账号」分类会正常出现

实现方式：

- `SettingCategory.visible()` 与 `SettingSection.visible()` 是既有机制，`SettingsSection.vue` 会跳过隐藏段，`SettingsMenu` 与设置搜索（`searchSettings.ts`）都只消费过滤后的分类，因此隐藏项不会出现在菜单、搜索结果与页面里
- `WindowControls.vue` 在组件内部按 `can("windowControls")` 关闭渲染，`PlayerTopBar`、`Onboarding`、`AgreementUpdate` 等复用点无需逐个改动
- 分类过滤在 `SettingsContent.vue` 的 `categories` computed 中完成，菜单与内容区因此始终一致

## 外壳布局

### 侧边栏

- 宽屏（≥ 1024px）保持原来的常驻侧栏，折叠逻辑不变
- 窄屏（`isCompact`）不再渲染常驻侧栏，改由 `SDrawer`（`side="left"`，宽度 `min(288px, 84vw)`）承载，`NavHeader` 左侧出现汉堡按钮唤起；抽屉内 `SideBar` 传 `hide-logo`，避免与抽屉标题重复品牌行，同时强制展开显示（不做图标窄栏）
- 路由变化时抽屉自动关闭，避免遮挡新页面
- 抽屉开启 `safe-area` 后，面板上下补 `env(safe-area-inset-top/bottom)`，内容不会被状态栏与手势条压住

### 播放栏与视口

- 播放栏外层追加 `pb-[env(safe-area-inset-bottom)]`，手势条不遮挡进度条与按钮；默认与 `sidebar-full` 布局给外层补面板底色，让留白条与播放栏同色（桌面 inset 为 0，无视觉差异；floating 布局不加底色，否则 `px-4` 留白会被染色）
- 主内容底部边距由 `mb-20` 改为 `mb-[calc(5rem+env(safe-area-inset-bottom))]`，与播放栏实际高度对齐
- 外壳根节点高度由 `h-screen` 改为 `h-dvh`，并补 `pt-[env(safe-area-inset-top)]`，移动端动态工具栏收起时不再出现视口跳动
- `index.html` 的 viewport 补 `viewport-fit=cover`，否则 `env(safe-area-inset-*)` 恒为 0；`global.css` 对 `html, body` 加 `overscroll-behavior: none`，关闭下拉刷新与边缘回弹
- 导航栏在窄屏隐藏前进/后退按钮（移动端无鼠标、返回由系统手势提供），搜索框与听歌识曲按钮在窄屏分别为 44px 命中区；搜索弹窗宽度改为 `calc(100vw - 24px)` 并下移顶部，底部键盘提示在窄屏隐藏
- 全局未新增 `will-change`，未新增大面积 `backdrop-filter`

### 触摸命中区

- 窄屏关键交互元素统一 `min-h-11` / `size 44`（44×44）：汉堡按钮、设置页返回按钮、搜索触发区、搜索结果行、设置项按钮
- 设置项右侧控件区在窄屏由固定 `w-50` 收窄为 `w-32`，行内边距同步收窄，避免文案与控件互相挤压

## 设置界面

- 宽屏：左栏分类菜单 + 右栏内容，与桌面完全一致
- 窄屏：改为页面式单栏。顶层是吸顶头部（标题 + 搜索框），未选分类时展示分类列表（含仓库与版本信息），选中分类后进入内容页并出现返回按钮；搜索框常驻顶部，结果以浮层出现
- `SDialog` 新增可选 `fullscreen` 属性（默认 `false`），全屏时铺满 `100dvh`、取消圆角与居中位移、补上下安全区；`SettingsDialog` 在窄屏传 `fullscreen`，桌面仍为 1024px × 75vh 居中弹窗
- 设置搜索使用过滤后的分类集合，被门控隐藏的分类不会被搜索命中

## Android 专有设置分类

新增分类 `android`（`settings.group.android`），仅在 Android 显示。存储、通知、曲库授权都是系统层概念，没有对应的能力开关，因此整类按平台隐藏。

| 段                     | 内容                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| `androidStorage`       | 缓存目录、一键清空文件缓存、下载目录（`can("download")` 时显示，桥接未实现时提示不支持） |
| `androidNotifications` | 通知与后台播放说明、跳转系统设置页（`can("backgroundPlayback")` 时显示）                 |
| `androidPlayback`      | 音频共存策略单选（默认打断后续播 / 实验性尽量同时播放）                                  |
| `androidLibrary`       | 授予曲库权限按钮，跳转系统设置页                                                         |

`window.api.system.openSettings(category?)` 由原生扩展 `storeExtensions.openAppSettings` 实现，缺失时方法内部只记录告警，不会抛错。下载目录读取对返回值做了字符串校验，因为 Android 桥接的 `download` 组是 stub，失败时返回的是响应对象而非路径。

## 关于页版本信息

`window.electron.process.versions` 在 Android 是占位值（`electron: "capacitor"`、`chrome` 为整条 UA、`node: "0"`）。关于页检测到 `platform === "android"` 或 `versions.electron === "capacitor"` 时：

- 环境信息改为展示 `__APP_VERSION__`（`settings.about.appVersion`），隐藏 Electron / Chromium / Node.js / V8 四个无意义项
- 操作系统一行保留（`osInfo` 由 Android 适配层按 UA 推断）
- 检查更新按钮按 `can("autoUpdate")` 隐藏，更新设置段同时隐藏

## i18n

新增键同时写入 `src/i18n/locales/zh-CN.json` 与 `en-US.json`：

- `nav.openSidebar`
- `settings.group.android`
- `settings.section.androidStorage`、`settings.section.androidNotifications`、`settings.section.androidPlayback`、`settings.section.androidLibrary`
- `settings.androidStoragePanel.*`、`settings.androidBackgroundPanel.*`、`settings.androidAudioMode.*`、`settings.androidLibraryPermission.*`
- `settings.about.appVersion`

复用了既有键 `settings.cacheDir.label`、`settings.downloadDir.label/change`、`settings.fileClearAll.*`，不重复造词。

## 验证

```bash
corepack pnpm typecheck:web > typecheck-shell.log 2>&1; echo "exit=$?"
```

桌面回归检查点：宽屏下侧栏常驻且可折叠、导航栏前进/后退与窗口控制按钮正常、播放栏位置与高度不变、设置弹窗仍为居中 1024×75vh、关于页仍显示 Electron/Chromium 版本、设置菜单与搜索结果与改动前一致。
