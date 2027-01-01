<script setup lang="ts">
import type { CommentSort, CommentSource, MusicCommentItem } from "@shared/types/comment";
import type { SVirtualListExposed } from "@/components/ui/SVirtualList.vue";
import type { Track } from "@shared/types/player";
import { filterCommentSources } from "@shared/utils/comment";
import { useStatusStore } from "@/stores/status";
import { toast } from "@/composables/useToast";
import { formatDate, formatTime } from "@/utils/time";
import {
  activeVoiceId,
  voicePlaying,
  voiceCurrentTime,
  voiceDuration,
  toggleVoice,
  seekVoice,
  stopVoice,
} from "@/utils/voicePlayer";

interface FloorReplyState {
  list: MusicCommentItem[];
  hasMore: boolean;
  nextCursor?: string;
  loadingInitial: boolean;
  loadingMore: boolean;
  expanded: boolean;
  error: string;
}

const PAGE_LIMIT = 20;
const REPLY_LIMIT = 5;
const MAX_EMPTY_PAGE_ADVANCES = 3;
const { t } = useI18n();
const status = useStatusStore();
const sources = shallowRef<CommentSource[]>([]);
const sourceId = ref("");
const sortBySource = reactive(new Map<string, CommentSort>());
const items = shallowRef<MusicCommentItem[]>([]);
const currentPage = ref(0);
const nextCursor = ref<string>();
const hasMore = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const error = ref("");
const loadMoreError = ref("");
const virtualListRef = ref<SVirtualListExposed | null>(null);
const floorReplies = reactive<Record<string, FloorReplyState>>({});
const [DefineVoice, CommentVoice] = createReusableTemplate<{ item: MusicCommentItem }>();
const expandedTranscripts = reactive(new Set<string>());
const draggingVoice = ref<{ id: string; timeMs: number } | null>(null);
const failedVoiceId = ref<string | null>(null);

/**
 * 判断评论语音是否为当前实例
 * @param item - 评论或楼层回复
 * @returns 是否为当前语音
 */
const isVoiceActive = (item: MusicCommentItem): boolean => activeVoiceId.value === item.id;

/**
 * 使用已加载音频的真实时长，未播放时显示平台预估值
 * @param item - 评论或楼层回复
 * @returns 毫秒时长
 */
const voiceTotal = (item: MusicCommentItem): number =>
  isVoiceActive(item) && voiceDuration.value > 0
    ? voiceDuration.value
    : (item.voice?.duration ?? 0);

/**
 * 拖动时显示本地预览位置，其他时间显示当前语音进度
 * @param item - 评论或楼层回复
 * @returns 毫秒位置
 */
const voiceProgress = (item: MusicCommentItem): number =>
  draggingVoice.value?.id === item.id
    ? draggingVoice.value.timeMs
    : isVoiceActive(item)
      ? voiceCurrentTime.value
      : 0;

/**
 * 切换单实例语音，失败只更新当前评论并提供重试
 * @param item - 含语音直链的评论
 */
const handleToggleVoice = (item: MusicCommentItem): void => {
  if (!item.voice?.url) return;
  failedVoiceId.value = null;
  void toggleVoice(item.id, item.voice.url, {
    duration: item.voice.duration,
    onError: () => {
      failedVoiceId.value = item.id;
      toast.error(t("comments.voiceFailed"));
    },
  });
};

/**
 * 将滑块目标提交给独立语音，不操作主歌进度
 * @param item - 含语音直链的评论
 * @param timeMs - 滑块目标毫秒
 */
const handleVoiceSeek = (item: MusicCommentItem, timeMs: number): void => {
  draggingVoice.value = null;
  if (!item.voice?.url) return;
  failedVoiceId.value = null;
  void seekVoice(item.id, item.voice.url, timeMs, {
    duration: item.voice.duration,
    onError: () => {
      failedVoiceId.value = item.id;
      toast.error(t("comments.voiceFailed"));
    },
  });
};
let requestToken = 0;
let sourcesToken = 0;
let suppressSourceRefresh = false;
const consumedCursors = new Set<string>();

const availableSources = computed(() =>
  status.commentsTrack ? filterCommentSources(sources.value, status.commentsTrack) : [],
);
const sourceTabs = computed(() =>
  availableSources.value.map((source) => ({ key: source.id, label: source.name })),
);
const selectedSource = computed(() =>
  availableSources.value.find((source) => source.id === sourceId.value),
);
const currentSort = computed(
  () => sortBySource.get(sourceId.value) ?? selectedSource.value?.sorts[0],
);
const sortOptions = computed(() =>
  (selectedSource.value?.sorts ?? []).map((key) => ({
    value: key,
    label: t("comments.sort." + key),
  })),
);

