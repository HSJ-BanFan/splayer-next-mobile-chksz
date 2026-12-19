<div align="center">

<img alt="SPlayer-Next" width="120" height="120" src="public/icons/favicon.png" />

<h2>SPlayer-Next for Android</h2>

<p>A music player for Android built around lyrics.</p>

[![Release](https://img.shields.io/github/v/release/HSJ-BanFan/splayer-next-mobile-chksz)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest)
[![License](https://img.shields.io/github/license/HSJ-BanFan/splayer-next-mobile-chksz)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/blob/main/LICENSE)
[![Stars](https://img.shields.io/github/stars/HSJ-BanFan/splayer-next-mobile-chksz)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/stargazers)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

> **Community distribution notice.** This repository is a community build based on
> SPlayer-Next-Mobile. It bundles the open-source **ChKSz audio source plugin**
> (`chksz.splayer-source`, MIT, enabled by default and can be disabled in Settings → Plugins)
> and NetEase **Heart Mode**. It is not an official SPlayer-Next / SPlayer-Mobile release and is
> not affiliated with or endorsed by SPlayer-Dev or LiuyeStudio. See
> [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party licenses and network-service
> details.

> The only official release channel for this project is GitHub. Packages found on any other
> channel are third-party reposts and have nothing to do with this project.

## Why bundle the ChKSz audio source plugin?

**The player handles the interface, lyrics and audio playback; a source plugin queries third-party services for track URLs.**
This community build includes the [ChKSz source plugin](https://github.com/HSJ-BanFan/splayer-chksz-plugin)
so users can try the player and its source integration without finding, downloading and manually importing a script.

- **What it adds:** playback URL resolution for NetEase Cloud Music, QQ Music and Kugou tracks, plus plugin search and lyric/artwork fallback when the relevant channels are available
- **When it runs:** playback of built-in platform tracks normally tries official URL resolution before plugin fallback. Plugin search is a separate entry; not every track is resolved by ChKSz, and an official full-track URL is not automatically upgraded to a higher quality
- **API Key:** no ChKSz API Key is bundled. The plugin's Bodian/Kuwo fallback is enabled by default and can be tried without a Key. ChKSz API features, including its URL resolution and search, require your own Key and are subject to service quotas and availability
- **Your choice:** the plugin is enabled by default; inspect its settings or disable it under Settings → Plugins. Local playback, your own streaming servers and other compatible plugins remain available without it

**Quick start:** [install the latest APK](#install) → confirm ChKSz is enabled under Settings → Plugins →
search for a NetEase, QQ Music or Kugou track and try playback. If you need the ChKSz channel,
configure your own Key as described in the [plugin setup guide](https://github.com/HSJ-BanFan/splayer-chksz-plugin#用安卓移动端快速体验) (Chinese).

> Bundling a plugin does not include music files, a platform subscription or copyright authorization, and does not guarantee every track or quality will play.
> Requests go from your device to third-party services; the Bodian fallback sends track/artist search terms and matched track IDs.
> Use only content you are authorized to access. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for network-service and license details.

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
- Built-in open-source **ChKSz audio source plugin** (enabled by default, disable in Settings → Plugins): official endpoints are tried first and the plugin fills in playback URLs, search, lyrics and artwork when the official path is unavailable
- **Heart Mode** (NetEase native): seed track pinned at the top, AI recommendations, automatic “more picks” appended below a separator, and previous-queue restoration on exit
- Platform capabilities differ on Android — see [docs/android/platforms.md](docs/android/platforms.md)

### Recognition

- "Listen and identify" the current track or the microphone, then match against an online fingerprint service
- Desktop audio capture (Android 10+) or built-in microphone

### Other

- Declarative settings schema, light/dark themes with Material 3 color roles
- Plugin system for online sources and scripts, including the bundled ChKSz source plugin
- Search keeps the built-in platform tabs and adds an independent plugin entry with a source picker, matching the desktop flow; order and visibility can be changed in Settings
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
| `arraybuffer` responses                          | Real bytes (base64 from native)        |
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

Download the APK matching your device architecture from the [latest release](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest) and install it. Sideloading requires allowing installs from unknown sources.

> **Signing note:** This repository uses its own release signing key, which differs from the upstream SPlayer-Next-Mobile official package. The application ID remains `com.splayer.next`, but an upstream official build already installed on the device cannot be updated in place because of the signature mismatch — uninstall it first (this clears app data).

The links below always download the **latest stable release**. Choose **arm64-v8a** for most phones, or **universal** if you are unsure of the architecture. Release builds automatically publish APKs with fixed filenames, so these links need no per-version changes.

| Package                                                                                                                                 | Architecture                         |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| [arm64-v8a (download)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-arm64-v8a.apk)     | 64-bit ARM, most phones since 2017   |
| [armeabi-v7a (download)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-armeabi-v7a.apk) | 32-bit ARM, older devices            |
| [x86_64 (download)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-x86_64.apk)           | x86_64 emulators and tablets         |
| [x86 (download)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-x86.apk)                 | x86 emulators and tablets            |
| [universal (download)](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SPlayer-Next-universal.apk)     | Every architecture, largest download |

[Download SHA-256 checksums](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest/download/SHA256SUMS.txt) to verify the downloaded packages.

### Mainland China mirror (GitHub accelerators)

Prefer direct downloads from the [latest release](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest). If GitHub is unreachable, prepend a third-party accelerator prefix (for example [ghfast.top](https://ghfast.top/)) to the full release asset URL, or use the in-app accelerator mirror option under Settings → Other → accelerator mirrors — it is **off by default** and shows a risk confirmation before enabling. Third-party proxies cannot verify that a package was not replaced or modified; verify checksums after downloading.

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
