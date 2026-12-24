<script setup lang="ts">
import { computed } from "vue";
import type { Track } from "@shared/types/player";
import { useSongDisplay } from "@/composables/useSongDisplay";

const props = withDefaults(
  defineProps<{
    track: Track;
    /** 64px 紧凑列表行使用更小的上间距 */
    dense?: boolean;
    /** 封面尺寸，全屏可传 original */
    variant?: "thumbnail" | "original";
    /** 是否在挂载及切歌时自动补全，默认开启 */
    autoFetch?: boolean;
  }>(),
  {
    dense: false,
    variant: "thumbnail",
    autoFetch: true,
  },
);

const { display, loading, songLoading, failed, refresh } = useSongDisplay(() => props.track, {
  variant: () => props.variant,
  autoFetch: props.autoFetch,
});

const ratingMissing = computed(() => !display.value.rating);
const facetsMissing = computed(() => display.value.facets.length === 0);
const ratingText = computed(() =>
  ratingMissing.value && songLoading.value ? "…" : display.value.ratingText,
);
const facetsText = computed(() =>
  facetsMissing.value && songLoading.value ? "…" : display.value.facetsText,
);

defineExpose({ display, loading, songLoading, refresh });
</script>

<template>
  <div
    class="song-display-meta flex min-w-0 items-center gap-1.5 overflow-hidden text-xs leading-4"
    :class="dense ? 'mt-0.5' : 'mt-1'"
  >
    <div class="flex shrink-0 items-center gap-1" data-field="rating">
      <span class="song-display-meta__label">评分</span>
      <span
        class="song-display-meta__value"
        :class="ratingMissing ? 'song-display-meta__empty' : 'font-medium'"
        :title="ratingText"
      >
        {{ ratingText }}
      </span>
    </div>
    <span class="h-2.5 w-px shrink-0 bg-current opacity-20" aria-hidden="true" />
    <div class="flex min-w-0 flex-1 items-center gap-1" data-field="facets">
      <span class="song-display-meta__label shrink-0">分面</span>
      <span
        class="song-display-meta__value min-w-0 truncate"
        :class="facetsMissing ? 'song-display-meta__empty' : 'font-medium'"
        :title="display.facetsText"
      >
        {{ facetsText }}
      </span>
    </div>
    <button
      v-if="failed && !loading"
      type="button"
      class="song-display-meta__retry shrink-0"
      aria-label="重试补全评分与分面"
      title="重新获取评分与分面"
      @click.stop="refresh"
    >
      重试
    </button>
  </div>
</template>

<style scoped>
.song-display-meta__retry {
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

.song-display-meta__retry:hover {
  opacity: 0.75;
}
</style>
