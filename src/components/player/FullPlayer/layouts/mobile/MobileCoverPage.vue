<script setup lang="ts">
import type { Artist } from "@shared/types/player";
import { findLyricIndex } from "lyric-kit";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { getValidArtists } from "@shared/utils/track";
import { shouldCenterCover } from "@/utils/coverCentering";
import { getQualityLabel } from "@/utils/quality";
import { navigateToArtist } from "@/utils/navigate";
import { setPlayerExpanded } from "@/services/playerTransition";
import { resolvePreviewFontSize } from "@/utils/lyric/fontSize";
import { INTERLUDE_TEXT } from "@/utils/lyric/interlude";
import {
  buildPreviewWindow,
  buildWaitingWindow,
  fitPreviewRows,
  type PreviewLyricLine,
} from "@/utils/lyric/previewWindow";
import PlayerCover from "../../shared/PlayerCover.vue";

const emit = defineEmits<{
  /** 请求切换到歌词页 */
  "open-lyric": [];
}>();

const media = useMediaStore();
const status = useStatusStore();
const settings = useSettingsStore();
const router = useRouter();
const { t } = useI18n();

/** 顶栏占位高度，与 PlayerTopBar 的 min-h-14 加安全区保持一致 */
const TOP_INSET = "calc(var(--safe-top) + 3.5rem)";

/** 歌词提示文字渐变，用背景裁切实现上浓下淡 */
const LYRIC_GRADIENT_PRIMARY =
  "linear-gradient(to bottom, rgb(var(--s-cover) / 1), rgb(var(--s-cover) / 0.55))";
const LYRIC_GRADIENT_SECONDARY =
  "linear-gradient(to bottom, rgb(var(--s-cover) / 0.6), rgb(var(--s-cover) / 0.22))";

/** 横屏小窗竖向排布必然溢出，改为封面与信息左右分栏 */
const isLandscape = useMediaQuery("(max-height: 600px)");
/** 矮窗口收紧封面，给信息与操作区让出空间 */
const isShort = useMediaQuery("(max-height: 640px)");

/** 当前歌曲，加载中时用队列当前项兜底 */
const track = computed(() => media.track ?? status.currentTrack);
const artists = computed(() => getValidArtists(track.value?.artists));

/** 音质标签，与歌手同一行展示，避免占掉曲名下方的空间 */
const qualityLabel = computed(() => {
  const quality = media.detail?.quality ?? track.value?.quality;
  return quality ? getQualityLabel(quality) : "";
});

/** 封面边长：横屏按高度优先，矮窗口收紧宽度占比 */
const coverSize = computed(() => {
  if (isLandscape.value) return "min(46vh, 46vw)";
  if (isShort.value) return "min(40vh, 70vw)";
  return "min(46vh, 78vw)";
});

/**
 * 歌手是否可跳转：本地按名称聚合，其余来源要有真实 id，插件音源退回按名称搜索
 * @param artist - 待判定歌手
 * @returns 是否渲染为可点击链接
 */
const isArtistLinkable = (artist: Artist): boolean => {
  if (!artist.name) return false;
  const source = track.value?.source;
  if (source === "plugin") return true;
  if (!source || source === "local") return true;
  return !!artist.id;
};

/**
 * 按名称搜索歌手，沿用当前插件音源的上下文
 * @param artist - 被点击的歌手
 */
const searchArtist = (artist: Artist): void => {
  const plugin = track.value?.plugin;
  void router.push({
    name: "search",
    query: {
      q: artist.name,
      ...(plugin ? { plugin: plugin.pluginId, source: plugin.source } : {}),
    },
  });
};

/**
 * 跳转到歌手页，插件音源没有详情页接口时退回搜索
 * @param artist - 被点击的歌手
 */
