# Third-Party Notices

This repository (<https://github.com/HSJ-BanFan/splayer-next-mobile-chksz>) is a community
distribution based on
[SPlayer-Next-Mobile](https://github.com/LiuyeStudio/SPlayer-Next-Mobile) and
[SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer-Next). It is not an official
SPlayer-Next / SPlayer release and is not affiliated with or endorsed by SPlayer-Dev or
LiuyeStudio.

## Application license

The application source in this repository is distributed under the GNU Affero General Public
License v3.0. See [LICENSE](LICENSE) for the full text. Upstream copyright and license notices
are preserved.

## Bundled audio source plugin

The Android app bundles an unmodified build of **chksz.splayer-source** (`v0.10.2`) at
`src/platform/android/builtin-plugins/chksz.splayer-source.js`.

- Project: [splayer-chksz-plugin](https://github.com/HSJ-BanFan/splayer-chksz-plugin)
- Author: HSJ-BanFan
- License: MIT (full text in
  [licenses/chksz.splayer-source.LICENSE](licenses/chksz.splayer-source.LICENSE))
- SHA-1 of the bundled script:
  `d43e3560dbe3921eafccdbe12721b12cf3d0f7cc`

The plugin is a third-party audio source and can be disabled in Settings → Plugins. It is not
affiliated with SPlayer-Next, ChKSz, NetEase Cloud Music, QQ Music, Kugou Music, Kuwo or Migu.
Its network behavior and the optional ChKSz API Key are described in the in-app privacy policy.

## Bundled QuickJS runtime

The Android app bundles the **quickjs-kt** Kotlin/JNI bindings (`v1.1.4`,
`io.github.dokar3:quickjs-kt-android`) and the upstream **QuickJS** JavaScript engine (`2026-06-04`)
compiled into `libquickjs.so`.

- **quickjs-kt**: [dokar3/quickjs-kt](https://github.com/dokar3/quickjs-kt)
  - Copyright: Copyright 2024 dokar3
  - License: Apache-2.0 (full text in
    [licenses/quickjs-kt.LICENSE](licenses/quickjs-kt.LICENSE))
- **QuickJS**: [bellard/quickjs](https://github.com/bellard/quickjs)
  - Copyright: Copyright (c) 2017-2021 Fabrice Bellard; Copyright (c) 2017-2021 Charlie Gordon
  - License: MIT (full text in [licenses/quickjs.LICENSE](licenses/quickjs.LICENSE))

## Third-party services

The bundled plugin and the app's online features send requests directly from the user's device
to third-party services (including NetEase Cloud Music, QQ Music, Kugou Music, Kuwo, Migu, the
ChKSz API and Bodian/Kuwo endpoints when the plugin is enabled). Those services are operated by
their respective owners under their own terms and privacy policies. This project does not host,
provide or distribute any audio content.

## Other dependencies

Other open-source libraries used by the app are listed in `package.json` and
`pnpm-lock.yaml`; their copyrights and licenses belong to their respective authors.
