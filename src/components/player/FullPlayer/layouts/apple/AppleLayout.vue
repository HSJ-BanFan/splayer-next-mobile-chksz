<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { setPlayerExpanded } from "@/services/playerTransition";
import { useResponsiveLayout } from "@/composables/useResponsiveLayout";
import { useFullPlayer } from "../../context";

const { t } = useI18n();
const status = useStatusStore();
const media = useMediaStore();
const { showLyric } = storeToRefs(status);
const { onBarEnter, onBarLeave } = useFullPlayer();
const { isCompact } = useResponsiveLayout();

const hasLyric = computed(() => media.parsedLyric.length > 0 || media.lyricLoading);

/** 不看队列时信息列是否居中 */
const centeredWithoutQueue = computed(() => !showLyric.value || !hasLyric.value);

/** 歌词隐藏或无歌词时，信息列平移到屏幕中央 */
const infoCentered = computed(() => !status.fullQueueOpen && centeredWithoutQueue.value);

const lyricVisible = computed(() => showLyric.value && hasLyric.value && !status.fullQueueOpen);

/** 封面与控制列：窄屏堆叠到顶部并收缩尺寸 */
const coverColumnClass = computed(() =>
  isCompact.value
    ? "relative w-full flex-none flex items-center justify-center pt-2"
    : "absolute inset-y-0 left-0 w-[45%] flex items-center justify-center transition-transform duration-500 ease-[cubic-bezier(0.5,0,0.5,1)]",
);

const coverColumnStyle = computed(() =>
  isCompact.value || !infoCentered.value
    ? undefined
    : { transform: "translateX(calc(50vw - 50%))" },
);

const coverBoxClass = computed(() =>
  isCompact.value
    ? "w-[min(58vw,32vh)] flex flex-col gap-4"
    : "w-[min(50vh,38vw)] flex flex-col gap-[4vh]",
);

const lyricColumnClass = computed(() => {
  if (isCompact.value) return "relative flex-1 min-h-0 w-full px-4 pb-2";
  return [
    "group absolute inset-y-0 right-0 w-[55%] pr-20 flex flex-col transition-opacity duration-500 ease-[cubic-bezier(0.5,0,0.5,1)]",
    lyricVisible.value ? "opacity-100" : "opacity-0 pointer-events-none",
  ];
});

/** 窄屏队列已改为底部抽屉，列占位直接收起 */
const queueColumnClass = computed(() =>
  isCompact.value ? "hidden" : "absolute inset-y-0 right-0 w-[55%] pl-4 py-6 flex items-center",
);

const toggleLyric = (): void => {
  if (status.fullQueueOpen) {
    status.fullQueueOpen = false;
    showLyric.value = true;
  } else {
    showLyric.value = !showLyric.value;
  }
};
</script>

<template>
  <PlayerTopBar />
  <!-- 收起把手 -->
  <div
    class="app-no-drag absolute top-[calc(1rem_+_var(--safe-top))] left-1/2 -translate-x-1/2 z-20"
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <SButton
      type="cover"
      variant="ghost"
      size="auto"
      class="px-4 py-3 rounded-full"
      :aria-label="t('player.collapse')"
      @click="setPlayerExpanded(false)"
    >
      <span class="block w-14 h-1.2 rounded-full bg-cover/40" />
    </SButton>
  </div>
  <div
    class="absolute inset-x-0 top-[calc(3.5rem_+_var(--safe-top))] bottom-[calc(4rem_+_var(--safe-bottom))]"
    :class="isCompact ? 'flex flex-col' : ''"
  >
    <!-- 左侧封面与控制-->
    <div :class="coverColumnClass" :style="coverColumnStyle">
      <div :class="coverBoxClass" @mouseenter="onBarEnter" @mouseleave="onBarLeave">
        <PlayerCover
          class="w-full aspect-square rounded-xl shadow-[0_16px_40px_rgba(0,0,0,0.3)] transition-shadow duration-500 ease-out"
        />
        <AppleControls />
      </div>
    </div>
    <!-- 右侧歌词 -->
    <div :class="lyricColumnClass">
      <PlayerLyric :visible="lyricVisible" />
      <LyricActions />
    </div>
    <!-- 播放队列 -->
    <div :class="[queueColumnClass, status.fullQueueOpen ? '' : 'pointer-events-none']">
      <!-- 封面需移开时延后淡出-->
      <Transition
        :enter-active-class="`transition-opacity duration-500 ${centeredWithoutQueue ? 'delay-250' : ''}`"
        enter-from-class="opacity-0"
        leave-active-class="transition-opacity duration-500"
        leave-to-class="opacity-0"
      >
        <div v-if="status.fullQueueOpen" class="w-full h-full">
          <QueuePanel @close="status.fullQueueOpen = false" />
        </div>
      </Transition>
    </div>
  </div>
  <!-- 右下角开关-->
  <div
    data-player-layout="bottom-bar"
    class="absolute bottom-[calc(1rem_+_var(--safe-bottom))] right-6 h-16 z-10 flex items-center gap-4"
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="opacity-45 hover:opacity-80"
      :disabled="!hasLyric"
      @click="toggleLyric"
    >
      <IconSpAmLyricsActive v-if="lyricVisible" class="size-9" />
      <IconSpAmLyrics v-else class="size-9" />
    </SButton>
    <!-- FM模式下无播放列表，应禁用此按钮-->
    <SButton
      v-if="!status.fmMode"
      type="cover"
      variant="text"
      size="auto"
      class="opacity-45 hover:opacity-80"
      @click="status.fullQueueOpen = !status.fullQueueOpen"
    >
      <IconSpAmPlaylistActive v-if="status.fullQueueOpen" class="size-9" />
      <IconSpAmPlaylist v-else class="size-9" />
    </SButton>
  </div>
</template>