const openArtist = (artist: Artist): void => {
  if (track.value?.source === "plugin") {
    searchArtist(artist);
    setPlayerExpanded(false);
    return;
  }
  const navigated = navigateToArtist(artist.name, {
    source: track.value?.source,
    artistId: artist.id,
    serverId: track.value?.serverId,
  });
  // 播放页盖在所有路由之上，跳转后不收起就会停在播放页
  if (navigated) setPlayerExpanded(false);
};

/** 歌词时间轴上的播放位置，叠加单曲歌词偏移 */
const lyricPosition = computed(() => status.position + status.lyricOffsetMs);
/** 当前行索引，只用来给换行动画换 key */
const currentIndex = computed(() => findLyricIndex(media.parsedLyric, lyricPosition.value));

const hasLyric = computed(() => media.parsedLyric.length > 0);
/** 等待歌词时的占位文案，加载中与确实没有歌词两种状态各取一句 */
const hintText = computed(() =>
  media.lyricLoading ? t("player.lyricPlaceholder.loading") : t("player.lyricPlaceholder.empty"),
);

/**
 * 自动居中：确定没有歌词时把封面居中并收起歌词区
 * 歌词加载期间不作判定，否则歌词回来会先居中再跳回去，切歌瞬间也会闪一下
 */
const coverCentered = computed(() =>
  shouldCenterCover(settings.player.autoCenterCover, hasLyric.value, media.lyricLoading),
);

/** 预览窗口固定三行，当前行居中，上下两行做模糊淡化 */
const LYRIC_WINDOW_SIZE = 3;
/** 当前行折行后的最大行数，超出用省略号收尾 */
const CURRENT_MAX_LINES = 2;
/** 字号与全屏歌词共用设置但收窄一档，长句才有换行余地 */
const lyricFontSize = computed(() => resolvePreviewFontSize(settings.lyric.fontSize));
const lyricLineHeight = computed(() => Math.round(lyricFontSize.value * 1.55));
/** 窗口高度恒为三行，当前行折行时靠少显示一句相邻歌词保持总行数不变 */
const lyricWindowHeight = computed(() => lyricLineHeight.value * LYRIC_WINDOW_SIZE);

/** 等待点个数，与单行文本界面里的三个点保持一致 */
const WAIT_DOT_COUNT = 3;
/** 等待点直径跟随预览字号，间奏与前奏时要有足够的存在感 */
const waitDotSize = computed(() => Math.max(8, Math.round(lyricFontSize.value * 0.3)));
/** 等待点间距 */
const waitDotGap = computed(() => Math.max(6, Math.round(waitDotSize.value * 0.9)));

/**
 * 判断预览行是否为等待点
 * @param line - 预览窗口中的一行
 * @returns 该行是间奏或前奏的等待点时为 true
 */
const isWaitRow = (line: PreviewLyricLine): boolean => line.text === INTERLUDE_TEXT;

/** 竖屏内容区：居中时整列垂直居中，否则自上而下排布 */
const contentClass = computed(() => {
  if (isLandscape.value) return "flex-row items-center gap-4 px-4";
  return coverCentered.value ? "flex-col justify-center" : "flex-col";
});

/** 封面块：居中时贴住信息区，不再靠顶部留白把封面顶到上方 */
const coverClass = computed(() => {
  if (isLandscape.value) return "";
  return coverCentered.value ? "px-5" : "mt-4 px-5";
});

/** 信息块：居中时不再撑满剩余高度，把垂直居中交给内容区 */
const infoClass = computed(() => {
  if (isLandscape.value) {
    return "flex-1 gap-2 overflow-y-auto py-2 pb-[calc(var(--safe-bottom)+0.5rem)]";
  }
  const base = "gap-4 px-5 pb-[calc(var(--safe-bottom)+0.875rem)]";
  return coverCentered.value ? `${base} pt-6` : `${base} pt-7 flex-1 justify-between`;
});

/** 标题与歌词预览之间的间距，收起时一起去掉，免得留下空位 */
const stackClass = computed(() => {
  if (isLandscape.value) return "flex flex-col gap-2";
  return coverCentered.value ? "flex flex-col" : "flex flex-col gap-4";
});

