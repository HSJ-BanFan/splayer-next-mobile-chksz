<script setup lang="ts">
import type { Track } from "@shared/types/player";
import type { SVirtualListExposed } from "@/components/ui/SVirtualList.vue";
import { useQueuePanel } from "@/composables/useQueuePanel";
import { useDragSort } from "@/composables/useDragSort";
import * as player from "@/core/player";
import { resolveTrackCover } from "@shared/utils/track";

withDefaults(
  defineProps<{
    /** 抽屉模式：放大触摸目标并收窄行内边距 */
    compact?: boolean;
  }>(),
  { compact: false },
);

defineEmits<{ close: [] }>();

/** 列表行高，与行内 py-1 + h-16 之和保持一致 */
const LIST_ITEM_HEIGHT = 72;
/** 列表上下内边距，拖拽计算目标位置时需要扣除 */
const LIST_PADDING = 32;

const { t } = useI18n();
const listRef = shallowRef<SVirtualListExposed | null>(null);
const {
  statusStore,
  queue,
  queueLength,
  formatArtists,
  playAt,
  removeAt,
  clearConfirmOpen,
  moreRcmdSepIndex,
  clearAll,
  scrollToCurrent,
} = useQueuePanel({ listRef });

/** 长按整行进入拖拽排序，拖动期间只显示行内插入指示，不渲染任何悬浮副本 */
const { isDragging, draggedIndex, dropIndicator, handlePointerDown } = useDragSort({
  virtualListRef: listRef,
  itemCount: queueLength,
  onReorder: (from, to) => player.moveInQueue(from, to),
  paddingTop: LIST_PADDING,
  triggerMode: "longpress",
});
</script>

