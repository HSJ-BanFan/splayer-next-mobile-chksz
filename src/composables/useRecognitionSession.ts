/**
 * 封装「原生采集」与「渲染进程麦克风」两条路径，
 * 对外暴露统一的响应式阶段 / 音量 / 候选 / 错误状态
 */

import type {
  RecognitionCandidate,
  RecognitionError,
  RecognitionEvent,
  RecognitionErrorCode,
  RecognitionPhase,
} from "@shared/types/recognition";
import {
  captureMicrophone,
  waitCapture,
  type MicrophoneCaptureHandle,
} from "@/services/recognition/microphoneCapture";
import {
  defaultRecognitionSource,
  listRecognitionSources,
  type RecognitionSource,
} from "@/services/recognition/sources";
import * as player from "@/core/player";
import { useStatusStore } from "@/stores/status";

/** 默认采集时长 */
const DEFAULT_DURATION_MS = 8000;

/** 正在进行采集的阶段，选中设备断开时需要据此中止识别 */
const BUSY_PHASES = new Set<RecognitionPhase>(["capturing", "fingerprinting", "matching"]);

/** 将麦克风采集异常映射为识别错误码 */
const mapMicError = (error: unknown): RecognitionErrorCode => {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
      return "permission-denied";
    }
    if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
      return "no-device";
    }
    if (error.name === "NotReadableError" || error.name === "TrackStartError") {
      return "capture-failed";
    }
  }
  return "capture-failed";
};

export const useRecognitionSession = () => {
  /** 原生采集能力；null 表示仍在检测 */
  const supported = ref<boolean | null>(null);
  /** 当前识别阶段 */
  const phase = ref<RecognitionPhase>("idle");
  /** capturing 阶段的音量（RMS） */
  const level = ref(0);
  /** done 阶段的候选列表 */
  const candidates = ref<RecognitionCandidate[]>([]);
  /** error 阶段的错误信息 */
  const error = ref<RecognitionError | null>(null);
  /** 当前可选的采集音源 */
  const sources = ref<RecognitionSource[]>([]);
  /** 本次会话的采集音源 */
  const source = ref<RecognitionSource>(defaultRecognitionSource());

  let unsubscribe: (() => void) | null = null;
  let abort = new AbortController();
  /** 渲染进程麦克风会话暂停后是否仍需恢复播放 */
  let shouldResume = false;

  /** 若仍挂着恢复标记则恢复播放并清除 */
  const resumePlayback = (): void => {
    if (shouldResume) {
      shouldResume = false;
      void player.play(false);
    }
  };

  /** 清空结果状态并回到 idle */
  const reset = (): void => {
    phase.value = "idle";
    level.value = 0;
    candidates.value = [];
    error.value = null;
  };

  /** 处理主进程广播的识别事件 */
  const handleEvent = (event: RecognitionEvent): void => {
    phase.value = event.phase;
    if (event.level !== undefined) level.value = event.level;
    if (event.candidates) candidates.value = event.candidates;
    if (event.error) error.value = event.error;
    if (event.phase !== "capturing") level.value = 0;
    // 识别结束恢复播放
    if (event.phase === "error" || event.phase === "done") {
      resumePlayback();
    }
  };

  /**
   * 枚举可用音源并修正当前选中项
   *
   * 断开后的设备不能再留在菜单里，选中项消失时还要中止正在用它进行的识别
   * @param supportedValue - 原生采集能力，为 false 时系统声音这条路必然失败
   */
  const loadSources = async (supportedValue: boolean | null): Promise<void> => {
    let list: RecognitionSource[] = [];
    try {
      list = await listRecognitionSources();
    } catch {
      list = [];
    }
    if (supportedValue === false) list = list.filter((item) => item.kind === "microphone");
    const fallback = list[0];
    if (!fallback) return;
    const previous = source.value;
    const kept = list.find((item) => item.id === previous.id);
    sources.value = list;
    if (kept) {
      source.value = kept;
      return;
    }
    // 只有真实设备断开才算失效：授权后枚举结果会从占位麦克风换成带 deviceId 的端点，
    // 那种情况下采集仍在正常进行，不能打断
    if (previous.deviceId && BUSY_PHASES.has(phase.value)) stop();
    // 原选中项消失后退回同类型的第一个，没有同类型设备则用默认音源
    source.value = list.find((item) => item.kind === previous.kind) ?? fallback;
  };

  /**
   * 重新枚举音源
   *
   * 设备增删与弹窗重新打开时调用，避免菜单停留在打开应用时的旧快照
   */
  const refreshSources = async (): Promise<void> => {
    await loadSources(supported.value);
  };

  /** 系统音频设备增删后刷新音源列表 */
  const handleDeviceChange = (): void => {
    void refreshSources();
  };

  /**
   * 原生采集不可用时，通过渲染进程麦克风识曲
   * @param deviceId - 指定的输入设备 id
   */
  const captureInRenderer = async (deviceId?: string): Promise<void> => {
    abort = new AbortController();
    const signal = abort.signal;
    let handle: MicrophoneCaptureHandle | undefined;
    shouldResume = false;
    if (useStatusStore().isPlaying) {
      void player.pause();
      shouldResume = true;
    }
    try {
      handle = await captureMicrophone(
        (lvl) => {
          level.value = lvl;
        },
        signal,
        deviceId,
      );
      if (signal.aborted) return;
      await waitCapture(DEFAULT_DURATION_MS, signal);
      const pcm = await handle.stop();
      if (!signal.aborted) await window.api.recognition.submitPcm(pcm);
    } catch (err) {
      if (signal.aborted) return;
      error.value = { code: mapMicError(err), message: String(err) };
      phase.value = "error";
      resumePlayback();
    } finally {
      handle?.close();
    }
  };

  /**
   * 开始一次识别
   * @param input - 采集音源，缺省用当前选中项
   */
  const start = async (input: RecognitionSource = source.value): Promise<void> => {
    if (supported.value === null) return;
    reset();
    source.value = input;
    phase.value = "capturing";
    if (supported.value) {
      await window.api.recognition.start({
        source: input.kind,
        deviceId: input.deviceId,
        durationMs: DEFAULT_DURATION_MS,
      });
    } else if (input.kind === "microphone") {
      await captureInRenderer(input.deviceId);
    } else {
      error.value = { code: "unsupported", message: "当前平台不支持采集系统声音" };
      phase.value = "error";
    }
  };

  /**
   * 取消当前识别
   * @param resetState - 是否同时恢复初始界面
   */
  const stop = (resetState = true): void => {
    void window.api.recognition.cancel();
    abort.abort();
    resumePlayback();
    if (resetState) reset();
  };

  /** 会话开始时调用 */
  onMounted(() => {
    void window.api.recognition.isSupported().then(async (value) => {
      supported.value = value;
      await loadSources(value);
    });
    unsubscribe = window.api.recognition.onEvent(handleEvent);
    navigator.mediaDevices?.addEventListener("devicechange", handleDeviceChange);
  });

  onBeforeUnmount(() => {
    stop();
    unsubscribe?.();
    navigator.mediaDevices?.removeEventListener("devicechange", handleDeviceChange);
  });

  return {
    supported,
    phase,
    level,
    candidates,
    error,
    sources,
    source,
    start,
    stop,
    reset,
    refreshSources,
  };
};