/**
 * 组合曲目、插件与评论来源身份，隔离相同 ID 的不同平台
 * @param track - 当前曲目
 * @param source - 评论来源
 * @returns 请求上下文键
 */
const makeContextKey = (track: Track, source: string): string =>
  [track.source, track.id, track.extId, track.plugin?.pluginId, track.plugin?.source, source].join(
    "\n",
  );

/** 清空评论、楼层及转写状态，使旧请求无法写回 */
const resetList = (): void => {
  stopVoice();
  draggingVoice.value = null;
  failedVoiceId.value = null;
  requestToken++;
  consumedCursors.clear();
  expandedTranscripts.clear();
  for (const key of Object.keys(floorReplies)) delete floorReplies[key];
  items.value = [];
  currentPage.value = 0;
  nextCursor.value = undefined;
  hasMore.value = false;
  loading.value = false;
  loadingMore.value = false;
  error.value = "";
  loadMoreError.value = "";
};

/**
 * 获取当前曲目可执行来源并拒绝迟到的来源列表
 * @returns 是否仍属于当前上下文
 */
const loadSources = async (): Promise<boolean> => {
  const track = status.commentsTrack;
  if (!track || !status.commentsOpen) return false;
  const token = ++sourcesToken;
  const context = makeContextKey(track, "");
  const loaded = await window.api.comments.sources();
  if (
    token !== sourcesToken ||
    !status.commentsOpen ||
    !status.commentsTrack ||
    makeContextKey(status.commentsTrack, "") !== context
  )
    return false;
  sources.value = loaded;
  suppressSourceRefresh = true;
  sourceId.value =
    availableSources.value.find((source) => source.id === sourceId.value)?.id ??
    availableSources.value[0]?.id ??
    "";
  await nextTick();
  suppressSourceRefresh = false;
  return true;
};

// 仅观察挂载的转写段落，短文本无需展开入口
const transcriptObserver = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    target.toggleAttribute("data-overflow", target.scrollHeight > target.clientHeight);
  }
});
const vTranscript = {
  /**
   * 观察转写尺寸以决定展开按钮是否可见
   * @param el - 转写段落
   */
  mounted(el: HTMLElement) {
    transcriptObserver.observe(el);
  },
  /**
   * 回收虚拟行时移除转写观察
   * @param el - 转写段落
   */
  beforeUnmount(el: HTMLElement) {
    transcriptObserver.unobserve(el);
  },
};

/**
 * 判断当前来源是否支持可执行楼中楼
 * @param item - 父评论
 * @returns 是否显示楼层入口
 */
const canExpandReplies = (item: MusicCommentItem): boolean =>
  selectedSource.value?.id === "builtin:netease" && Boolean(item.hasMoreReply && item.replyTotal);

/**
 * 拉取父评论实际线程的回复，首批替换、后续按 ID 去重
 * @param item - 父评论
 * @param append - 是否追加下一批
 */
const fetchReplies = async (item: MusicCommentItem, append: boolean): Promise<void> => {
  const track = status.commentsTrack;
  if (!track || !canExpandReplies(item) || !status.commentsOpen) return;
  const state = (floorReplies[item.id] ??= reactive<FloorReplyState>({
    list: [],
    hasMore: true,
    loadingInitial: false,
    loadingMore: false,
    expanded: false,
    error: "",
  }));
  if (state.loadingInitial || state.loadingMore || (append && !state.hasMore)) return;
  if (append) state.loadingMore = true;
  else state.loadingInitial = true;
  state.error = "";
  const token = requestToken;
  const context = makeContextKey(track, sourceId.value);
  try {
    const result = await window.api.comments.replies({
      sourceId: sourceId.value,
      track: toRaw(track),
      commentId: item.id,
      threadId: item.threadId,
      limit: REPLY_LIMIT,
      cursor: append ? state.nextCursor : undefined,
    });
    if (
      token !== requestToken ||
      !status.commentsOpen ||
      !status.commentsTrack ||
      makeContextKey(status.commentsTrack, sourceId.value) !== context ||
      floorReplies[item.id] !== state
    )
      return;
    if (!result.ok) throw new Error(result.error);
    const seen = new Set((append ? state.list : []).map((reply) => reply.id));
    const added = result.data.list.filter((reply) => {
      if (seen.has(reply.id)) return false;
      seen.add(reply.id);
      return true;
    });
    state.list = append ? [...state.list, ...added] : added;
    state.hasMore =
      result.data.hasMore &&
      result.data.list.length > 0 &&
      result.data.nextCursor !== state.nextCursor;
    state.nextCursor = result.data.nextCursor;
    state.expanded = true;
  } catch (err) {
    if (token !== requestToken || !status.commentsOpen || floorReplies[item.id] !== state) return;
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    state.loadingInitial = false;
    state.loadingMore = false;
  }
};

