import { computed, toValue, watch } from "vue";
import type { MaybeRefOrGetter } from "vue";
import type { Track } from "@shared/types/player";
import type { SongDetailResolution } from "@shared/types/songDisplay";
import { fetchAlbum } from "@/apis/album/netease";
import {
  createSongDisplayIndex,
  songDisplayKey,
  type SongDisplayDetailFetcher,
  type SongDisplayIndex,
} from "@/services/songDisplayIndex";
import { fetchNeteaseSongDisplay, fetchPluginSongDisplay } from "@/services/songDisplayOnline";

/** 按平台来源补全歌曲展示字段，非网易云仅经实时插件通道 */
const fetchSongDisplay: SongDisplayDetailFetcher = async (request) => {
  if (request.source === "netease") {
    const details = await fetchNeteaseSongDisplay([request.id]);
    return details[request.id] ?? { failed: true };
  }
  if (
    request.source === "qqmusic" ||
    request.source === "kugou" ||
    request.source === "kuwo" ||
    request.source === "migu"
  ) {
    return fetchPluginSongDisplay(request.source, request.id);
  }
  return { failed: true };
};

/** 专辑详情仅保留网易云官方通路，非网易云没有声明能力时明确失败 */
const fetchAlbumDisplay: SongDisplayDetailFetcher = async (request) => {
  if (request.source !== "netease") return { failed: true };
  try {
    const result = await fetchAlbum(request.id);
    return result ? { patch: { album: result.album } } : { failed: true };
  } catch {
    return { failed: true } satisfies SongDetailResolution;
  }
};

let sharedIndex: SongDisplayIndex | undefined;

/**
 * 读取应用级展示元数据索引，首次访问时创建默认适配器
 * @returns 共享的有界展示索引
 */
export const useSongDisplayIndex = (): SongDisplayIndex => {
  if (!sharedIndex) {
    sharedIndex = createSongDisplayIndex({
      loaders: { song: fetchSongDisplay, album: fetchAlbumDisplay },
    });
  }
  return sharedIndex;
};

/** 展示派生选项 */
export interface UseSongDisplayOptions {
  /** 封面尺寸，全屏可传 original */
  variant?: MaybeRefOrGetter<"thumbnail" | "original">;
  /** 是否在挂载及切歌时自动补全，默认开启 */
  autoFetch?: boolean;
}

/**
 * 按当前曲目身份派生展示信息，并在字段不足时触发有界补全
 * @param track - 当前曲目，允许为空或响应式引用
 * @param options - 封面尺寸与自动补全选项
 * @returns 响应式展示模型、加载状态与手动刷新方法
 */
export const useSongDisplay = (
  track: MaybeRefOrGetter<Track | null | undefined>,
  options: UseSongDisplayOptions = {},
) => {
  const index = useSongDisplayIndex();
  const current = computed(() => toValue(track));
  const variant = computed(() => toValue(options.variant) ?? "thumbnail");
  const display = computed(() => index.getDisplay(current.value, variant.value));
  const songLoading = computed(() => index.isLoading(current.value, "song"));
  const albumLoading = computed(() => index.isLoading(current.value, "album"));
  const loading = computed(() => songLoading.value || albumLoading.value);
  const failed = computed(() => index.hasFailure(current.value));

  if (options.autoFetch !== false) {
    watch(
      () => {
        const value = current.value;
        return value ? songDisplayKey(value) : "";
      },
      () => {
        void index.ensure(current.value);
      },
      { immediate: true },
    );
  }

  /** 忽略退避与已有缓存重新拉取当前曲目 */
  const refresh = (): Promise<void> => {
    if (!current.value) return Promise.resolve();
    return index.refresh(current.value);
  };

  return { display, loading, songLoading, albumLoading, failed, refresh };
};
