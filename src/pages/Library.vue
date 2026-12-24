<script setup lang="ts">
defineOptions({ name: "Library" });

import type { PlaybackContext } from "@shared/types/player";
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import { useLibraryStore } from "@/stores/library";
import SongList from "@/components/list/SongList.vue";
import { useBatchToggle } from "@/composables/useBatchToggle";
import { useResponsiveLayout } from "@/composables/useResponsiveLayout";
import { formatFileSize } from "@/utils/format";
import IconFolderOpen from "~icons/lucide/folder-open";
import IconRefreshCw from "~icons/lucide/refresh-cw";
import IconLucideListChecks from "~icons/lucide/list-checks";
import * as player from "@/core/player";

const { t } = useI18n();
const libraryStore = useLibraryStore();
const { tracks, scanDirs, scanning, scanProgress } = storeToRefs(libraryStore);

const playbackContext = computed<PlaybackContext>(() => ({
  originId: "library",
  originType: "page",
  originName: t("library.title"),
}));

/** 搜索关键词 */
const searchQuery = ref("");

/** 多选模式 */
const songListRef = shallowRef<InstanceType<typeof SongList> | null>(null);

/** 所有歌曲的总文件大小 */
const totalSize = computed(() => {
  const bytes = tracks.value.reduce((sum, track) => sum + (track.fileSize ?? 0), 0);
  return bytes > 0 ? formatFileSize(bytes) : "";
});

/** 新增目录后立即扫描 */
const handleFolderAdded = (): void => {
  libraryStore.startScan(false);
};

const handleQuickAddFolder = async (): Promise<void> => {
  const res = await libraryStore.addScanDir();
  if (res.success) libraryStore.startScan(false);
};

// 播放全部
const handlePlayAll = (): void => {
  if (tracks.value.length === 0) return;
  player.playFrom(tracks.value, { context: playbackContext.value });
};

// 扫描进度百分比
const scanPercent = computed(() => {
  if (!scanProgress.value || scanProgress.value.total === 0) return 0;
  return Math.round((scanProgress.value.scanned / scanProgress.value.total) * 100);
});

// 目录管理弹窗
const folderDialogOpen = ref(false);

/** 窄屏把目录管理弹窗改成页面式，弹层内容才能独立滚动且不被手势条遮挡 */
const { isCompact } = useResponsiveLayout();

const moreMenuItems = computed<DropdownMenuItem[]>(() => [
  { key: "folders", label: t("library.folders"), icon: IconFolderOpen },
  {
    key: "scan",
    label: scanning.value ? t("library.scanning") : t("library.scanAll"),
    icon: IconRefreshCw,
    disabled: scanning.value || scanDirs.value.length === 0,
  },
]);

/** 顶栏批量管理按钮：进入 / 退出多选 */
const { batchActive, toggleBatch } = useBatchToggle(songListRef);

// 更多菜单
const handleMoreMenu = (key: string): void => {
  switch (key) {
    // 目录管理
    case "folders":
      folderDialogOpen.value = true;
      break;
    // 全量扫描
    case "scan":
      libraryStore.startScan(false);
      break;
  }
};

onActivated(libraryStore.loadAndScan);
</script>

