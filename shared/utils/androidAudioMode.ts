import type { AndroidAudioMode } from "../types/settings";

/**
 * 归一化 Android 音频策略，旧续播值与非法值迁移到跟随系统
 * @param mode - 配置或桥接中的原始值
 * @returns 三种互斥策略之一
 */
export const normalizeAndroidAudioMode = (mode: unknown): AndroidAudioMode =>
  mode === "coexist" || mode === "experimental" ? mode : "system";
