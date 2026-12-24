import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  decodeImageElement,
  onImageRecovery,
  reloadImageElement,
  requestImageRecovery,
  type ImageRecoveryReason,
} from "@/services/imageReadiness";

/** 单张封面的自动重试次数，前台恢复时重新获得重试机会 */
const MAX_DECODE_RETRIES = 2;
const MAX_RELOAD_RETRIES = 2;
/** 等异步解码失败后的解码器释放完成再重试 */
const RETRY_DELAY_MS = 120;

/**
 * 仅在图片完成解码后开放显示，并在前后台切换或短暂失败后由共享协调器恢复
 * @param getSource - 返回当前图片地址
 * @returns 解码状态、元素引用与原生事件处理器
 */
export const useDecodedImage = (getSource: () => string | undefined) => {
  const decoded = ref(false);
  const imageRef = ref<HTMLImageElement | null>(null);
  let decodeAttempts = 0;
  let reloadAttempts = 0;
  let stopRecovery: (() => void) | undefined;

  /** 忽略已被卸载或替换的图片事件 */
  const isCurrent = (image: HTMLImageElement, source: string): boolean =>
    imageRef.value === image && getSource() === source && image.getAttribute("src") === source;

  /**
   * 等待当前图片解码完成后再标记可显示
   * @param image - 当前图片元素
   * @param source - 发起解码时的地址
   */
  const reveal = async (image: HTMLImageElement, source: string): Promise<void> => {
    const ready = await decodeImageElement(image);
    if (!isCurrent(image, source)) return;
    if (ready) {
      decoded.value = true;
      return;
    }
    decoded.value = false;
    if (decodeAttempts < MAX_DECODE_RETRIES) {
      requestImageRecovery("retry", RETRY_DELAY_MS);
    }
  };

  /** 网络失败后最多安排两次统一重试，保留占位图等待结果 */
  const handleError = (): void => {
    const source = getSource();
    const image = imageRef.value;
    if (!source || !image || !isCurrent(image, source)) return;
    decoded.value = false;
    if (reloadAttempts < MAX_RELOAD_RETRIES) {
      requestImageRecovery("retry", RETRY_DELAY_MS);
    }
  };

  /** load 不等于像素可绘制，必须等 decode 成功再显示封面 */
  const handleLoad = (): void => {
    const source = getSource();
    const image = imageRef.value;
    if (!source || !image || !isCurrent(image, source)) return;
    decodeAttempts += 1;
    void reveal(image, source);
  };

  /**
   * 响应页面恢复或统一重试，重新解码有效帧或重新请求失败图片
   * @param reason - 恢复原因
   */
  const recover = (reason: ImageRecoveryReason): void => {
    if (reason === "foreground") {
      decodeAttempts = 0;
      reloadAttempts = 0;
    }
    const source = getSource();
    const image = imageRef.value;
    if (!source || !image || decoded.value || !isCurrent(image, source)) return;
    if (!image.complete || image.naturalWidth <= 0) {
      if (reloadAttempts >= MAX_RELOAD_RETRIES) return;
      reloadAttempts += 1;
      reloadImageElement(image);
      return;
    }
    if (decodeAttempts >= MAX_DECODE_RETRIES) return;
    decodeAttempts += 1;
    void reveal(image, source);
  };

  watch(
    getSource,
    () => {
      decoded.value = false;
      decodeAttempts = 0;
      reloadAttempts = 0;
    },
    { flush: "sync" },
  );

  onMounted(() => {
    stopRecovery = onImageRecovery(recover);
    const source = getSource();
    const image = imageRef.value;
    if (!source || !image || !isCurrent(image, source) || !image.complete) return;
    if (image.naturalWidth > 0 && decodeAttempts === 0) {
      decodeAttempts += 1;
      void reveal(image, source);
    } else {
      handleError();
    }
  });

  onBeforeUnmount(() => {
    stopRecovery?.();
    imageRef.value = null;
  });

  return { decoded, imageRef, handleLoad, handleError };
};
