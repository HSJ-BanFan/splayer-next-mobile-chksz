import { readonly, ref, watch, type WatchStopHandle } from "vue";
import {
  beginPlaybackPreview,
  endPlaybackPreview,
  onPlaybackPreviewInvalidated,
} from "@/core/player";
import { useStatusStore } from "@/stores/status";
import { platform } from "@/platform/capabilities";
import { NativeVoiceAudio } from "./nativeVoiceAudio";

/** 语音预览选项，不进入歌曲加载或统计链路 */
export interface VoicePlayOptions {
  /** 预估时长，毫秒 */
  duration?: number;
  /** 当前代次的失败回调 */
  onError?: (error: unknown) => void;
}
const currentVoiceId = ref<string | null>(null);
const isPlaying = ref(false);
const currentTimeMs = ref(0);
const totalDurationMs = ref(0);
const errorState = ref<unknown>(null);
export const activeVoiceId = readonly(currentVoiceId);
export const voicePlaying = readonly(isPlaying);
export const voiceCurrentTime = readonly(currentTimeMs);
export const voiceDuration = readonly(totalDurationMs);
export const voiceError = readonly(errorState);
let audio: HTMLAudioElement | NativeVoiceAudio | null = null;
let controller: AbortController | null = null;
let stopMainWatch: WatchStopHandle | null = null;
let stopInvalidation: (() => void) | null = null;
let progressRaf: number | null = null;
let generation = 0;
let operation = 0;
let previewSequence = 0;
let leaseToken: string | null = null;
let claimTask: Promise<boolean> | null = null;
let releaseTask: Promise<void> = Promise.resolve();
let outputStopped: Promise<void> = Promise.resolve();

/** 停止隐藏或暂停状态下的逐帧刷新 */
const stopProgressLoop = (): void => {
  if (progressRaf !== null) cancelAnimationFrame(progressRaf);
  progressRaf = null;
};

/** 将音频时间统一换算为毫秒 */
const syncProgress = (): void => {
  if (!audio) return;
  currentTimeMs.value = Math.round(audio.currentTime * 1000);
  if (Number.isFinite(audio.duration) && audio.duration > 0)
    totalDurationMs.value = Math.round(audio.duration * 1000);
};

/** 仅在前台播放期间刷新进度 */
const startProgressLoop = (): void => {
  stopProgressLoop();
  if (document.hidden || !isPlaying.value) return;
  const tick = (): void => {
    if (!audio || !isPlaying.value || document.hidden) {
      progressRaf = null;
      return;
    }
    syncProgress();
    progressRaf = requestAnimationFrame(tick);
  };
  progressRaf = requestAnimationFrame(tick);
};

/** 释放旧 Audio、事件监听和帧任务，迟到事件无法访问新实例 */
const disposeAudio = (): void => {
  stopProgressLoop();
  controller?.abort();
  controller = null;
  const previous = audio;
  audio = null;
  if (!previous) return;
  previous.pause();
  previous.removeAttribute("src");
  previous.load();
  if (previous instanceof NativeVoiceAudio) outputStopped = previous.settled();
};

/**
 * 归还当前预览暂停，不允许旧归属抢回主音乐
 * @param resume - 是否请求合法恢复
 */
const releasePreview = (resume: boolean): void => {
  const token = leaseToken;
  leaseToken = null;
  stopMainWatch?.();
  stopMainWatch = null;
  stopInvalidation?.();
  stopInvalidation = null;
  if (!token) return;
  const pending = claimTask;
  claimTask = null;
  releaseTask = (async () => {
    if (pending) await pending;
    await outputStopped;
    await endPlaybackPreview(token, resume);
  })().catch((error) => console.warn("[voice] 结束预览失败", error));
};

/**
 * 暂停语音并保留进度，按有效归属恢复原音乐
 * @param resumeMain - 是否允许恢复
 */
export const pauseVoice = (resumeMain = true): void => {
  operation++;
  stopProgressLoop();
  audio?.pause();
  syncProgress();
  isPlaying.value = false;
  if (audio instanceof NativeVoiceAudio) outputStopped = audio.settled();
  releasePreview(resumeMain);
};

/**
 * 停止并释放语音，关闭弹窗与后台均使用此入口
 * @param resumeMain - 是否允许恢复原音乐
 */
export const stopVoice = (resumeMain = true): void => {
  operation++;
  generation++;
  disposeAudio();
  currentVoiceId.value = null;
  isPlaying.value = false;
  currentTimeMs.value = 0;
  totalDurationMs.value = 0;
  releasePreview(resumeMain);
};

/**
 * 认领当前主播放的临时暂停，快速切换语音共用同一归属
 * @returns 是否有合法预览权限
 */
