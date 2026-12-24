# Built-in plugins

This directory contains plugin scripts that ship inside the Android app bundle. Unmodified
bundled scripts are loaded from memory by `plugin-host/registry.ts` (`seedBuiltinPlugins`) and are
not written to `registry.json`; when updated online via `@updateUrl`, the newer copy is persisted
under `plugins/scripts/` until a newer (or matching) APK bundle catches up.

## `chksz.splayer-source.js`

- Plugin id: `chksz.splayer-source`
- Version: `0.10.2`
- Source project: <https://github.com/HSJ-BanFan/splayer-chksz-plugin>
- License: MIT — see [`THIRD_PARTY_NOTICES.md`](../../../THIRD_PARTY_NOTICES.md) and
  [`licenses/chksz.splayer-source.LICENSE`](../../../licenses/chksz.splayer-source.LICENSE)
- SHA-1: `d43e3560dbe3921eafccdbe12721b12cf3d0f7cc`

The file is copied verbatim from the plugin repository's
`dist/chksz.splayer-source.js`. Do not edit it by hand.

To update:

1. Run `node scripts/sync-builtin-chksz.mjs` (or pass `--from ../splayer-chksz-plugin` for a local
   checkout / `--ref <tag-or-sha>` for a pinned revision). This updates the script, license,
   version/SHA-1 notes here, `THIRD_PARTY_NOTICES.md`, and `docs/android/plugins.md`.
2. Run `pnpm prettier --check .`, `pnpm lint`, `pnpm typecheck`, and `pnpm test`.

Users can disable the built-in plugin or check for updates via its `@updateUrl` directly in
Settings → Plugins. Installing a user plugin with the same id overrides the built-in copy; the
user copy can be updated and uninstalled normally.
