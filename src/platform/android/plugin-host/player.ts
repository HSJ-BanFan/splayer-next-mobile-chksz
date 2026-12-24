/**
 * 插件播放控制桥
 *
 * 插件沙箱里的 `splayer.player.*` 最终落到渲染层的播放核心（`@/core/player`）与队列 / 状态 store，
 * 与 UI 按钮走同一条链路，避免绕过队列与状态同步
 *
 * 这些模块在应用启动时才装配 pinia 与平台桥，因此统一用动态 import 延迟到首次调用
 */

import type { Track } from "@shared/types/player";

/** 动态载入播放核心 */
const loadCore = () => import("@/core/player");

/** 动态载入队列 store */
const loadQueue = () => import("@/stores/queue");

/** 动态载入状态 store */
const loadStatus = () => import("@/stores/status");

/**
 * 只保留界面可见的曲目字段，避免把本地路径、流媒体身份和插件取数参数交给沙箱
 * @param track - 队列中的原始曲目
 * @returns 仅含展示字段的曲目副本
 */
const toPublicTrack = (track: Track): Track => {
  const result: Track = {
    id: track.id,
    source: track.source,
    title: track.title,
    artists: track.artists.map((artist) => ({ name: artist.name })),
    duration: track.duration,
  };
  if (track.cover) result.cover = track.cover;
  if (track.album) {
    result.album = { name: track.album.name };
    if (track.album.cover) result.album.cover = track.album.cover;
  }
  return result;
};

/**
 * 读取当前状态快照
 * @returns 播放状态、进度、时长与音量
 */
const snapshot = async (): Promise<Record<string, unknown>> => {
  const { useStatusStore } = await loadStatus();
  const status = useStatusStore();
  return {
    state: status.state,
    position: status.position,
    duration: status.duration,
    volume: status.volume,
    repeatMode: status.repeatMode,
    shuffleMode: status.shuffleMode,
  };
};

/**
 * 播放控制桥，方法语义对齐桌面端 `splayer.player`
 */
export const playerBridge = {
  /**
   * 开始播放
   */
  play: async (): Promise<void> => {
    await (await loadCore()).play();
  },
  /**
   * 暂停播放
   */
  pause: async (): Promise<void> => {
    await (await loadCore()).pause();
  },
  /**
   * 播放下一首
   */
  next: async (): Promise<void> => {
    await (await loadCore()).nextTrack();
  },
  /**
   * 播放上一首
   */
  prev: async (): Promise<void> => {
    await (await loadCore()).prevTrack();
  },
  /**
   * 跳转到指定位置
   * @param positionMs - 目标位置，单位毫秒
   */
  seek: async (positionMs: number): Promise<void> => {
    await (await loadCore()).seek(positionMs);
  },
  /**
   * 设置音量
   * @param volume - 音量，取值 0 ~ 1
   */
  setVolume: async (volume: number): Promise<void> => {
    await (await loadCore()).setVolume(Math.min(Math.max(volume, 0), 1));
  },
  /**
   * 停止播放
   */
  stop: async (): Promise<void> => {
    await (await loadCore()).stop();
  },
  /**
   * 读取当前播放进度
   * @returns 进度毫秒
   */
  getPosition: async (): Promise<number> => {
    const { useStatusStore } = await loadStatus();
    return useStatusStore().position;
  },
  /**
   * 立即播放指定曲目
   * @param track - 目标曲目
   */
  playTrack: async (track: Track): Promise<{ id: string; source: string }> => {
    await (await loadCore()).playNow(track);
    return { id: track.id, source: track.source };
  },
  /**
   * 把曲目加入队列
   * @param tracks - 曲目列表
   * @param position - 插入位置，next 为当前曲之后，end 为队尾
   * @returns 实际插入数量
   */
  addToQueue: async (tracks: Track[], position: "next" | "end"): Promise<{ count: number }> => {
    const queueStore = await loadQueue();
    const { useStatusStore } = await loadStatus();
    const index =
      position === "next" ? useStatusStore().currentIndex + 1 : queueStore.queue.value.length;
    queueStore.insertManyToQueue(tracks, Math.max(0, index));
    return { count: tracks.length };
  },
  /**
   * 设置播放模式
   * @param mode - 循环与随机模式
   */
  setPlayMode: async (mode: { repeat?: "list" | "one"; shuffle?: "on" | "off" }): Promise<void> => {
    const core = await loadCore();
    if (mode.repeat) core.setRepeatMode(mode.repeat);
    if (mode.shuffle) core.setShuffleMode(mode.shuffle);
  },
  /**
   * 读取当前队列
   *
   * 宿主仅在授予 library 权限后调用；返回值始终只含展示字段
   * @returns 队列曲目与当前索引
   */
  getQueue: async (): Promise<{ list: Track[]; index: number }> => {
    const queueStore = await loadQueue();
    const { useStatusStore } = await loadStatus();
    return {
      list: queueStore.queue.value.map(toPublicTrack),
      index: useStatusStore().currentIndex,
    };
  },
  /**
   * 读取播放状态
   * @returns 状态快照
   */
  getStatus: async (): Promise<Record<string, unknown>> => snapshot(),
  /**
   * 读取当前播放曲目
   * @returns 仅含展示字段的当前曲目，无播放时为 null
   */
  getNowPlaying: async (): Promise<{ track: Track | null }> => {
    const { useStatusStore } = await loadStatus();
    const track = useStatusStore().currentTrack;
    return { track: track ? toPublicTrack(track) : null };
  },
};