/**
 * 歌词预览的高度与透明度，收起时压到 0 并淡出
 *
 * 用高度过渡而不是 v-if，封面才能平滑移到居中位，不会一帧跳变
 */
const lyricBoxStyle = computed(() => ({
  height: coverCentered.value ? "0px" : `${lyricWindowHeight.value}px`,
  marginTop: coverCentered.value ? "0px" : "0.25rem",
  opacity: coverCentered.value ? 0 : 1,
}));

/**
 * 预览窗口：按播放时间取三行，不足时补空行保持高度稳定
 * 播放时间落在相邻两句之间的空档时中间一行换成等待点，上下两行是空档前后的两句
 * 还没有歌词时整窗换成等待窗口，占位文案落在当前行，与正常歌词共用同一套三行版式
 */
const windowLines = computed(() =>
  hasLyric.value
    ? buildPreviewWindow(media.parsedLyric, lyricPosition.value, LYRIC_WINDOW_SIZE)
    : buildWaitingWindow(hintText.value, LYRIC_WINDOW_SIZE),
);

/** 当前行元素，用于测量它是否折成了两行 */
const currentLineEl = ref<HTMLElement | null>(null);
/** 当前行是否折行，折行时让出最后一句以免总行数变成四行 */
const currentWrapped = ref(false);

/**
 * 记录当前行元素引用
 * @param el - 绑定到当前行时的 DOM 元素，解绑时为 null
 * @param isCurrent - 该行是否为当前播放行
 */
const bindCurrentLine = (
  el: Element | ComponentPublicInstance | null,
  isCurrent: boolean,
): void => {
  if (!isCurrent) return;
  currentLineEl.value = el instanceof HTMLElement ? el : null;
};

/** 按元素实际高度判定当前行是否折行 */
const measureCurrentLine = (): void => {
  const element = currentLineEl.value;
  currentWrapped.value =
    element !== null && element.offsetHeight > lyricLineHeight.value * (CURRENT_MAX_LINES - 0.6);
};

/** 实际渲染的窗口行，当前行折行时裁掉最后一句，视觉上仍是三行 */
const renderedLines = computed(() => fitPreviewRows(windowLines.value, currentWrapped.value));

/** 歌词区域宽度变化会改变折行结果，需要重新测量 */
const lyricBox = ref<HTMLElement | null>(null);
useResizeObserver(lyricBox, () => measureCurrentLine());

/** 换行内容或字号变化后重新测量折行状态 */
watch(
  [windowLines, lyricFontSize],
  async () => {
    await nextTick();
    measureCurrentLine();
  },
  { immediate: true },
);
</script>

