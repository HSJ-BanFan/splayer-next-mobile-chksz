import { computed, type Ref } from "vue";
import type { Track } from "@shared/types/player";
import {
  projectGlobalPlayback,
  type GlobalPlaybackInput,
  type GlobalPlaybackView,
  type PlaybackUnavailableReason,
} from "@shared/types/playbackView";
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useFavorite } from "@/composables/useFavorite";
import { useDownload } from "@/composables/useDownload";
import { useDownloadStore } from "@/stores/download";
import { useSettingsStore } from "@/stores/settings";
import { getQualityLabel } from "@/utils/quality";
import { can } from "@/platform/capabilities";
import { toast } from "@/composables/useToast";
import * as player from "@/core/player";

/** 可用于解释禁用原因的控件类别 */
export type PlaybackReasonSubject =
  "general" | "play" | "favorite" | "download" | "lyric" | "quality";

/** 禁用原因的通用中文说明 */
export const PLAYBACK_REASON_TEXT: Record<PlaybackUnavailableReason, string> = {
  "no-track": "暂无可播放歌曲",
  loading: "加载中",
  "track-loading": "歌词加载中",
  "not-supported": "当前歌曲不支持此操作",
  "authenticated-required": "请先登录",
  "no-quality": "暂未获取音质",
  "no-lyric": "暂无歌词",
};

/** 不同控件对同一原因的具体说明 */
const SUBJECT_REASON_TEXT: Partial<
  Record<
    Exclude<PlaybackReasonSubject, "general">,
    Partial<Record<PlaybackUnavailableReason, string>>
  >
> = {
  play: { loading: "加载中，请稍候" },
  favorite: { "not-supported": "当前歌曲不支持收藏", loading: "加载中，请稍候" },
  download: { "not-supported": "当前歌曲不支持下载", loading: "加载中，请稍候" },
  lyric: { "track-loading": "歌词加载中", loading: "歌词加载中" },
  quality: { "no-quality": "暂未获取音质" },
};

/**
 * 将稳定原因码转为不含末尾标点的中文提示
 * @param reason - 投影返回的不可用原因
 * @param subject - 使用提示的控件，用于补充更具体的原因
 * @returns 中文原因说明，无原因时为空串
 */
export const getPlaybackReasonText = (
  reason: PlaybackUnavailableReason | undefined,
  subject: PlaybackReasonSubject = "general",
): string => {
  if (!reason) return "";
  return SUBJECT_REASON_TEXT[subject]?.[reason] ?? PLAYBACK_REASON_TEXT[reason];
};

/**
 * 判断两个任务是否指向同一份下载资源
 * @param first - 待比较的曲目
 * @param second - 另一份待比较的曲目
 * @returns 来源、标识与服务器版本均相同时为 true
 */
const isSameDownloadTarget = (first: Track, second: Track): boolean =>
  first.source === second.source &&
  first.id === second.id &&
  (first.serverRevision ?? 0) === (second.serverRevision ?? 0);

/** 全局播放投影与稳定动作函数，须在 Vue setup 或 Pinia 已激活时调用 */
export interface GlobalPlaybackController {
  /** 与全屏共用的全局投影，底部控件只能从这里派生状态 */
  view: Readonly<Ref<GlobalPlaybackView>>;
  /** 正在播放或等待加载的队列项，与全屏封面口径一致 */
  currentTrack: Readonly<Ref<Track | null>>;
  /** 按投影结果切换播放或暂停，不可用时返回 false */
  togglePlay: () => boolean;
  /** 收藏或取消收藏当前曲，不可用时返回 false */
  toggleFavorite: () => Promise<boolean>;
  /** 用当前下载设置入队当前曲，不可用、已下载或已入队时返回 false */
  downloadCurrent: () => Promise<boolean>;
  /** 切换全屏歌词显示，与全屏开关共用 status.showLyric，不可用时返回 false */
  toggleLyric: () => boolean;
}

/**
 * 从唯一全局播放投影派生底部与全屏控件
 *
 * 每个消费方各自调用即可：计算只依赖全局 store，动作不持有组件状态。
 * 错误提示由这里和现有收藏、下载能力统一给出，调用方不需要重复 catch。
 * @returns 全局播放视图、统一当前曲及四个动作
 */