<template>
  <div class="s-safe-page flex flex-col h-full">
    <!-- 顶栏 -->
    <div class="shrink-0 px-5 pb-2 lt-compact:px-4">
      <div class="flex items-center justify-between mt-2 mb-4">
        <div
          class="flex items-baseline gap-4 lt-compact:flex-col lt-compact:items-start lt-compact:gap-1"
        >
          <h1 class="text-3xl font-bold text-on-surface text-balance lt-compact:text-2xl">
            {{ t("library.title") }}
          </h1>
          <!-- 统计或进度 -->
          <Transition name="fade" mode="out-in">
            <div
              v-if="scanning && scanProgress"
              key="progress"
              class="flex items-center gap-2 text-sm text-on-surface-variant/50"
            >
              <SLoading class="size-3.5 text-primary shrink-0" />
              <span class="tabular-nums">
                {{
                  t("library.scanProgress", {
                    scanned: scanProgress.scanned,
                    total: scanProgress.total,
                  })
                }}
              </span>
              <span class="text-on-surface-variant/40">{{ scanPercent }}%</span>
            </div>
            <div
              v-else-if="tracks.length > 0"
              key="stats"
              class="flex items-center gap-3 text-sm text-on-surface-variant/50"
            >
              <span class="flex items-center gap-1">
                <IconLucideMusic class="size-3.5" />
                {{ t("common.totalSongs", { count: tracks.length }) }}
              </span>
              <span v-if="totalSize" class="flex items-center gap-1">
                <IconLucideHardDrive class="size-3.5" />
                {{ totalSize }}
              </span>
            </div>
          </Transition>
        </div>
      </div>
      <div class="flex items-center justify-between gap-4 lt-compact:gap-2">
        <div class="flex items-center gap-3">
          <SButton
            type="primary"
            variant="secondary"
            round
            :disabled="tracks.length === 0"
            @click="handlePlayAll"
          >
            <template #icon>
              <IconLucidePlay />
            </template>
            <span class="lt-compact:sr-only">{{ t("common.playAll") }}</span>
          </SButton>
          <SButton
            variant="secondary"
            circle
            :disabled="scanning || scanDirs.length === 0"
            @click="libraryStore.startScan(true)"
          >
            <template #icon>
              <IconLucideRefreshCw :class="{ 'animate-spin': scanning }" />
            </template>
          </SButton>
          <SButton
            data-batch-toggle
            variant="secondary"
            circle
            :type="batchActive ? 'primary' : 'default'"
            :aria-pressed="batchActive"
            :disabled="tracks.length === 0"
            :title="batchActive ? t('songList.batch.exitSelection') : t('songList.batch.manage')"
            :aria-label="
              batchActive ? t('songList.batch.exitSelection') : t('songList.batch.manage')
            "
            @click="toggleBatch"
          >
            <template #icon>
              <IconLucideListChecks />
            </template>
          </SButton>
          <SDropdownMenu :items="moreMenuItems" align="start" @select="handleMoreMenu">
            <template #trigger>
              <SButton variant="secondary" circle>
                <template #icon>
                  <IconLucideEllipsis />
                </template>
              </SButton>
            </template>
          </SDropdownMenu>
        </div>
        <SInput
          v-model="searchQuery"
          :placeholder="t('common.search')"
          clearable
          round
          class="w-40 focus-within:w-56 lt-compact:w-0 lt-compact:min-w-0 lt-compact:flex-1 lt-compact:max-w-40"
          data-search-input
        >
          <template #prefix>
            <IconLucideSearch class="size-4 text-on-surface-variant/40 shrink-0" />
          </template>
        </SInput>
      </div>
    </div>
    <!-- 曲目列表 -->
    <div v-if="tracks.length > 0" class="flex-1 min-h-0">
      <SongList
        ref="songListRef"
        :items="tracks"
        :search-query="searchQuery"
        :playback-context="playbackContext"
        sort-key="library"
        enable-sort
        show-size
      />
    </div>
    <!-- 空状态：无目录或无歌曲 -->
    <div v-else class="flex-1 flex items-center justify-center">
      <div class="text-center text-on-surface-variant/50">
        <IconLucideMusic class="size-12 mx-auto mb-3 opacity-30" />
        <div class="text-sm mb-1">{{ t("library.empty") }}</div>
        <div class="text-xs mb-4 opacity-70">{{ t("library.emptyHint") }}</div>
        <SButton type="primary" variant="secondary" @click="handleQuickAddFolder">
          <template #icon><IconLucideFolderPlus /></template>
          {{ t("library.addFolder") }}
        </SButton>
      </div>
    </div>
    <!-- 文件夹管理 -->
    <SDialog
      v-model:open="folderDialogOpen"
      :title="t('library.folders')"
      :description="t('library.foldersDescription')"
      width="480px"
      :fullscreen="isCompact"
    >
      <FolderManager @added="handleFolderAdded" />
    </SDialog>
  </div>
</template>
