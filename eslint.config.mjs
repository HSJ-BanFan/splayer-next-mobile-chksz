import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "@electron-toolkit/eslint-config-ts";
import eslintConfigPrettier from "eslint-config-prettier";
import eslintPluginVue from "eslint-plugin-vue";
import vueParser from "vue-eslint-parser";
import autoImports from "./auto-eslint.mjs";

export default defineConfig(
  globalIgnores([
    "**/node_modules/",
    "**/dist/",
    "**/dist-android/",
    "**/.probe/",
    "**/out/",
    "**/target/",
    "**/build/",
    "**/resources/",
    "**/public/",
    "**/.git/",
    "**/.vitepress/",
    "android/",
    "scripts/android-native-shim.js",
    "scripts/android-probe.mjs",
    "scripts/android-static-server.cjs",
    "scripts/android-inspect.mjs",
    "scripts/android-textcheck.mjs",
    "src/platform/android/builtin-plugins/*.js",
    "native/*/index.d.ts",
    ".github/scripts/",
  ]),
  tseslint.configs.recommended,
  { languageOptions: { globals: autoImports.globals } },
  eslintPluginVue.configs["flat/recommended"],
  {
    files: ["**/*.vue"],
    languageOptions: {
      parser: vueParser,
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
        extraFileExtensions: [".vue"],
        parser: tseslint.parser,
      },
    },
  },
  {
    files: ["**/*.{ts,mts,tsx,vue}"],
    rules: {
      "vue/require-default-prop": "off",
      "vue/multi-word-component-names": "off",
      "@typescript-eslint/explicit-function-return-type": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-undef": "off",
      "vue/block-lang": [
        "error",
        {
          script: {
            lang: "ts",
          },
        },
      ],
    },
  },
  {
    // 娴嬭瘯鏂囦欢鍐呰仈澶氫釜妗╃粍浠?    files: ["**/*.spec.ts"],
    rules: {
      "vue/one-component-per-file": "off",
    },
  },
  {
    files: ["**/*.cjs"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
      // CommonJS 鑴氭湰鏃犳硶鏍囨敞杩斿洖绫诲瀷锛岀敱 JSDoc 璇存槑
      "@typescript-eslint/explicit-function-return-type": "off",
    },
  },
  eslintConfigPrettier,
);