export const useGlobalPlayback = (): GlobalPlaybackController => {
  const status = useStatusStore();
  const media = useMediaStore();
  const settings = useSettingsStore();
  const downloadStore = useDownloadStore();
  const favorite = useFavorite();
  const download = useDownload();

  /** 与全屏封面一致，优先已加载的媒体曲目，未就绪时回退队列当前项 */
  const currentTrack = computed<Track | null>(() => media.track ?? status.currentTrack ?? null);

  /** 收藏支持与激活态直接读取现有按来源分发的收藏能力 */
  const favoriteSupported = computed(() => favorite.isSupported(currentTrack.value));
  const favoriteActive = computed(() => favorite.isLiked(currentTrack.value));

  /** 下载能力同时受平台、用户设置和曲目来源限制 */
  const downloadSupported = computed(() => {
    const track = currentTrack.value;
    return (
      can("download") &&
      settings.system.download.enabled &&
      track !== null &&
      track.source !== "local" &&
      track.source !== "plugin"
    );
  });

  /** 已完成下载以全局下载历史为准 */
  const downloadActive = computed(() => {
    const track = currentTrack.value;
    return track ? downloadStore.isDownloaded(track) : false;
  });

  /** 排队中或下载中的同服务器版本任务视为处理中 */
  const downloadPending = computed(() => {
    const track = currentTrack.value;
    return (
      track !== null &&
      downloadStore.activeTasks.some((task) => isSameDownloadTarget(task.track, track))
    );
  });

  /** 已解析歌词必须属于当前曲，切换期间旧歌词不参与投影 */
  const lyricAvailable = computed(() => media.lyricMatchesTrack && media.parsedLyric.length > 0);

  /** 优先使用当前曲详情里的音质，详情未到时回退队列曲目的轻量字段 */
  const quality = computed(() => media.detail?.quality ?? currentTrack.value?.quality);
  const qualityLabel = computed(() => (quality.value ? getQualityLabel(quality.value) : undefined));

  /** 单一输入快照，不包含任何列表行或底栏本地播放状态 */
  const input = computed<GlobalPlaybackInput>(() => ({
    track: currentTrack.value,
    state: status.state,
    position: status.position,
    duration: status.duration,
    trackLoading: status.trackLoading,
    transitioning: status.transitioning,
    favoriteSupported: favoriteSupported.value,
    favoriteActive: favoriteActive.value,
    downloadSupported: downloadSupported.value,
    downloadActive: downloadActive.value,
    downloadPending: downloadPending.value,
    lyricShown: status.showLyric,
    lyricLoading: media.lyricLoading,
    lyricAvailable: lyricAvailable.value,
    ...(quality.value ? { quality: quality.value } : {}),
    ...(qualityLabel.value ? { qualityLabel: qualityLabel.value } : {}),
  }));

  const view = computed<GlobalPlaybackView>(() => projectGlobalPlayback(input.value));

  /**
   * 提示被禁用动作的原因，避免禁用按钮或快捷调用静默失败
   * @param subject - 动作对应的控件类别
   * @param reason - 投影给出的不可用原因
   * @param fallback - 投影没有原因码时的兜底说明
   * @returns 恒为 false，方便动作直接返回
   */
  const reject = (
    subject: PlaybackReasonSubject,
    reason: PlaybackUnavailableReason | undefined,
    fallback: string,
  ): false => {
    toast.info(getPlaybackReasonText(reason, subject) || fallback);
    return false;
  };

  /** 仅当全局投影允许且存在当前曲时调用全局播放器切换 */
  const togglePlay = (): boolean => {
    const control = view.value.playToggle;
    if (control.disabled || !currentTrack.value) {
      return reject("play", control.reason, "正在加载中，请稍候");
    }
    player.togglePlay();
    return true;
  };

  /** 将收藏操作分发到现有来源能力，拒绝和异常都会给出可见提示 */
  const toggleFavorite = async (): Promise<boolean> => {
    const control = view.value.favorite;
    const track = currentTrack.value;
    if (control.disabled || !track) {
      return reject("favorite", control.reason, "当前歌曲暂不可收藏");
    }
    try {
      await favorite.toggle(track);
      return true;
    } catch (error) {
      console.warn("[playback] 收藏切换失败", error);
      toast.error("收藏操作失败，请稍后重试");
      return false;
    }
  };

  /** 将当前曲交给现有下载队列，已下载或处理中时不重复入队 */
  const downloadCurrent = async (): Promise<boolean> => {
    const control = view.value.download;
    const track = currentTrack.value;
    if (control.active) {
      toast.info("当前歌曲已下载");
      return false;
    }
    if (control.loading) {
      toast.info("当前歌曲正在下载中");
      return false;
    }
    if (control.disabled || !track) {
      return reject("download", control.reason, "当前歌曲暂不可下载");
    }
    try {
      return await download.enqueue(track);
    } catch (error) {
      console.warn("[playback] 下载入队失败", error);
      toast.error("下载失败，请稍后重试");
      return false;
    }
  };

  /** 镜像全屏的歌词开关，并保持与全屏队列互斥的既有行为 */
  const toggleLyric = (): boolean => {
    const control = view.value.lyric;
    if (control.disabled) {
      return reject("lyric", control.reason, "当前暂不可切换歌词");
    }
    if (status.fullQueueOpen) {
      status.fullQueueOpen = false;
      status.showLyric = true;
    } else {
      status.showLyric = !status.showLyric;
    }
    return true;
  };

  return { view, currentTrack, togglePlay, toggleFavorite, downloadCurrent, toggleLyric };
};
