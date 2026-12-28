<div align="center">

<img src="public/icons/favicon.png" alt="SPlayer-Next" width="88" height="88" />

<h1>SPlayer-Next for Android</h1>

<p>Local and online music with word-synced lyrics</p>

[![Release](https://img.shields.io/github/v/release/HSJ-BanFan/splayer-next-mobile-chksz?color=fe7971)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest)
[![Android](https://img.shields.io/badge/Android-8.0%2B-586069)](#install)
[![License](https://img.shields.io/badge/License-AGPL--3.0-586069)](LICENSE)

[Download APK](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest) · **English** · [简体中文](README.zh-CN.md)

</div>

A community build based on [SPlayer-Next-Mobile](https://github.com/LiuyeStudio/SPlayer-Next-Mobile), with bundled ChKSz and NetEase Heart Mode. Maintained independently, this is not an official upstream release.

## Screenshots

Tap the bottom player to open the playback page. Swipe between the cover and lyrics.

<table align="center">
  <tr>
    <td align="center">
      <a href="docs/readme/assets/player.png"><img src="docs/readme/assets/player.png" alt="Lonely Warrior playback page" width="260" /></a><br />
      <sub>Player</sub>
    </td>
    <td align="center">
      <a href="docs/readme/assets/lyrics.png"><img src="docs/readme/assets/lyrics.png" alt="Lonely Warrior word-synced lyrics" width="260" /></a><br />
      <sub>Lyrics</sub>
    </td>
  </tr>
</table>

<details>
<summary>Search and plugins</summary>

<table align="center">
  <tr>
    <td align="center">
      <a href="docs/readme/assets/search.png"><img src="docs/readme/assets/search.png" alt="NetEase Music search results" width="260" /></a><br />
      <sub>Platform search</sub>
    </td>
    <td align="center">
      <a href="docs/readme/assets/plugins.png"><img src="docs/readme/assets/plugins.png" alt="ChKSz plugin manager with Sunny Day in the mini player" width="260" /></a><br />
      <sub>Plugin manager</sub>
    </td>
  </tr>
</table>

</details>

Actual v1.3.2 screenshots from an Android 15 emulator, tested with **孤勇者 (Lonely Warrior)** and **晴天 (Sunny Day)**. The interface is in Simplified Chinese. [Lyrics animation](docs/readme/assets/lyrics-motion.gif) · [Media notes](docs/readme/media.md)

## Features

- LRC, enhanced LRC, QRC, YRC and TTML, with word highlighting, translations and lyric offset when the source provides them
- Floating lyrics with drag, lock, horizontal/vertical layouts and style controls
- Native background playback, queue continuation, notification and lock-screen controls
- Local music by album, artist and folder, plus Subsonic-family, Jellyfin and Emby music servers
- Built-in NetEase, QQ Music, Kugou, Kuwo and Migu searches, with compatible source plugins for additional sources
- NetEase Heart Mode recommendations from a seed track, with previous-queue restoration on exit. Requires login and a usable liked playlist
- Sleep timer, speed and pitch controls, playback history, light and dark themes

The interface supports 简体中文, 繁體中文, English and 日本語.

## Install

Requires **Android 8.0 or newer**. Download from [GitHub Releases](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest):

- [arm64-v8a](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-arm64-v8a.apk): most phones
- [universal](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-universal.apk): use if unsure of your architecture

Other architectures are on the release page. Verify files with [SHA256SUMS.txt](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SHA256SUMS.txt). Android 13 and newer need notification permission. System battery restrictions can affect background playback.

> This build uses the same `com.splayer.next` package ID as upstream, with a different signing key. It cannot update an upstream installation in place. Preserve any data you need before switching; uninstalling the old package clears its app data.

## ChKSz plugin

The bundled [ChKSz source plugin](https://github.com/HSJ-BanFan/splayer-chksz-plugin) is enabled by default. Configure or disable it in **Settings → Plugins**, or import another compatible script.

No API Key is included. The default-enabled Bodian fallback through the Kuwo API can be tried without a Key. ChKSz API search and resolution require your own Key; see the [setup guide](https://github.com/HSJ-BanFan/splayer-chksz-plugin#用安卓移动端快速体验). Playback usually tries official URLs before plugin fallback. Track and quality availability depend on the channel.

The plugin includes no music files, subscriptions or copyright authorization. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for network-service details and licenses.

## Development

Use Node.js 24+, pnpm 12+, JDK 21 and Android SDK 37 with its build tools. Gradle uses the repository wrapper.

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm android:sync
cd android
./gradlew :app:assembleDebug
```

`--ignore-scripts` skips the desktop Electron native-module rebuild. See [AGENTS.md](AGENTS.md) for development conventions and the [Android docs](docs/android) for architecture, plugin compatibility and device testing.

## Credits and license

Thanks to [SPlayer](https://github.com/SPlayer-Dev/SPlayer), [SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer-Next) and [SPlayer-Next-Mobile](https://github.com/LiuyeStudio/SPlayer-Next-Mobile). This repository is not affiliated with or endorsed by upstream. Upstream updates are not imported automatically.

The project uses [AGPL-3.0](LICENSE); the bundled ChKSz plugin uses MIT.
