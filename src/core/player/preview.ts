import type { PlayerState } from "@shared/types/player";
import { useStatusStore } from "@/stores/status";
import * as playback from "@/services/playback";

export interface PreviewPlaybackIdentity {
  track: number;
  revision: number;
}
interface PreviewOwner extends PreviewPlaybackIdentity {
  token: string;
  ownsPause: boolean;
}
let owner: PreviewOwner | null = null;
let epoch = 0;
let unsubscribeNative: (() => void) | null = null;
const listeners = new Set<(token: string) => void>();

/**
 * 同步专用预览桥返回的真实状态，不改写播放意愿
 * @param state - 后端当前状态
 */
const applyPreviewState = (state: PlayerState): void => {
  useStatusStore().state = state;
  playback.setPlaying(state === "playing");
};

/**
 * 订阅预览归属撤销，最多保留当前语音的监听
 * @param listener - 接收被撤销的 token
 * @returns 取消订阅
 */
export const onPlaybackPreviewInvalidated = (listener: (token: string) => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** 撤销当前临时暂停，通知语音退出，不发新的音乐播放命令 */
export const invalidatePlaybackPreview = (): void => {
  epoch++;
  const previous = owner;
  owner = null;
  unsubscribeNative?.();
  unsubscribeNative = null;
  if (!previous) return;
  for (const listener of listeners) listener(previous.token);
  void window.api.player
    .endPreview?.(previous.token, false)
    .catch((error) => console.warn("[voice] 撤销原生预览失败", error));
};

/**
 * 临时暂停当前主播放并保存双层归属，拒绝并行认领
 * @param token - 语音预览代次
 * @param identity - 核心曲目与意图代次
 * @returns 是否成功建立预览归属
 */
export const beginPreviewOwnership = async (
  token: string,
  identity: PreviewPlaybackIdentity,
): Promise<boolean> => {
  if (owner) return false;
  epoch++;
  const current: PreviewOwner = {
    ...identity,
    token,
    ownsPause: useStatusStore().state === "playing",
  };
  owner = current;
  unsubscribeNative =
    window.api.player.onPreviewInvalidated?.((invalidToken) => {
      if (owner?.token === invalidToken) invalidatePlaybackPreview();
    }) ?? null;
  try {
    if (window.api.player.beginPreview) {
      const result = await window.api.player.beginPreview(token);
      if (owner !== current) {
        await window.api.player.endPreview?.(token, false);
        return false;
      }
      if (!result.success || !result.data?.accepted) {
        invalidatePlaybackPreview();
        return false;
      }
      current.ownsPause = result.data.ownsPause;
      applyPreviewState(result.data.state);
    } else if (current.ownsPause) {
      const result = await window.api.player.pause();
      if (owner !== current) return false;
      if (!result.success) {
        invalidatePlaybackPreview();
        return false;
      }
      applyPreviewState("paused");
    }
    return owner === current;
  } catch (error) {
    if (owner === current) invalidatePlaybackPreview();
    console.warn("[voice] 预览暂停失败", error);
    return false;
  }
};

/**
 * 消费仍属于同一曲目与意图的临时暂停，Android 由原生再次裁决
 * @param token - 结束的语音代次
 * @param resume - 是否允许恢复
 * @param identity - 当前核心归属
 */
export const endPreviewOwnership = async (
  token: string,
  resume: boolean,
  identity: PreviewPlaybackIdentity,
): Promise<void> => {
  const previous = owner;
  if (!previous || previous.token !== token) return;
  owner = null;
  const revision = ++epoch;
  unsubscribeNative?.();
  unsubscribeNative = null;
  const valid =
    resume &&
    previous.ownsPause &&
    previous.track === identity.track &&
    previous.revision === identity.revision;
  if (window.api.player.endPreview) {
    const result = await window.api.player.endPreview(token, valid);
    if (epoch === revision && result.success && result.data) applyPreviewState(result.data.state);
  } else if (valid) {
    const result = await window.api.player.play({ userInitiated: false });
    if (epoch === revision && result.success) applyPreviewState(result.data?.state ?? "playing");
  }
};
