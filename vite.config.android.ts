import { execSync } from "node:child_process";
import { resolve } from "path";
import { defineConfig } from "vite";
import UnoCSS from "unocss/vite";
import vue from "@vitejs/plugin-vue";
import AutoImport from "unplugin-auto-import/vite";
import Icons from "unplugin-icons/vite";
import IconsResolver from "unplugin-icons/resolver";
import { FileSystemIconLoader } from "unplugin-icons/loaders";
import RekaResolver from "reka-ui/resolver";
import Components from "unplugin-vue-components/vite";
import pkg from "./package.json" with { type: "json" };

/** Capacitor 以本地静态服务加载，资源用相对路径 */
const BASE = "./";

/** Android 版本的发布仓库；社区分发可在构建时用环境变量覆盖 */
const ANDROID_REPO_URL =
  process.env.ANDROID_REPO_URL || "https://github.com/HSJ-BanFan/splayer-next-mobile-chksz";
/** Android 版本的应用展示名（保持产品名不变，不随仓库名改动）；可用环境变量覆盖 */
const ANDROID_REPO_NAME = process.env.ANDROID_REPO_NAME || "SPlayer-Next-Mobile";

/**
 * 执行 git 命令读取构建信息
 *
 * 打包环境可能没有 .git（源码压缩包、浅克隆），取不到时回落兜底值而不是让构建失败
 * @param command - git 命令
 * @param fallback - 命令失败时的兜底值
 * @returns 命令输出的去掉首尾空白的文本，或兜底值
 */
const readGit = (command: string, fallback: string): string => {
  try {
    const output = execSync(command, {
      cwd: __dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return output || fallback;
  } catch {
    return fallback;
  }
};

/** 提交哈希（7 位短哈希），取不到 git 信息时标记 unknown */
const COMMIT_HASH = readGit("git rev-parse --short HEAD", "unknown");
/** 提交时间，ISO 8601 便于渲染层直接 new Date 解析，取不到时退回构建时间 */
const COMMIT_DATE = readGit("git log -1 --format=%cI", new Date().toISOString());

console.log(`[android] commit ${COMMIT_HASH} @ ${COMMIT_DATE}`);

export default defineConfig({
  root: resolve(__dirname),
  base: BASE,
  publicDir: resolve(__dirname, "public"),
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_REPO_URL__: JSON.stringify(ANDROID_REPO_URL),
    __APP_REPO_NAME__: JSON.stringify(ANDROID_REPO_NAME),
    __APP_AUTHOR__: JSON.stringify(pkg.author.name),
    __APP_HOMEPAGE__: JSON.stringify(pkg.homepage),
    __APP_AUTHOR_URL__: JSON.stringify(pkg.author.url),
    __COMMIT_HASH__: JSON.stringify(COMMIT_HASH),
    __COMMIT_DATE__: JSON.stringify(COMMIT_DATE),
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
      "@shared": resolve(__dirname, "shared"),
      "@windows": resolve(__dirname, "windows"),
      "@root": resolve(__dirname),
    },
  },
  optimizeDeps: {
    entries: ["index.html", "src/components/**/*.vue"],
    include: ["reka-ui"],
  },
  build: {
    outDir: resolve(__dirname, "dist-android"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 2048,
  },
  plugins: [
    vue(),
    UnoCSS(),
    AutoImport({
      imports: ["vue", "pinia", "vue-router", "@vueuse/core", "vue-i18n"],
      dts: false,
    }),
    Icons({
      compiler: "vue3",
      scale: 1,
      customCollections: {
        sp: FileSystemIconLoader("./src/assets/icons"),
      },
    }),
    Components({
      dirs: ["src/components"],
      dts: false,
      resolvers: [RekaResolver(), IconsResolver({ prefix: "icon", customCollections: ["sp"] })],
    }),
  ],
});
