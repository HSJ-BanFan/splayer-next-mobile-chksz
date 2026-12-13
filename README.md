<div align="center">

<img alt="SPlayer-Next" width="120" height="120" src="public/icons/favicon.png" />

<h2>SPlayer-Next for Android</h2>

<p>A music player for Android built around lyrics.</p>

[![Release](https://img.shields.io/github/v/release/LiuyeStudio/SPlayer-Next-Mobile)](https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases)
[![License](https://img.shields.io/github/license/LiuyeStudio/SPlayer-Next-Mobile)](https://github.com/LiuyeStudio/SPlayer-Next-Mobile/blob/main/LICENSE)
[![Stars](https://img.shields.io/github/stars/LiuyeStudio/SPlayer-Next-Mobile)](https://github.com/LiuyeStudio/SPlayer-Next-Mobile/stargazers)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

> The only official release channel for this project is GitHub. Packages found on any other
> channel are third-party reposts and have nothing to do with this project.

## Features

### Playback

- Media3 / ExoPlayer playback with a real `MediaSession`, so the system lock screen, notification, Bluetooth controls and Android Auto-style surfaces all work
- Background playback with a foreground service; the renderer is kept alive while a session is active, and playback survives the app being backgrounded or its WebView being reclaimed
- Notification media controls, playlist-aware next/previous, configurable skip behavior
- Volume/speed/pitch, sleep timer, play-mode (list / single / shuffle), playback history

### Lyrics

- LRC, enhanced LRC, QRC, YRC and TTML; word-by-word highlighting with translations
- Local sidecar `.lrc` / embedded lyrics / online lyrics, with per-track offset
- **Desktop lyric overlay** — a floating, draggable, lockable lyric window that sits on top of other apps, supports horizontal and vertical layouts, font scaling, colors and stroke, auto-scroll for long lines, and smooth line transitions
- Notification lyric (lyric-as-title mode)

### Library

- MediaStore scanning with incremental updates, folder browsing, album/artist views
- Local playlists stored in SQLite, favorites, play counts
- Cover art from tags, with a size-aware thumbnail cache

### Streaming

- Subsonic family (Navidrome / OpenSubsonic / Airsonic / Gonic / LMS), Jellyfin and Emby
- Server-side search, playlists, favorites and scrobbling; credentials encrypted with Android Keystore-backed storage
- Indexes synced into SQLite, atomic snapshot swap so a failed sync never wipes your library

### Online music

- NetEase Cloud Music, QQ Music, Kugou, Kuwo and Migu through the plugin platform layer
- Login (QR / phone / cookie import), search, album/artist/playlist browsing, daily recommendations
- Platform capabilities differ on Android — see [docs/android/platforms.md](docs/android/platforms.md)

### Recognition

- "Listen and identify" the current track or the microphone, then match against an online fingerprint service
- Desktop audio capture (Android 10+) or built-in microphone

### Other

- Declarative settings schema, light/dark themes with Material 3 color roles
- Plugin system for online sources and scripts
- The search platform switcher can be reordered, hidden or reset in Settings; plugin-provided platforms take part too
- Toast/update-check, external links, downloads with quality selection

### Languages

The interface ships in four languages, listed in the in-app language picker (Settings → General):

| Language               | Locale code |
| ---------------------- | ----------- |
| English                | `en-US`     |
| 简体中文 (Simplified)  | `zh-CN`     |
| 繁體中文 (Traditional) | `zh-TW`     |
| 日本語 (Japanese)      | `ja-JP`     |

On first launch the language follows the system locale (`zh-Hant`, `zh-TW/HK/MO` → 繁體中文, other
`zh-*` → 简体中文, `ja-*` → 日本語, everything else → English). An explicit choice in the picker
wins and is kept across updates.

The list is not closed: a plugin can ship its own interface language through
`splayer.register({ locales })`, and it then appears in the same picker next to the built-in
entries. A plugin language lives and dies with its plugin — disabling or removing the plugin drops
it from the picker and falls back to 简体中文 if it was selected. See
[docs/android/plugins.md](docs/android/plugins.md) for the declaration format.

## Plugins

Online sources and control extensions are user-installable JavaScript plugins. The script format
is the same as on the desktop build, including **LX Music source scripts** — existing LX scripts
run here without modification.

- **Source plugins** declare one or more music sources (via `splayer.register({ sources })` or the
  LX API) and answer search, stream URL, lyric and cover requests
- **Control plugins** register events, controls, settings and menus, and get a page in Settings

Four ways to install: import a local `.js` file, paste a URL, browse the built-in plugin market
under Settings → Plugins, or open a `.js` file with this app from your file manager or browser
(audio-source scripts are imported automatically).

Market entries come from the public index repositories
[LiuyeStudio/SPlayer-Plugins](https://github.com/LiuyeStudio/SPlayer-Plugins) and the upstream
[SPlayer-Dev/plugins](https://github.com/SPlayer-Dev/plugins). Settings → Plugins → Plugin sources
lets you add, remove and disable indexes: all enabled indexes are fetched concurrently, merged by
plugin ID with earlier indexes winning, and one failing index never hides the others.

Scripts run in a Web Worker sandbox — never in the page and never in native code. The sandbox
exposes `splayer`, `lx`, `Buffer` and `console`, and nothing else:

- Network access only through `splayer.request` / `lx.request`, which reuses the app's HTTP stack
  and cookies and is subject to permission checks and timeouts
- `crypto` / `zlib` / `buffer` are pure-JS implementations, so plugins that need md5 / sha / AES /
  RSA / inflate work without Node
- Permissions `network` / `control` / `ui` / `library` / `api` are granted per plugin and can be
  revoked on the plugin detail page

Android differs from the desktop build where the desktop main process was doing the work:

| Capability                                       | Android                                |
| ------------------------------------------------ | -------------------------------------- |
| `require()` / Node built-ins (`fs`, `process`)   | Not available                          |
| `splayer.music.searchOnline`, `splayer.api.call` | Unsupported — request the API yourself |
| `arraybuffer` responses                          | Degraded to UTF-8 text bytes           |
| AES modes                                        | CBC / ECB only (128 / 192 / 256)       |
| RSA                                              | PKCS#1 v1.5 public-key encryption only |
| `splayer.notify`                                 | Falls back to an in-app toast          |

Playback events (`trackChange` / `lineChange` / `positionSync`) are registered but not dispatched
yet. The full compatibility matrix lives in [docs/android/plugins.md](docs/android/plugins.md).

## Requirements

- Android 8.0 (API 26) or newer
- Android 10 (API 29) or newer for desktop-audio capture in recognition
- Notification permission (Android 13+) for media controls
- Battery optimization exemption recommended on Chinese OEM ROMs, otherwise aggressive process killers may stop background playback

## Install

Download the APK matching your device architecture from [Releases](https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases) and install it. Packages are signed with the project release key; sideloading requires allowing installs from unknown sources.

| Package                              | Architecture                         |
| ------------------------------------ | ------------------------------------ |
| `SPlayer-Next-1.2.2-arm64-v8a.apk`   | 64-bit ARM, most phones since 2017   |
| `SPlayer-Next-1.2.2-armeabi-v7a.apk` | 32-bit ARM, older devices            |
| `SPlayer-Next-1.2.2-x86_64.apk`      | x86_64 emulators and tablets         |
| `SPlayer-Next-1.2.2-x86.apk`         | x86 emulators and tablets            |
| `SPlayer-Next-1.2.2-universal.apk`   | Every architecture, largest download |

### Mainland China mirror (GitHub accelerators)

> **Use with caution.** Accelerator links are relayed by third-party proxies, so the downloaded package cannot be verified against the GitHub asset and may have been replaced or modified. Prefer downloading from [Releases](https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases) directly; use a mirror only when GitHub is unreachable.

The links below are forwarded by GitHub accelerator proxies; packages are identical to the Releases assets. If one prefix is unavailable, try the other or download the GitHub asset directly. In-app accelerated download is **off by default**: enabling it in Settings → Other → accelerator mirrors shows a risk confirmation, and the updater then walks the configured list in order.

| Package                              | ghfast.top                                                                                                                          | gh-proxy.com                                                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `SPlayer-Next-1.2.2-arm64-v8a.apk`   | <https://ghfast.top/https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/SPlayer-Next-1.2.2-arm64-v8a.apk>   | <https://gh-proxy.com/https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/SPlayer-Next-1.2.2-arm64-v8a.apk>   |
| `SPlayer-Next-1.2.2-armeabi-v7a.apk` | <https://ghfast.top/https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/SPlayer-Next-1.2.2-armeabi-v7a.apk> | <https://gh-proxy.com/https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/SPlayer-Next-1.2.2-armeabi-v7a.apk> |
| `SPlayer-Next-1.2.2-x86_64.apk`      | <https://ghfast.top/https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/SPlayer-Next-1.2.2-x86_64.apk>      | <https://gh-proxy.com/https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/SPlayer-Next-1.2.2-x86_64.apk>      |
| `SPlayer-Next-1.2.2-x86.apk`         | <https://ghfast.top/https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/SPlayer-Next-1.2.2-x86.apk>         | <https://gh-proxy.com/https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/SPlayer-Next-1.2.2-x86.apk>         |
| `SPlayer-Next-1.2.2-universal.apk`   | <https://ghfast.top/https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/SPlayer-Next-1.2.2-universal.apk>   | <https://gh-proxy.com/https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/SPlayer-Next-1.2.2-universal.apk>   |

## Build from source

Prerequisites: Node.js 20+, pnpm, JDK 21, Android SDK with platform 37 and build-tools, Gradle 9.

```bash
pnpm install

# web assets + Capacitor sync
pnpm android:build        # vite build --config vite.config.android.ts
pnpm android:sync         # build + cap sync android

# debug
cd android && ./gradlew :app:assembleDebug

# release (needs android/keystore.properties)
cd android && ./gradlew :app:assembleRelease
```

`android/keystore.properties` (not committed) must define `storeFile`, `storePassword`, `keyAlias`, `keyPassword`; see `android/keystore.properties.example`.

Useful checks:

```bash
pnpm typecheck            # tsc + vue-tsc
pnpm lint                 # eslint
pnpm test                 # node tests + vitest
```

## Project structure

```
src/                     Vue 3 renderer (pages, components, stores, services)
  platform/android/      Android adapters implementing the shared interfaces
android/app/src/main/    Kotlin side: Capacitor plugins, ExoPlayer session,
                         lyric overlay window, MediaStore library, streaming
shared/                  Cross-process types, defaults, contracts
docs/android/            Architecture, playback, library, streaming, player UI notes
tools/probe/             Local device inspection helpers (not part of the app)
```

The renderer is plain Vue 3; everything platform-specific (playback, library, streaming
transport, lyric overlay, recognition capture) is injected through `src/platform/android/`
adapters and Capacitor plugins, so shared services stay platform-agnostic.

## Documentation

Android-specific design notes live in [docs/android](docs/android) — start with
[architecture.md](docs/android/architecture.md), then [playback.md](docs/android/playback.md),
[library.md](docs/android/library.md), [streaming.md](docs/android/streaming.md) and
[player-ui.md](docs/android/player-ui.md), then the plugin runtime in
[plugins.md](docs/android/plugins.md).

## Contributing

Pull requests are welcome. To make one easy to merge:

- New feature: open an issue before writing code, so we can confirm the feature is actually
  wanted
- Bug fix: describe how the bug shows up and how to reproduce it, plus the behaviour before and
  after the fix
- Anything else: include a short explanation of what the change does

Workflow:

1. Set up the development environment as described in [Build from source](#build-from-source)
2. Fork and clone the repository, then switch to the `dev` branch
3. Open the pull request against the `dev` branch

Conventions:

- Comments and commit messages follow the repository conventions (Chinese summary in
  Conventional Commits, e.g. `fix: 修复后台切歌后歌词不刷新`)
- Run `pnpm typecheck`, `pnpm lint`, `pnpm test` and Prettier before committing
- New native capability: add a Capacitor plugin under `android/app/src/main/java/com/splayer/next/plugins/`
  and a matching adapter in `src/platform/android/`

## Acknowledgements

Thanks to the original [SPlayer](https://github.com/SPlayer-Dev/SPlayer) and
[SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer-Next) projects for the design,
interface work and lyric engine ideas this app started from.

This app is maintained as its own line of development: it adds Android-specific features and
may behave differently from upstream. Upstream releases are **not** merged automatically — new
features and fixes land here on their own schedule, so what ships upstream will not necessarily
appear in this app.

## License

See [LICENSE](LICENSE).
