import "virtual:uno.css";
import "@/styles/global.css";

import piniaPersistedstate from "pinia-plugin-persistedstate";
import App from "./App.vue";
import router from "./router";
import i18n from "./i18n";
import { applyLocale } from "./i18n/apply";
import { isLocaleAvailable } from "./i18n/plugin-locales";

import { useThemeStore } from "./stores/theme";
import { useSettingsStore } from "./stores/settings";
import { useHotkeyStore } from "./stores/hotkey";
import { useLibraryStore } from "./stores/library";
import { initPlayer, playFiles, restoreLastTrack } from "./core/player";
import { handleOrpheus } from "./services/orpheus";
import { installHotkeyManager } from "./core/hotkey/manager";
import { vRipple } from "./directives/ripple";
import { platform } from "./platform/capabilities";

const pinia = createPinia();
pinia.use(piniaPersistedstate);

const app = createApp(App);
app.directive("ripple", vRipple);
app.use(pinia);
app.use(router);
app.use(i18n);

// 初始化主题
useThemeStore().init();

// 同步语言设置，插件注册的语言要等插件加载完才可用，未注册时先保持当前语言
watch(
  () => useSettingsStore().locale,
  (v) => {
    if (!isLocaleAvailable(v)) return;
    applyLocale(v);
  },
  { immediate: true },
);

/**
 * 启动播放服务并分发冷启动任务
 */
const bootstrapPlayback = async (): Promise<void> => {
  const pendingAudioFiles = await window.api.system.consumePendingAudioFiles();
  const pendingOrpheusUrl = await window.api.system.consumePendingProtocolUrl();

  if (pendingAudioFiles && pendingAudioFiles.length > 0) {
    await playFiles(pendingAudioFiles);
  } else if (pendingOrpheusUrl) {
    await handleOrpheus(pendingOrpheusUrl);
  } else {
    await restoreLastTrack();
  }
};

/**
 * 挂载首屏
 *
 * 播放器初始化放在启动层退出之后，避免原生播放服务较慢时首屏被启动层挡住
 */
export const mountApplication = async (): Promise<void> => {
  await router.isReady();
  app.mount("#app");
  await nextTick();
};

/**
 * 安装平台专属能力
 *
 * 平台桥在 createApp 之前装好，那时 pinia 还不可用，浮窗同步器只能放到启动完成后动态加载；
 * 系统「打开方式」的脚本导入同理，它要等插件注册表可用才能落盘
 */
const installPlatformFeatures = (): void => {
  if (platform !== "android") return;
  void import("./platform/android/desktop-lyric-sync")
    .then((module) => module.installDesktopLyricSync())
    .catch((err) => console.error("[desktop-lyric] install failed", err));
  void import("./platform/android/plugin-host/pending-import")
    .then((module) => module.installScriptImport())
    .catch((err) => console.error("[plugins] 系统脚本导入接入失败", err));
  void import("./platform/android/audio-mode")
    .then((module) => module.installAndroidAudioModeSync())
    .catch((err) => console.error("[audio-mode] 音频共存模式同步接入失败", err));
};

/** 启动层退出后初始化播放器、恢复播放和快捷键 */
export const startApplication = (): void => {
  installPlatformFeatures();
  // 应用不在场时由通知栏记下的收藏，先补进渲染层，心形图标才不会从错误状态起步
  useLibraryStore()
    .mergeNativeLikeChanges()
    .catch((err) => console.error("[library] 合并原生收藏失败", err));
  void (async () => {
    await initPlayer();
    console.log("[app] player ready");
    await bootstrapPlayback();
  })().catch(console.error);
  useHotkeyStore()
    .init()
    .then(installHotkeyManager)
    .catch((err) => console.error("[hotkey] init failed", err));
};
