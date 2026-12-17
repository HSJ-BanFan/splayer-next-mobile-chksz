import { watch, type WatchStopHandle } from "vue";
import type { AndroidAudioMode } from "@shared/types/settings";
import { useSettingsStore } from "@/stores/settings";
import { playerPlugin } from "./plugins/player";

/**
 * 归一化音频共存模式，未知值回退默认打断后续播
 * @param mode - 配置中的原始值
 * @returns 原生可识别的模式
 */
export const normalizeAndroidAudioMode = (mode: unknown): AndroidAudioMode =>
  mode === "coexist" ? "coexist" : "resume";

/**
 * 把设置里的音频共存模式同步给原生播放服务
 *
 * 配置加载完成后立即下发一次，之后随设置项变化更新；
 * 原生侧只写桥接单例，不会为了存模式拉起前台播放服务
 * @returns 停止同步的句柄
 */
export const installAndroidAudioModeSync = (): WatchStopHandle => {
  const settings = useSettingsStore();
  return watch(
    [() => settings.systemLoaded, () => settings.system.player.androidAudioMode],
    ([loaded, mode]) => {
      if (!loaded) return;
      void playerPlugin
        .setAudioMode({ mode: normalizeAndroidAudioMode(mode) })
        .catch((error: unknown) => {
          console.warn("[android] 同步音频共存模式失败", error);
        });
    },
    { immediate: true },
  );
};
