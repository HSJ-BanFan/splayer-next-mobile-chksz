# Built-in plugins

This directory contains plugin scripts that ship inside the Android app bundle. They are loaded
from memory by `plugin-host/registry.ts` (`seedBuiltinPlugins`) and are never written to the
user's plugin list or `registry.json`.

## `chksz.splayer-source.js`

- Plugin id: `chksz.splayer-source`
- Version: `0.10.0`
- Source project: <https://github.com/HSJ-BanFan/splayer-chksz-plugin>
- License: MIT — see [`THIRD_PARTY_NOTICES.md`](../../../THIRD_PARTY_NOTICES.md) and
  [`licenses/chksz.splayer-source.LICENSE`](../../../licenses/chksz.splayer-source.LICENSE)
- SHA-1: `2640b4396821a31cbf8e4f587a6df1cc4f93336f`

The file is copied verbatim from the plugin repository's
`dist/chksz.splayer-source.js`. Do not edit it by hand.

To update:

1. Build the plugin repository (`npm run build`) and copy `dist/chksz.splayer-source.js` here.
2. Update the version/SHA-1 notes above and the version assertion in
   `src/platform/android/plugin-host/registry.spec.ts`.
3. Run `pnpm typecheck` and `pnpm test:web`.

Users can disable the built-in plugin in Settings → Plugins. Installing a user plugin with the
same id overrides the built-in copy; the user copy can be updated and uninstalled normally.
