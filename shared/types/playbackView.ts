import type { AudioQuality, PlayerState, Track } from "./player";

/** 控件禁用或不可用的稳定原因码，由界面负责本地化 */
export type PlaybackUnavailableReason =
  | "no-track"
  | "loading"
  | "track-loading"
  | "not-supported"
  | "authenticated-required"
  | "no-quality"
  | "no-lyric";

/** 全局播放状态输入，只能由 status/media/favorite/download/lyric 派生 */
export interface GlobalPlaybackInput {
  track: Track | null;
  state: PlayerState;
  position: number;
  duration: number;
  trackLoading: boolean;
  transitioning?: boolean;
  favoriteSupported: boolean;
  favoriteActive: boolean;
  downloadSupported: boolean;
  downloadActive: boolean;
  downloadPending: boolean;
  lyricShown: boolean;
  lyricLoading: boolean;
  lyricAvailable: boolean;
  quality?: AudioQuality;
  qualityLabel?: string;
}

/** 播放或暂停控件状态 */
export interface PlayToggleControl {
  playing: boolean;
  loading: boolean;
  disabled: boolean;
  reason?: PlaybackUnavailableReason;
}

/** 依赖全局播放位置或持久状态的操作控件 */
export interface PlaybackActionControl {
  active: boolean;
  supported: boolean;
  disabled: boolean;
  loading?: boolean;
  reason?: PlaybackUnavailableReason;
}

/** 只读状态展示，缺失时保留占位并注明原因 */
export interface PlaybackValueControl {
  value: string;
  disabled: boolean;
  reason?: PlaybackUnavailableReason;
  percent?: number;
  position?: number;
  duration?: number;
}

/** 音乐库底部与全屏播放器共用的全局状态投影 */
export interface GlobalPlaybackView {
  track: Track | null;
  identity: string;
  isPlaying: boolean;
  playToggle: PlayToggleControl;
  favorite: PlaybackActionControl;
  download: PlaybackActionControl;
  progress: PlaybackValueControl;
  quality: PlaybackValueControl;
  lyric: PlaybackActionControl & { available: boolean; shown: boolean; loading: boolean };
}

/**
 * 从全局播放快照投影全部底部控件，列表行自身不得维护平行状态
 * @param input - 已从全局仓库读取的播放快照
 * @returns 播放、收藏、下载、进度、音质、歌词的统一状态
 */
export const projectGlobalPlayback = (input: GlobalPlaybackInput): GlobalPlaybackView => {
  const track = input.track;
  const hasTrack = track !== null;
  const pending = input.trackLoading || input.transitioning === true;
  const position = Math.max(
    0,
    Math.min(input.position, input.duration > 0 ? input.duration : input.position),
  );
  const progressPercent =
    input.duration > 0 ? Math.max(0, Math.min(100, (position / input.duration) * 100)) : 0;
  const favoriteReason: PlaybackUnavailableReason | undefined = !hasTrack
    ? "no-track"
    : !input.favoriteSupported
      ? "not-supported"
      : pending
        ? "loading"
        : undefined;
  const downloadReason: PlaybackUnavailableReason | undefined = !hasTrack
    ? "no-track"
    : !input.downloadSupported
      ? "not-supported"
      : pending
        ? "loading"
        : undefined;
  const qualityReason: PlaybackUnavailableReason | undefined = input.quality
    ? input.qualityLabel
      ? undefined
      : "no-quality"
    : hasTrack
      ? "no-quality"
      : "no-track";
  return {
    track,
    identity: track ? `${track.source}:${track.id}` : "",
    isPlaying: input.state === "playing",
    playToggle: {
      playing: input.state === "playing",
      loading: pending,
      disabled: !hasTrack || pending,
      ...(!hasTrack
        ? { reason: "no-track" as const }
        : pending
          ? { reason: "loading" as const }
          : {}),
    },
    favorite: {
      active: input.favoriteActive,
      supported: input.favoriteSupported,
      disabled: favoriteReason !== undefined,
      ...(favoriteReason ? { reason: favoriteReason } : {}),
    },
    download: {
      active: input.downloadActive,
      supported: input.downloadSupported,
      disabled: downloadReason !== undefined || input.downloadActive || input.downloadPending,
      loading: input.downloadPending,
      ...(downloadReason ? { reason: downloadReason } : {}),
    },
    progress: {
      value: input.duration > 0 ? `${progressPercent.toFixed(1)}%` : "0%",
      percent: progressPercent,
      position: position,
      duration: Math.max(0, input.duration),
      disabled: !hasTrack,
      reason: hasTrack ? undefined : "no-track",
    },
    quality: {
      value: input.quality ? input.qualityLabel || "音质未知" : "音质暂无",
      disabled: qualityReason !== undefined,
      reason: qualityReason,
    },
    lyric: {
      active: input.lyricShown && input.lyricAvailable,
      shown: input.lyricShown,
      available: input.lyricAvailable,
      loading: input.lyricLoading,
      supported: true,
      disabled: !hasTrack || input.lyricLoading || !input.lyricAvailable,
      ...(!hasTrack
        ? { reason: "no-track" as const }
        : input.lyricLoading
          ? { reason: "track-loading" as const }
          : !input.lyricAvailable
            ? { reason: "no-lyric" as const }
            : {}),
    },
  };
};