<template>
  <div class="flex flex-col h-full min-h-0 text-cover">
    <div
      class="shrink-0 flex items-start justify-between gap-4 pl-1 pb-4"
      :class="compact ? 'pr-3' : 'pr-20'"
    >
      <div class="flex flex-col min-w-0 pl-2.5">
        <h2 class="m-0 text-2xl font-semibold leading-tight truncate">
          {{ t("playlist.title") }}
        </h2>
        <span class="text-sm text-cover/55 mt-1">
          {{ t("common.totalSongs", { count: queueLength }) }}
        </span>
        <div
          v-if="statusStore.heartMode"
          class="mt-2 flex items-center gap-2 text-sm text-cover/55"
          :title="t('player.heartMode.wantMoreHint')"
        >
          <SSwitch
            :model-value="statusStore.heartModeWantMore"
            @update:model-value="player.setHeartModeWantMore"
          />
          <span>{{ t("player.heartMode.wantMore") }}</span>
        </div>
      </div>
      <div class="shrink-0 flex items-center gap-3">
        <SButton
          type="cover"
          variant="secondary"
          round
          :size="compact ? 44 : 40"
          :disabled="queueLength === 0"
          @click="scrollToCurrent"
        >
          <template #icon><IconLucideLocate /></template>
        </SButton>
        <SButton
          type="cover"
          variant="secondary"
          round
          :size="compact ? 44 : 40"
          :disabled="queueLength === 0"
          @click="clearConfirmOpen = true"
        >
          <template #icon><IconLucideTrash2 /></template>
        </SButton>
        <SButton
          type="cover"
          variant="secondary"
          round
          :size="compact ? 44 : 40"
          @click="$emit('close')"
        >
          <template #icon><IconLucideX /></template>
        </SButton>
      </div>
    </div>
    <!-- 列表 -->
    <div
      v-if="queueLength > 0"
      class="flex-1 min-h-0"
      :class="{ 'cursor-grabbing select-none': isDragging }"
      :style="{
        maskImage:
          'linear-gradient(180deg, transparent 0px, #000 32px, #000 calc(100% - 32px), transparent 100%)',
      }"
    >
      <SVirtualList
        ref="listRef"
        :items="queue"
        :item-height="LIST_ITEM_HEIGHT"
        :padding-top="LIST_PADDING"
        :padding-bottom="LIST_PADDING"
        item-fixed
        cover
        height="100%"
        :default-scroll-index="Math.max(0, statusStore.playIndex)"
        :get-item-key="(item: Track) => item.id"
        :separator-index="moreRcmdSepIndex"
        :separator-height="compact ? 28 : 32"
      >
        <template #separator>
          <div class="flex h-full items-center gap-2 px-3.5">
            <div class="h-px flex-1 bg-cover/15" />
            <span class="shrink-0 text-[11px] leading-none text-cover/50">
              {{ t("player.heartMode.moreRcmd") }}
            </span>
            <div class="h-px flex-1 bg-cover/15" />
          </div>
        </template>
        <template #default="{ item, index }: { item: Track; index: number }">
          <div class="relative pl-1 py-1" :class="compact ? 'pr-3' : 'pr-20'">
            <div
              v-if="isDragging && dropIndicator.index === index"
              class="queue-drop-line absolute left-4 right-4 z-10"
              :class="[dropIndicator.position === 'top' ? 'top-0' : 'bottom-0']"
            />
            <div
              class="queue-row group relative flex items-center gap-3 px-2.5 h-16 rounded-xl cursor-pointer transition-[background-color,opacity] duration-150"
              :class="[
                index === statusStore.playIndex
                  ? 'bg-cover/14 text-cover'
                  : 'hover:bg-cover/8 active:bg-cover/12',
                { 'queue-row--dragging': isDragging && draggedIndex === index },
              ]"
              @click="playAt(index)"
              @pointerdown="handlePointerDown($event, index, item.title)"
              @mousedown="handlePointerDown($event, index, item.title)"
              @touchstart.passive="handlePointerDown($event, index, item.title)"
              @dragstart.prevent
              @contextmenu.prevent
            >
              <!-- 当前播放：左侧 indicator -->
              <span
                v-if="index === statusStore.playIndex"
                class="absolute left-0 top-3 bottom-3 w-0.5 rounded-full bg-cover"
              />
              <SImg :src="resolveTrackCover(item)" class="size-12 rounded-lg shrink-0" />
              <div class="flex-1 min-w-0">
                <div class="text-base font-medium leading-snug flex items-center gap-1.5">
                  <span class="truncate">{{ item.title }}</span>
                  <span
                    v-if="item.recommended && !item.moreRcmd"
                    class="shrink-0 rounded px-1 text-[10px] leading-4 bg-cover/12 text-cover/70"
                  >
                    {{ t("player.heartMode.aiRcmd") }}
                  </span>
                </div>
                <div
                  class="text-sm truncate leading-snug mt-0.5"
                  :class="index === statusStore.playIndex ? 'text-cover/70' : 'text-cover/55'"
                >
                  {{ formatArtists(item.artists) }}
                </div>
              </div>
              <!-- 触摸设备没有 hover，删除入口常驻 -->
              <SButton
                type="cover"
                variant="ghost"
                circle
                :size="compact ? 44 : 'tiny'"
                :class="compact ? 'text-cover/50' : 'opacity-0 group-hover:opacity-100'"
                @click.stop="removeAt(index)"
              >
                <template #icon><IconLucideX /></template>
              </SButton>
            </div>
          </div>
        </template>
      </SVirtualList>
    </div>
    <!-- 空 -->
    <div v-else class="flex-1 flex items-center justify-center text-cover/35">
      <div class="text-center">
        <IconLucideListMusic class="size-10 mx-auto mb-2 opacity-40" />
        <div class="text-sm">{{ t("playlist.empty") }}</div>
      </div>
    </div>

    <!-- 清空确认 -->
    <SDialog v-model:open="clearConfirmOpen" :title="t('playlist.clearConfirmTitle')">
      {{ t("playlist.clearConfirmContent") }}
      <template #footer="{ close }">
        <SButton variant="secondary" @click="close">
          {{ t("common.cancel") }}
        </SButton>
        <SButton type="error" variant="secondary" @click="clearAll">
          {{ t("common.confirm") }}
        </SButton>
      </template>
    </SDialog>
  </div>
</template>

<style scoped>
.queue-row {
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}

/* 拖动中的原行留在原位充当占位槽，结束后由 Vue 移除类名恢复不透明 */
.queue-row--dragging {
  opacity: 0.45;
  box-shadow: inset 0 0 0 1px rgb(var(--s-primary) / 0.35);
}

/* 行内插入线用主题色加粗并带两端圆点，不依赖任何跟随指针的悬浮元素 */
.queue-drop-line {
  height: 3px;
  border-radius: 9999px;
  background-color: rgb(var(--s-primary));
  pointer-events: none;
}

.queue-drop-line::before,
.queue-drop-line::after {
  content: "";
  position: absolute;
  top: 50%;
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  background-color: inherit;
  transform: translateY(-50%);
}

.queue-drop-line::before {
  left: -2px;
}

.queue-drop-line::after {
  right: -2px;
}
</style>
