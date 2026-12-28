<div align="center">

<img src="public/icons/favicon.png" alt="SPlayer-Next" width="88" height="88" />

<h1>SPlayer-Next 安卓版</h1>

<p>支持本地、在线音乐与逐字歌词</p>

[![Release](https://img.shields.io/github/v/release/HSJ-BanFan/splayer-next-mobile-chksz?color=fe7971)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest)
[![Android](https://img.shields.io/badge/Android-8.0%2B-586069)](#安装)
[![License](https://img.shields.io/badge/License-AGPL--3.0-586069)](LICENSE)

[下载 APK](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest) · [English](README.md) · **简体中文**

</div>

基于 [SPlayer-Next-Mobile](https://github.com/LiuyeStudio/SPlayer-Next-Mobile) 的社区构建，内置 ChKSz 音源插件与网易云心动模式，独立维护，非上游官方发行版。

## 界面

点击底部播放栏展开播放页，左右滑动切换封面与歌词。

<table align="center">
  <tr>
    <td align="center">
      <a href="docs/readme/assets/player.png"><img src="docs/readme/assets/player.png" alt="孤勇者播放页" width="260" /></a><br />
      <sub>播放页</sub>
    </td>
    <td align="center">
      <a href="docs/readme/assets/lyrics.png"><img src="docs/readme/assets/lyrics.png" alt="孤勇者逐字歌词页" width="260" /></a><br />
      <sub>逐字歌词</sub>
    </td>
  </tr>
</table>

<details>
<summary>搜索与插件</summary>

<table align="center">
  <tr>
    <td align="center">
      <a href="docs/readme/assets/search.png"><img src="docs/readme/assets/search.png" alt="网易云音乐搜索结果" width="260" /></a><br />
      <sub>平台搜索</sub>
    </td>
    <td align="center">
      <a href="docs/readme/assets/plugins.png"><img src="docs/readme/assets/plugins.png" alt="ChKSz 插件管理与晴天迷你播放器" width="260" /></a><br />
      <sub>插件管理</sub>
    </td>
  </tr>
</table>

</details>

截图为 v1.3.2 在 Android 15 模拟器中运行的实际界面，使用《孤勇者》《晴天》测试。[歌词动图](docs/readme/assets/lyrics-motion.gif) · [素材说明](docs/readme/media.md)

## 特点

- 支持 LRC、增强 LRC、QRC、YRC、TTML，提供逐字高亮、翻译和歌词偏移，效果取决于歌词源
- 悬浮歌词可拖动、锁定，支持横竖排与样式调整
- 原生后台播放，支持队列续播、通知栏和锁屏媒体控制
- 本地曲库按专辑、歌手、文件夹浏览，也可连接 Subsonic 系、Jellyfin、Emby 音乐服务器
- 内置网易云、QQ 音乐、酷狗、酷我、咪咕搜索，可通过兼容音源插件扩展
- 网易云心动模式根据种子曲续推推荐，退出后恢复原队列；需要登录并有可用的喜欢歌单
- 睡眠定时、倍速与音调、播放历史、浅色与深色主题

界面支持简体中文、繁體中文、English、日本語。

## 安装

需要 **Android 8.0 及以上**。从 [GitHub Releases](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest) 下载：

- [arm64-v8a](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-arm64-v8a.apk)：大多数手机
- [universal](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-universal.apk)：不确定架构时使用

其他架构见 Release 页面，可用 [SHA256SUMS.txt](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SHA256SUMS.txt) 核对文件。Android 13 及以上需授予通知权限；后台播放受系统电池策略影响。

> 本构建与上游包名同为 `com.splayer.next`，但签名不同，无法直接覆盖安装。切换前请保存需要的数据，卸载旧包会清除其应用数据。

## ChKSz 插件

内置的 [ChKSz 音源插件](https://github.com/HSJ-BanFan/splayer-chksz-plugin) 默认启用，可在 **设置 → 插件管理** 中配置或停用，也可导入其他兼容脚本。

应用不附带 API Key。默认开启的波点（酷我接口）兜底可无 Key 尝试；使用 ChKSz API 搜索与解析需填写自己的 Key，详见[配置说明](https://github.com/HSJ-BanFan/splayer-chksz-plugin#用安卓移动端快速体验)。播放通常先尝试官方取址，再由插件兜底，歌曲与音质可用性取决于渠道。

插件不附带音乐、会员或版权授权，第三方网络请求与许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 开发

需要 Node.js 24+、pnpm 12+、JDK 21、Android SDK 37 及构建工具，Gradle 使用仓库内的 wrapper。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm android:sync
cd android
./gradlew :app:assembleDebug
```

`--ignore-scripts` 用于跳过桌面 Electron 原生模块重建。开发约定见 [AGENTS.md](AGENTS.md)，架构、插件兼容性和设备验证见 [Android 文档](docs/android)。

## 鸣谢与许可

感谢 [SPlayer](https://github.com/SPlayer-Dev/SPlayer)、[SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer-Next) 与 [SPlayer-Next-Mobile](https://github.com/LiuyeStudio/SPlayer-Next-Mobile)。本仓库与上游无隶属或背书关系，上游更新不会自动同步。

项目采用 [AGPL-3.0](LICENSE)，内置 ChKSz 插件采用 MIT 许可。