<template>
  <div class="flex h-full flex-col text-cover">
    <div class="shrink-0" :style="{ height: TOP_INSET }" />
    <div class="flex min-h-0 flex-1" :class="contentClass">
      <div class="flex shrink-0 items-center justify-center" :class="coverClass">
        <div
          class="overflow-hidden rounded-2xl shadow-[0_16px_40px_-16px_rgba(0,0,0,0.55)]"
          :style="{ width: coverSize, height: coverSize }"
        >
          <PlayerCover class="size-full" />
        </div>
      </div>

      <div class="flex min-h-0 min-w-0 flex-col" :class="infoClass">
        <div :class="stackClass">
          <div class="flex min-w-0 flex-col items-center gap-2">
            <SMarquee
              fit
              class="max-w-full text-[1.75rem] font-bold leading-[2.375rem] tracking-tight"
            >
              {{ track?.title ?? "" }}
            </SMarquee>
            <div class="flex w-full min-w-0 items-center justify-center gap-1.5">
              <template v-if="artists.length">
                <template v-for="(artist, index) in artists" :key="artist.id ?? artist.name">
                  <span v-if="index > 0" class="shrink-0 text-sm leading-5 text-cover/30">/</span>
                  <button
                    v-if="isArtistLinkable(artist)"
                    type="button"
                    role="link"
                    data-player-artist
                    class="min-w-0 cursor-pointer truncate text-sm leading-5 text-cover/65 transition-colors hover:text-cover active:text-cover"
                    @click="openArtist(artist)"
                  >
                    {{ artist.name }}
                  </button>
                  <span v-else class="truncate text-sm leading-5 text-cover/65">
                    {{ artist.name }}
                  </span>
                </template>
              </template>
              <span v-else class="text-sm leading-5 text-cover/40">
                {{ t("playlist.unknownArtist") }}
              </span>
              <span v-if="qualityLabel" class="shrink-0 text-sm leading-5 text-cover/25">·</span>
              <span
                v-if="qualityLabel"
                class="shrink-0 rounded-sm border border-cover/25 px-1 text-[0.625rem] leading-4 text-cover/55"
              >
                {{ qualityLabel }}
              </span>
            </div>
          </div>

          <button
            ref="lyricBox"
            type="button"
            class="relative flex w-full shrink-0 flex-col items-center justify-center overflow-hidden text-center [transition:height_300ms_ease-out,opacity_250ms_ease-out,margin-top_300ms_ease-out]"
            :class="coverCentered ? 'pointer-events-none' : ''"
            :style="lyricBoxStyle"
            :aria-hidden="coverCentered"
            :tabindex="coverCentered ? -1 : 0"
            @click="emit('open-lyric')"
          >
            <div
              :key="`lyric-roll-${currentIndex}`"
              class="s-lyric-roll flex w-full min-w-0 flex-col items-center"
            >
              <template v-for="line in renderedLines" :key="line.key">
                <span
                  v-if="isWaitRow(line)"
                  :ref="(el) => bindCurrentLine(el as Element | null, line.isCurrent)"
                  role="img"
                  :aria-label="INTERLUDE_TEXT"
                  class="flex w-full min-w-0 max-w-full items-center justify-center"
                  :class="line.isEdge ? 'opacity-45 blur-[2px]' : ''"
                  :style="{
                    minHeight: `${lyricLineHeight}px`,
                    height: `${lyricLineHeight}px`,
                    gap: `${waitDotGap}px`,
                  }"
                >
                  <i
                    v-for="dot in WAIT_DOT_COUNT"
                    :key="dot"
                    class="s-wait-dot block rounded-full"
                    :style="{
                      width: `${waitDotSize}px`,
                      height: `${waitDotSize}px`,
                      animationDelay: `${(dot - 1) * 150}ms`,
                    }"
                  />
                </span>
                <span
                  v-else
                  :ref="(el) => bindCurrentLine(el as Element | null, line.isCurrent)"
                  class="w-full min-w-0 max-w-full bg-clip-text text-transparent"
                  :class="[
                    line.isCurrent
                      ? 'line-clamp-2 whitespace-pre-wrap break-words font-semibold'
                      : 'block truncate',
                    line.isEdge ? 'opacity-45 blur-[2px]' : '',
                  ]"
                  :style="{
                    minHeight: `${lyricLineHeight}px`,
                    lineHeight: `${lyricLineHeight}px`,
                    fontSize: `${line.isCurrent ? lyricFontSize : lyricFontSize - 1}px`,
                    backgroundImage: line.isCurrent
                      ? LYRIC_GRADIENT_PRIMARY
                      : LYRIC_GRADIENT_SECONDARY,
                  }"
                >
                  {{ line.text }}
                </span>
              </template>
            </div>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.s-wait-dot {
  background-color: rgb(var(--s-cover) / 0.92);
  box-shadow: 0 0 0.4rem rgb(var(--s-cover) / 0.35);
  animation: s-wait-dot-breathe 1.5s ease-in-out infinite;
}

@keyframes s-wait-dot-breathe {
  0%,
  100% {
    opacity: 0.35;
    transform: scale(0.8);
  }

  50% {
    opacity: 1;
    transform: scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .s-wait-dot {
    animation: none;
    opacity: 0.9;
  }
}
</style>