/**
 * 展开已有楼层缓存，首次展开则读取服务端
 * @param item - 父评论
 */
const handleExpandReplies = (item: MusicCommentItem): void => {
  const state = floorReplies[item.id];
  if (state?.list.length) {
    state.expanded = true;
    return;
  }
  void fetchReplies(item, false);
};

/**
 * 获取评论分页，有界推进过滤空页并隔离旧上下文响应
 * @param pageNo - 页码，从 1 开始
 */
const fetchPage = async (pageNo: number): Promise<void> => {
  const track = status.commentsTrack;
  const sort = currentSort.value;
  if (!track || !sourceId.value || !sort || !status.commentsOpen) return;
  const first = pageNo === 1;
  if (!first && (loading.value || loadingMore.value || !hasMore.value)) return;
  const token = first ? ++requestToken : requestToken;
  const context = makeContextKey(track, sourceId.value);
  const previousCursor = nextCursor.value;
  if (first) {
    loading.value = true;
    error.value = "";
  } else {
    loadingMore.value = true;
    loadMoreError.value = "";
  }
  try {
    let cursor = first ? undefined : previousCursor;
    for (let advance = 0; advance < MAX_EMPTY_PAGE_ADVANCES; advance++) {
      const result = await window.api.comments.get({
        sort,
        sourceId: sourceId.value,
        track: toRaw(track),
        page: pageNo + advance,
        limit: PAGE_LIMIT,
        cursor,
      });
      if (
        token !== requestToken ||
        !status.commentsOpen ||
        !status.commentsTrack ||
        makeContextKey(status.commentsTrack, sourceId.value) !== context ||
        currentSort.value !== sort
      )
        return;
      if (!result.ok) throw new Error(result.error);
      const data = result.data;
      const seen = new Set((first && advance === 0 ? [] : items.value).map((item) => item.id));
      const added = data.list.filter((item) => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
      items.value = first && advance === 0 ? added : [...items.value, ...added];
      currentPage.value = pageNo + advance;
      nextCursor.value = data.nextCursor;
      hasMore.value =
        data.hasMore ?? (data.list.length >= PAGE_LIMIT && items.value.length < data.total);
      if (data.nextCursor) {
        if (data.nextCursor === cursor || consumedCursors.has(data.nextCursor))
          hasMore.value = false;
        consumedCursors.add(data.nextCursor);
      }
      // 原始空页由适配器标记结束，过滤空页只在服务端提供有效游标时继续
      if (data.list.length === 0 && !data.nextCursor) hasMore.value = false;
      if (data.list.length > 0 || !hasMore.value) break;
      cursor = data.nextCursor;
    }
  } catch (err) {
    if (
      token !== requestToken ||
      !status.commentsOpen ||
      !status.commentsTrack ||
      makeContextKey(status.commentsTrack, sourceId.value) !== context
    )
      return;
    const message = err instanceof Error ? err.message : String(err);
    if (first) {
      error.value = message;
      toast.error(message);
    } else loadMoreError.value = message;
  } finally {
    if (token === requestToken) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
};

/** 刷新当前来源第一页并恢复列表顶部 */
const refresh = async (): Promise<void> => {
  resetList();
  const token = requestToken;
  await fetchPage(1);
  await nextTick();
  if (token + 1 !== requestToken || !status.commentsOpen) return;
  virtualListRef.value?.scrollTo(0);
};

/**
 * 切换来源实际支持的排序，重新读取第一页
 * @param key - 排序菜单的键
 */
const selectSort = (key: string | number | boolean): void => {
  const sort = selectedSource.value?.sorts.find((value) => value === key);
  if (!sort || sort === currentSort.value) return;
  sortBySource.set(sourceId.value, sort);
  void refresh();
};

/** 触底时连续加载，已有错误等待用户明确重试 */
const loadMore = (): void => {
  if (loading.value || loadingMore.value || !hasMore.value || loadMoreError.value) return;
  void fetchPage(currentPage.value + 1);
};

/** 加载当前上下文来源与首页，错误只写入仍有效的上下文 */
const initializeContext = async (): Promise<void> => {
  const token = ++sourcesToken;
  resetList();
  try {
    if (await loadSources()) await refresh();
  } catch (err) {
    if (token + 1 === sourcesToken && status.commentsOpen)
      error.value = err instanceof Error ? err.message : String(err);
  }
};

watch(
  [
    () => status.commentsOpen,
    () => (status.commentsTrack ? makeContextKey(status.commentsTrack, "") : ""),
  ],
  ([open]) => {
    sourcesToken++;
    resetList();
    if (!open) {
      sortBySource.clear();
      return;
    }
    void initializeContext();
  },
  { immediate: true, flush: "sync" },
);

watch(sourceId, (next, previous) => {
  if (suppressSourceRefresh || !status.commentsOpen || !next || next === previous) return;
  void refresh();
});

const unsubscribePluginStatus = window.api.plugins.onStatus((info) => {
  if (!status.commentsOpen) return;
  const previousSource = sourceId.value;
  const affectsSelected = selectedSource.value?.pluginId === info.manifest.id;
  if (affectsSelected) resetList();
  void loadSources()
    .then(async (current) => {
      if (current && (affectsSelected || sourceId.value !== previousSource)) await refresh();
    })
    .catch((err) => {
      if (status.commentsOpen) error.value = err instanceof Error ? err.message : String(err);
    });
});

onBeforeUnmount(() => {
  sourcesToken++;
  resetList();
  transcriptObserver.disconnect();
  unsubscribePluginStatus();
});
</script>

<template>
  <DefineVoice v-slot="{ item }">
    <template v-if="item.voice">
      <span class="sr-only">{{ t("comments.voice") }}</span>
      <div
        class="mt-2.5 flex w-84 max-w-full items-center gap-3 rounded-full bg-on-surface/5 py-1.5 pl-1.5 pr-3.5"
      >
        <SButton
          circle
          size="small"
          type="primary"
          :data-voice-id="item.id"
          :aria-label="t(isVoiceActive(item) && voicePlaying ? 'common.pause' : 'common.play')"
          @click="handleToggleVoice(item)"
        >
          <template #icon>
            <IconLucidePause v-if="isVoiceActive(item) && voicePlaying" />
            <IconLucidePlay v-else />
          </template>
        </SButton>
        <SSlider
          class="min-w-0 flex-1"
          :data-voice-slider="item.id"
          :model-value="voiceProgress(item)"
          :min="0"
          :max="voiceTotal(item) || 1"
          :disabled="!voiceTotal(item)"
          :step="100"
          :track-height="4"
          :thumb-size="10"
          :show-popover="false"
          :always-show-thumb="isVoiceActive(item) || draggingVoice?.id === item.id"
          @drag-start="(val) => (draggingVoice = { id: item.id, timeMs: val })"
          @change="
            (val) => {
              if (draggingVoice?.id === item.id) draggingVoice.timeMs = val;
            }
          "
          @drag-end="(val) => handleVoiceSeek(item, val)"
        />
        <span class="shrink-0 text-xs tabular-nums text-on-surface-variant">
          {{ formatTime(voiceProgress(item)) }} /
          {{ voiceTotal(item) ? formatTime(voiceTotal(item)) : "--:--" }}
        </span>
      </div>
      <p v-if="failedVoiceId === item.id" class="mt-1.5 text-xs text-red-500" role="alert">
        {{ t("comments.voiceFailed") }}
      </p>
      <div
        v-if="item.voice.transcript || item.voice.tag"
        class="mt-1.5 flow-root rounded-lg bg-on-surface/5 px-3 py-2 text-[13px] leading-5 text-on-surface-variant"
      >
        <template v-if="item.voice.transcript">
          <p
            v-transcript
            class="select-text whitespace-pre-wrap break-words"
            :class="{ 'line-clamp-2': !expandedTranscripts.has(item.id) }"
          >
            {{ item.voice.transcript }}
          </p>
          <button
            class="transcript-toggle float-right ml-2 cursor-pointer border-none bg-transparent p-0 text-xs leading-5 text-on-surface-variant hover:text-primary"
            :aria-expanded="expandedTranscripts.has(item.id)"
            @click="
              expandedTranscripts.has(item.id)
                ? expandedTranscripts.delete(item.id)
                : expandedTranscripts.add(item.id)
            "
          >
            {{
              t(
                expandedTranscripts.has(item.id)
                  ? "comments.collapseTranscript"
                  : "comments.expandTranscript",
              )
            }}
          </button>
        </template>
        <div
          v-if="item.voice.tag"
          class="flex items-center gap-1 text-xs leading-5 text-on-surface-variant/70"
        >
          <IconLucideHeadphones v-if="item.voice.tag.startsWith('🎧')" class="size-3.5 shrink-0" />
          {{ item.voice.tag.replace(/^🎧️?\s*/u, "") }}
        </div>
      </div>
    </template>
  </DefineVoice>
  <SDialog
    v-model:open="status.commentsOpen"
    :title="
      status.commentsTrack
        ? t('comments.title', { name: status.commentsTrack.title })
        : t('comments.name')
    "
    width="min(860px, 92vw)"
    height="min(720px, 84vh)"
    destroy-on-close
  >
    <div class="flex h-full min-h-0 flex-col overflow-hidden">
      <div class="flex shrink-0 items-center justify-between gap-3 px-5 pb-2">
        <div class="min-w-0 flex-1 overflow-x-auto">
          <STabs
            v-if="sourceTabs.length"
            v-model="sourceId"
            :tabs="sourceTabs"
            type="bar"
            size="medium"
          />
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <SPopselect
            v-if="sortOptions.length > 1"
            :model-value="currentSort"
            :options="sortOptions"
            align="end"
            @update:model-value="selectSort"
          >
            <template #trigger>
              <SButton variant="ghost" circle size="small">
                <template #icon><IconLucideArrowUpDown /></template>
              </SButton>
            </template>
          </SPopselect>
          <SButton variant="ghost" circle size="small" :loading="loading" @click="refresh">
            <template #icon><IconLucideRefreshCw /></template>
          </SButton>
        </div>
      </div>

      <div
        v-if="!availableSources.length || (items.length === 0 && !error)"
        class="flex flex-1 items-center justify-center px-5 text-center text-on-surface-variant/60"
      >
        <div v-if="(loading || loadingMore) && availableSources.length">
          <SLoading class="mx-auto mb-3 block text-4xl text-primary/70" />
          <div class="text-sm">{{ t("comments.loading") }}</div>
        </div>
        <SButton v-else-if="hasMore" variant="secondary" @click="loadMore">
          {{ t("common.next") }}
        </SButton>
        <div v-else>
          <IconLucideMessageCircleOff class="mx-auto mb-3 size-12 opacity-30" />
          <div class="text-sm">
            {{ t(availableSources.length ? "comments.empty" : "comments.noSource") }}
          </div>
        </div>
      </div>

      <div
        v-else-if="error && items.length === 0"
        class="flex flex-1 items-center justify-center px-6"
      >
        <div class="flex flex-col items-center text-center">
          <div class="mb-4 text-red-500/85">
            <IconLucideTriangleAlert class="mx-auto mb-3 size-14 opacity-50" />
            <div class="mb-1 text-sm font-medium">{{ t("comments.errorTitle") }}</div>
            <div class="max-w-xs break-all text-xs opacity-80">{{ error }}</div>
          </div>
          <SButton variant="secondary" size="small" :loading="loading" @click="refresh">
            <template #icon>
              <IconLucideRotateCw class="size-3.5" />
            </template>
            {{ t("common.retry") }}
          </SButton>
        </div>
      </div>

      <div v-else class="min-h-0 flex-1">
        <SVirtualList
          ref="virtualListRef"
          :items="items"
          :item-height="112"
          :padding-top="4"
          :padding-bottom="12"
          :get-item-key="(item) => item.id"
          @reach-bottom="loadMore"
        >
          <template #default="{ item }">
            <div class="flex gap-3.5 pl-5 pr-3.5 py-3.5">
              <SImg
                v-if="item.avatar"
                :src="item.avatar"
                class="size-9 shrink-0 rounded-full ring-1 ring-on-surface/8"
                alt=""
              />
              <div v-else class="size-9 shrink-0 rounded-full bg-on-surface/10" />

              <div class="min-w-0 flex-1">
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0">
                    <div class="flex items-center gap-2">
                      <span class="truncate text-[13px] font-semibold leading-snug text-on-surface">
                        {{ item.userName }}
                      </span>
                      <STag
                        v-for="badge in item.badges"
                        :key="badge"
                        :type="item.isCreator ? 'primary' : 'default'"
                        size="tiny"
                      >
                        {{ badge }}
                      </STag>
                      <STag
                        v-if="item.isCreator && !item.badges?.length"
                        type="primary"
                        size="tiny"
                      >
                        {{ t("comments.creator") }}
                      </STag>
                    </div>
                    <div
                      v-if="item.time || item.location"
                      class="mt-0.5 flex items-center gap-1.5 text-xs text-on-surface-variant"
                    >
                      <span v-if="item.time">{{ formatDate(item.time) }}</span>
                      <span v-if="item.time && item.location">·</span>
                      <span v-if="item.location">
                        {{ t("comments.location", { location: item.location }) }}
                      </span>
                    </div>
                  </div>

                  <div
                    v-if="item.likedCount != null"
                    class="flex shrink-0 items-center gap-1 pt-0.5 text-xs tabular-nums text-on-surface-variant"
                  >
                    <IconLucideThumbsUp class="size-3.5" />
                    <span>{{ item.likedCount }}</span>
                  </div>
                </div>

                <p
                  v-if="item.text"
                  class="mt-2 select-text whitespace-pre-wrap break-words text-sm leading-6"
                >
                  {{ item.text }}
                </p>
                <CommentVoice v-if="item.voice" :item="item" />

                <div
                  v-if="item.images?.length"
                  class="mt-2.5 grid w-fit max-w-full grid-cols-3 gap-2"
                >
                  <SImg
                    v-for="(image, imgIndex) in item.images"
                    :key="image"
                    :src="image"
                    :alt="`${item.userName} ${imgIndex + 1}`"
                    :class="[
                      'aspect-square max-w-full rounded-lg ring-1 ring-on-surface/8',
                      item.images.length === 1 ? 'w-44' : 'w-24',
                    ]"
                  />
                </div>

                <div
                  v-if="item.reply?.length"
                  class="mt-2.5 space-y-1 rounded-lg bg-on-surface/5 px-3 py-2 text-[13px] leading-5 text-on-surface-variant"
                >
                  <div v-for="quoted in item.reply" :key="quoted.id">
                    <span class="font-medium text-on-surface">{{ quoted.userName }}：</span>
                    <span class="select-text whitespace-pre-wrap break-words">
                      {{ quoted.text }}
                    </span>
                  </div>
                </div>

                <div v-if="canExpandReplies(item)" class="mt-2">
                  <div
                    v-if="floorReplies[item.id]?.error"
                    class="mb-2 flex items-center gap-2 text-xs text-red-500"
                    role="alert"
                  >
                    <span>{{ floorReplies[item.id].error }}</span>
                    <SButton
                      variant="text"
                      size="auto"
                      @click="fetchReplies(item, floorReplies[item.id].list.length > 0)"
                    >
                      {{ t("common.retry") }}
                    </SButton>
                  </div>
                  <SButton
                    v-if="!floorReplies[item.id]?.expanded"
                    variant="text"
                    size="auto"
                    type="primary"
                    class="text-xs font-medium"
                    @click="handleExpandReplies(item)"
                  >
                    <span>{{ t("comments.expandReplies", { count: item.replyTotal }) }}</span>
                    <SLoading
                      v-if="floorReplies[item.id]?.loadingInitial"
                      class="size-3.5 shrink-0"
                    />
                    <IconLucideChevronDown v-else class="size-3.5 shrink-0" />
                  </SButton>

                  <div
                    v-else-if="floorReplies[item.id]?.list.length"
                    class="rounded-xl bg-on-surface/4 px-3.5 py-3"
                  >
                    <div class="space-y-3">
                      <div
                        v-for="reply in floorReplies[item.id].list"
                        :key="reply.id"
                        class="flex gap-2.5"
                      >
                        <SImg
                          v-if="reply.avatar"
                          :src="reply.avatar"
                          class="mt-0.5 size-7 shrink-0 rounded-full ring-1 ring-on-surface/8"
                          alt=""
                        />
                        <div v-else class="mt-0.5 size-7 shrink-0 rounded-full bg-on-surface/10" />
                        <div class="min-w-0 flex-1">
                          <div class="flex items-center gap-1.5 text-xs">
                            <span class="truncate font-semibold text-on-surface">
                              {{ reply.userName }}
                            </span>
                            <STag
                              v-for="badge in reply.badges"
                              :key="badge"
                              :type="reply.isCreator ? 'primary' : 'default'"
                              size="tiny"
                            >
                              {{ badge }}
                            </STag>
                            <STag
                              v-if="reply.isCreator && !reply.badges?.length"
                              type="primary"
                              size="tiny"
                            >
                              {{ t("comments.creator") }}
                            </STag>
                            <span v-if="reply.time" class="shrink-0 text-on-surface-variant">
                              {{ formatDate(reply.time) }}
                            </span>
                            <span
                              v-if="reply.likedCount"
                              class="ml-auto flex shrink-0 items-center gap-1 tabular-nums text-on-surface-variant"
                            >
                              <IconLucideThumbsUp class="size-3" />
                              {{ reply.likedCount }}
                            </span>
                          </div>
                          <p
                            v-if="reply.text"
                            class="mt-1 select-text whitespace-pre-wrap break-words text-[13px] leading-5"
                          >
                            {{ reply.text }}
                          </p>
                          <CommentVoice v-if="reply.voice" :item="reply" />
                          <div
                            v-if="reply.images?.length"
                            class="mt-2 grid w-fit max-w-full grid-cols-3 gap-2"
                          >
                            <SImg
                              v-for="image in reply.images"
                              :key="image"
                              :src="image"
                              :alt="reply.userName"
                              class="aspect-square w-24 max-w-full rounded-lg"
                            />
                          </div>
                          <div
                            v-if="reply.reply?.some((q) => q.id !== item.id)"
                            class="mt-1.5 rounded-md bg-on-surface/5 px-2.5 py-1.5 text-xs leading-5 text-on-surface-variant"
                          >
                            <div
                              v-for="quoted in reply.reply.filter((q) => q.id !== item.id)"
                              :key="quoted.id"
                            >
                              <span class="font-medium text-on-surface">
                                {{ quoted.userName }}：
                              </span>
                              <span class="select-text whitespace-pre-wrap break-words">
                                {{ quoted.text }}
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div class="mt-2.5 flex items-center gap-4 pl-9.5">
                      <SButton
                        v-if="floorReplies[item.id].hasMore"
                        variant="text"
                        size="auto"
                        type="primary"
                        class="text-xs font-medium"
                        @click="fetchReplies(item, true)"
                      >
                        <span>{{ t("comments.loadMoreReplies") }}</span>
                        <SLoading
                          v-if="floorReplies[item.id].loadingMore"
                          class="size-3.5 shrink-0"
                        />
                      </SButton>
                      <SButton
                        variant="text"
                        size="auto"
                        class="text-xs font-medium text-on-surface-variant"
                        @click="floorReplies[item.id].expanded = false"
                      >
                        <span>{{ t("comments.collapseReplies") }}</span>
                        <IconLucideChevronUp class="size-3.5 shrink-0" />
                      </SButton>
                    </div>
                  </div>
                  <div
                    v-else-if="floorReplies[item.id]?.expanded && !floorReplies[item.id]?.error"
                    class="text-xs text-on-surface-variant"
                  >
                    {{ t("comments.noMoreReplies") }}
                  </div>
                </div>
              </div>
            </div>
          </template>

          <template #footer>
            <div class="flex items-center justify-center px-5 py-3 text-xs text-on-surface-variant">
              <div v-if="loadingMore" class="flex items-center gap-2">
                <SLoading class="text-base text-primary" />
                <span>{{ t("comments.loadingMore") }}</span>
              </div>
              <div v-else-if="loadMoreError" class="flex items-center gap-2">
                <span>{{ loadMoreError }}</span>
                <SButton
                  variant="text"
                  size="auto"
                  type="primary"
                  class="text-xs font-medium"
                  @click="
                    loadMoreError = '';
                    void fetchPage(currentPage + 1);
                  "
                >
                  {{ t("common.retry") }}
                </SButton>
              </div>
              <span v-else-if="!hasMore">{{ t("comments.noMore") }}</span>
            </div>
          </template>
        </SVirtualList>
      </div>
    </div>
  </SDialog>
</template>

<style scoped>
p:not([data-overflow]) + .transcript-toggle[aria-expanded="false"] {
  display: none;
}
</style>