const claimPreview = async (): Promise<boolean> => {
  await releaseTask;
  if (claimTask) return claimTask;
  if (leaseToken) return true;
  const token = "voice-" + ++previewSequence;
  leaseToken = token;
  stopInvalidation = onPlaybackPreviewInvalidated((invalidToken) => {
    if (leaseToken === invalidToken) stopVoice(false);
  });
  claimTask = beginPlaybackPreview(token);
  const accepted = await claimTask;
  claimTask = null;
  if (!accepted || leaseToken !== token) return false;
  const status = useStatusStore();
  stopMainWatch = watch(
    () => status.state,
    (state) => {
      if (state === "playing" || state === "stopped" || state === "idle") stopVoice(false);
    },
  );
  return true;
};

/**
 * 播放独立语音 Audio，按实例与命令代次过滤迟到回调
 * @param id - 评论语音标识
 * @param url - 语音直链
 * @param options - 时长和错误回调
 * @param startMs - 起播位置，毫秒
 */
export const playVoice = async (
  id: string,
  url: string,
  options: VoicePlayOptions = {},
  startMs?: number,
): Promise<void> => {
  if (!id || !url || document.hidden) return;
  const request = ++operation;
  errorState.value = null;
  if (currentVoiceId.value !== id || !audio) {
    generation++;
    disposeAudio();
    const current =
      platform === "android"
        ? new NativeVoiceAudio("voice-audio-" + generation, () => leaseToken)
        : new Audio();
    audio = current;
    controller = new AbortController();
    const { signal } = controller;
    const version = generation;
    const active = (): boolean => audio === current && generation === version;
    current.preload = "metadata";
    currentVoiceId.value = id;
    isPlaying.value = false;
    currentTimeMs.value = 0;
    totalDurationMs.value = Math.max(0, options.duration ?? 0);
    let pendingStart = startMs;
    current.addEventListener(
      "loadedmetadata",
      () => {
        if (!active()) return;
        if (pendingStart !== undefined) {
          current.currentTime = Math.min(
            current.duration || Infinity,
            Math.max(0, pendingStart / 1000),
          );
          pendingStart = undefined;
        }
        syncProgress();
      },
      { signal },
    );
    current.addEventListener(
      "timeupdate",
      () => {
        if (active() && !document.hidden) syncProgress();
      },
      { signal },
    );
    if (current instanceof NativeVoiceAudio)
      current.addEventListener(
        "playbackchange",
        () => {
          if (!active()) return;
          isPlaying.value = current.playing;
          if (isPlaying.value) startProgressLoop();
          else stopProgressLoop();
        },
        { signal },
      );
    current.addEventListener(
      "ended",
      () => {
        if (active()) stopVoice();
      },
      { signal },
    );
    current.addEventListener(
      "error",
      (error) => {
        if (active()) {
          errorState.value = error;
          stopVoice();
          options.onError?.(error);
        }
      },
      { signal },
    );
    document.addEventListener(
      "visibilitychange",
      () => {
        if (active() && document.hidden) stopVoice();
      },
      { signal },
    );
    current.src = url;
  } else if (startMs !== undefined) {
    audio.currentTime = Math.min(audio.duration || Infinity, Math.max(0, startMs / 1000));
    syncProgress();
  }
  const current = audio;
  try {
    if (!(await claimPreview())) {
      if (request === operation && audio === current) {
        const error = new Error("当前播放意图或音频策略不允许预览");
        errorState.value = error;
        stopVoice(false);
        options.onError?.(error);
      }
      return;
    }
    if (request !== operation || audio !== current) return;
    current.volume = Math.min(1, Math.max(0, useStatusStore().volume));
    isPlaying.value = !(current instanceof NativeVoiceAudio);
    await current.play();
    if (request !== operation || audio !== current) {
      if (audio !== current || !isPlaying.value) current.pause();
      return;
    }
    syncProgress();
    startProgressLoop();
  } catch (error) {
    if (request === operation && audio === current) {
      errorState.value = error;
      stopVoice();
      options.onError?.(error);
    }
  }
};

/**
 * 切换语音播放或暂停
 * @param id - 评论语音标识
 * @param url - 语音直链
 * @param options - 时长和失败回调
 */
export const toggleVoice = async (
  id: string,
  url: string,
  options: VoicePlayOptions = {},
): Promise<void> => {
  if (currentVoiceId.value === id && isPlaying.value) pauseVoice();
  else await playVoice(id, url, options);
};

/**
 * 调整当前语音进度，未激活时从目标位置起播
 * @param id - 评论语音标识
 * @param url - 语音直链
 * @param timeMs - 目标时间，毫秒
 * @param options - 时长和失败回调
 */
export const seekVoice = async (
  id: string,
  url: string,
  timeMs: number,
  options: VoicePlayOptions = {},
): Promise<void> => {
  const position = Math.max(0, Math.round(timeMs));
  if (currentVoiceId.value === id && audio) {
    audio.currentTime = Math.min(audio.duration || Infinity, position / 1000);
    syncProgress();
  } else await playVoice(id, url, options, position);
};
