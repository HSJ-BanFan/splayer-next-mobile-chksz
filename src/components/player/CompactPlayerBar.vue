<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { setPlayerExpanded } from "@/services/playerTransition";
import { formatArtists, resolveTrackCover } from "@shared/utils/track";
import * as player from "@/core/player";
import QueuePanel from "@/components/player/FullPlayer/shared/QueuePanel.vue";

const status = useStatusStore();
const media = useMediaStore();
const { isPlaying, isLoading } = storeToRefs(status);

/** 加载中的歌曲用队列当前项兜底，与全屏封面取值口径一致 */
const displayTrack = computed(() => media.track ?? status.currentTrack);

/** 底栏只有 44px 见方，只取 300px 缩略图，不为这么小的尺寸解码大图 */
const cover = computed(() => resolveTrackCover(displayTrack.value));

/** 歌手合并成一行纯文本，歌手跳转统一放在全屏播放页 */
const artists = computed(() => formatArtists(displayTrack.value?.artists));

/** 非交互进度线的宽度百分比 */
const progressPercent = computed(() => Math.min(100, Math.max(0, status.progress * 100)));

/** 展开全屏播放页，复用封面共享元素过渡 */
const expand = (): void => setPlayerExpanded(true);

/** 开关播放队列面板，面板与全屏播放页共用同一个组件 */
const toggleQueue = (): void => {
  status.outerQueueOpen = !status.outerQueueOpen;
};

/** 关闭播放队列面板 */
const closeQueue = (): void => {
  status.outerQueueOpen = false;
};
</script>

<template>
  <!-- 高度由外层插槽决定，内容行不低于 64px -->
  <div class="relative flex h-full min-h-16 w-full flex-col">
    <!-- 进度：只读细线，不可拖拽、无时间文字与提示，固定在播放条上方 -->
    <div aria-hidden="true" class="h-[3px] w-full shrink-0 bg-on-surface/15">
      <div class="h-full bg-primary" :style="{ width: `${progressPercent}%` }" />
    </div>
    <div class="flex flex-1 items-center gap-3 px-4">
      <!-- 封面：data-player-cover 供展开全屏时匹配共享元素 -->
      <button
        type="button"
        class="size-11 shrink-0 overflow-hidden rounded-lg"
        data-player-cover="bar"
        :aria-label="displayTrack?.title"
        @click="expand"
      >
        <SImg :src="cover" class="size-full" />
      </button>
      <!-- 曲名与歌手：整块点击展开 -->
      <button
        type="button"
        class="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-left"
        @click="expand"
      >
        <span class="w-full truncate text-sm font-medium leading-tight">
          {{ displayTrack?.title }}
        </span>
        <span class="w-full truncate text-xs leading-tight text-on-surface-variant">
          {{ artists || $t("playlist.unknownArtist") }}
        </span>
      </button>
      <div class="flex shrink-0 items-center gap-3">
        <!-- 唯一主操作：播放 / 暂停，按用户习惯放在队列（列表）按钮左侧 -->
        <SButton
          type="primary"
          variant="secondary"
          circle
          ripple
          :size="44"
          :loading="isLoading"
          :disabled="!displayTrack && !isLoading"
          data-player-bar-toggle
          @click="player.togglePlay()"
        >
          <template #icon>
            <SIconSwap :active="isPlaying">
              <template #on><IconLucidePause /></template>
              <template #off><IconLucidePlay /></template>
            </SIconSwap>
          </template>
        </SButton>
        <!-- 队列：与全屏播放页渲染同一个队列面板，外观完全一致 -->
        <SButton
          type="primary"
          variant="ghost"
          circle
          :size="44"
          :title="$t('playlist.title')"
          :class="status.outerQueueOpen ? undefined : 'text-on-surface-variant'"
          data-player-bar-queue
          @click="toggleQueue"
        >
          <template #icon><IconLucideListMusic /></template>
        </SButton>
      </div>
    </div>
  </div>
  <!-- 队列面板：窄屏为底部抽屉，宽屏为行内列，与全屏播放页共用 -->
  <QueuePanel v-if="status.outerQueueOpen" @close="closeQueue" />
</template>
