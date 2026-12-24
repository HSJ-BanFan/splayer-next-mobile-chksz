<script setup lang="ts">
defineOptions({ name: "Folders" });

import type { Track } from "@shared/types/player";
import type { FolderNode } from "@/types/folder";
import { useLibraryStore } from "@/stores/library";
import { usePlaylistStore } from "@/stores/playlist";
import { toast } from "@/composables/useToast";
import { ErrorCode } from "@shared/types/errors";
import {
  listScanDirCandidates,
  type ScanDirCandidate,
} from "@/platform/android/adapters/libraryIndex";
import SongList from "@/components/list/SongList.vue";
import { useBatchToggle } from "@/composables/useBatchToggle";
import * as player from "@/core/player";
import IconLucideFolder from "~icons/lucide/folder";
import IconLucideFolderOpen from "~icons/lucide/folder-open";
import IconLucideMusic from "~icons/lucide/music";
import IconLucideChevronRight from "~icons/lucide/chevron-right";
import IconLucidePlay from "~icons/lucide/play";
import IconLucideListChecks from "~icons/lucide/list-checks";
import IconLucideListPlus from "~icons/lucide/list-plus";
import IconLucideFolderPlus from "~icons/lucide/folder-plus";
import IconLucideArrowLeft from "~icons/lucide/arrow-left";

const { t } = useI18n();
const router = useRouter();
const libraryStore = useLibraryStore();
const playlistStore = usePlaylistStore();
const { tracks, initialized, folderTree, folderCount, scanning, scanDirs } =
  storeToRefs(libraryStore);

const trackCount = computed(() => tracks.value.filter((tr) => !!tr.path).length);

const expanded = ref<string[]>([]);
const selectedFolder = shallowRef<FolderNode | null>(null);
const songListRef = shallowRef<InstanceType<typeof SongList> | null>(null);
const createOpen = ref(false);
const searchQuery = ref("");
/** 文件夹列表视图与文件夹内音乐视图的切换 */
const viewMode = ref<"tree" | "songs">("tree");

/** 顶栏批量管理按钮：进入 / 退出多选 */
const { batchActive, toggleBatch } = useBatchToggle(songListRef);

/** 进入所选文件夹的音乐列表 */
const openFolder = (): void => {
  if (selectedFolder.value) viewMode.value = "songs";
};

/** 退回文件夹列表 */
const backToTree = (): void => {
  viewMode.value = "tree";
};

// 默认展开/选中只在首次拿到非空树时执行一次，之后用户的折叠/选择不再被覆盖
let defaultsApplied = false;

const findFolder = (nodes: FolderNode[], path: string): FolderNode | null => {
  for (const node of nodes) {
    if (node.path === path) return node;
    const hit = findFolder(node.children, path);
    if (hit) return hit;
  }
  return null;
};

watch(
  [folderTree, initialized],
  ([current, init]) => {
    if (current.length === 0) {
      selectedFolder.value = null;
      defaultsApplied = false;
      viewMode.value = "tree";
      return;
    }
    if (!defaultsApplied && init) {
      expanded.value = current.map((root) => root.path);
      selectedFolder.value = current[0];
      defaultsApplied = true;
      return;
    }
    /** 树结构变了，按 path 重新定位选中项 */
    if (selectedFolder.value) {
      const same = findFolder(current, selectedFolder.value.path);
      if (!same) selectedFolder.value = current[0];
      else if (same !== selectedFolder.value) selectedFolder.value = same;
    } else if (init) {
      selectedFolder.value = current[0];
    }
  },
  { immediate: true },
);

const selectedTracks = computed<Track[]>(() => {
  const folder = selectedFolder.value;
  return folder ? toRaw(folder.tracks) : [];
});

// 刷新曲库会替换节点对象，仅在实际切换目录时清空搜索
watch(
  () => selectedFolder.value?.path,
  () => {
    searchQuery.value = "";
  },
);

const handlePlayAll = (): void => {
  if (selectedTracks.value.length === 0) return;
  player.playFrom(selectedTracks.value);
};

/** 在文件夹页添加扫描目录：先列出候选目录，再按需加入或交给系统选择器 */
const addOpen = ref(false);
const candidates = ref<ScanDirCandidate[]>([]);
const candidatesLoading = ref(false);
/** 正在通过系统选择器添加 */
const pickingFolder = ref(false);
/** 正在加入的候选目录地址，用于单条 loading */
const addingDir = ref("");

/** 拉取可添加的候选目录 */
const loadCandidates = async (): Promise<void> => {
  candidatesLoading.value = true;
  try {
    candidates.value = await listScanDirCandidates();
  } finally {
    candidatesLoading.value = false;
  }
};

/** 打开添加目录弹窗并刷新候选 */
const openAddDialog = (): void => {
  addOpen.value = true;
  loadCandidates();
};

/** 加入候选目录，成功后关闭弹窗并跑一次全量扫描把新曲目并入树 */
const handleAddCandidate = async (candidate: ScanDirCandidate): Promise<void> => {
  if (candidate.added || addingDir.value) return;
  addingDir.value = candidate.uri;
  try {
    const res = await libraryStore.addScanDir(candidate.uri);
    if (res.success) {
      addOpen.value = false;
      libraryStore.startScan(false);
      return;
    }
    // 重复与嵌套都是静默忽略，只刷新候选让列表反映最新状态
    if (res.error === ErrorCode.SCAN_DIR_EXISTS || res.error === ErrorCode.SCAN_DIR_NESTED) {
      await loadCandidates();
      return;
    }
    if (res.error && res.error !== ErrorCode.SCAN_DIR_NOT_SELECTED) toast.error(res.error);
  } finally {
    addingDir.value = "";
  }
};

/** 用系统选择器添加候选列表之外的目录，重复选择同样静默忽略 */
const handleSystemPicker = async (): Promise<void> => {
  if (pickingFolder.value) return;
  pickingFolder.value = true;
  try {
    const res = await libraryStore.addScanDir();
    if (res.success) {
      addOpen.value = false;
      libraryStore.startScan(false);
      return;
    }
    if (res.error === ErrorCode.SCAN_DIR_EXISTS || res.error === ErrorCode.SCAN_DIR_NESTED) {
      await loadCandidates();
      return;
    }
    if (res.error && res.error !== ErrorCode.SCAN_DIR_NOT_SELECTED) toast.error(res.error);
  } finally {
    pickingFolder.value = false;
  }
};

/** 文件夹创建为本地歌单 */
const handleCreated = async (playlistId: string): Promise<void> => {
  const count = await playlistStore.addTracks(playlistId, selectedTracks.value);
  toast.success(t("collection.tracksAdded", { count }));
};

const getKey = (node: FolderNode): string => node.path;
const getChildren = (node: FolderNode): FolderNode[] | undefined =>
  node.children.length > 0 ? node.children : undefined;

onActivated(libraryStore.loadAndScan);
</script>

<template>
  <div class="s-safe-page flex flex-col h-full">
    <div class="shrink-0 px-5 pb-2 lt-compact:px-4">
      <div
        class="flex items-baseline gap-4 mt-2 mb-4 lt-compact:flex-col lt-compact:items-start lt-compact:gap-1"
      >
        <h1 class="text-3xl font-bold text-on-surface text-balance lt-compact:text-2xl">
          {{ t("folder.label") }}
        </h1>
        <div
          v-if="trackCount > 0"
          class="flex items-center gap-3 text-sm text-on-surface-variant/50"
        >
          <span class="flex items-center gap-1">
            <IconLucideFolder class="size-3.5" />
            {{ t("folder.totalFolders", { count: folderCount }) }}
          </span>
          <span class="flex items-center gap-1">
            <IconLucideMusic class="size-3.5" />
            {{ t("common.totalSongs", { count: trackCount }) }}
          </span>
        </div>
      </div>
    </div>
    <div v-if="folderTree.length > 0" class="flex min-h-0 flex-1 flex-col gap-2">
      <!-- 当前选中的文件夹 -->
      <div
        class="mx-3 shrink-0 rounded-xl border border-solid border-primary/12 bg-surface-panel px-3 py-2 lt-compact:mx-3"
      >
        <div class="flex items-center gap-2">
          <SButton
            type="primary"
            variant="secondary"
            size="small"
            round
            :disabled="selectedTracks.length === 0"
            @click="handlePlayAll"
          >
            <template #icon><IconLucidePlay /></template>
            <span class="lt-compact:sr-only">{{ t("common.playAll") }}</span>
          </SButton>
          <SButton
            variant="secondary"
            circle
            size="small"
            :disabled="scanning || scanDirs.length === 0"
            :aria-label="t('library.scanAll')"
            :title="t('library.scanAll')"
            @click="libraryStore.startScan(true)"
          >
            <template #icon>
              <IconLucideRefreshCw :class="{ 'animate-spin': scanning }" />
            </template>
          </SButton>
          <SButton
            v-if="viewMode === 'songs'"
            data-batch-toggle
            variant="secondary"
            circle
            size="small"
            :type="batchActive ? 'primary' : 'default'"
            :aria-pressed="batchActive"
            :disabled="selectedTracks.length === 0"
            :title="batchActive ? t('songList.batch.exitSelection') : t('songList.batch.manage')"
            :aria-label="
              batchActive ? t('songList.batch.exitSelection') : t('songList.batch.manage')
            "
            @click="toggleBatch"
          >
            <template #icon><IconLucideListChecks /></template>
          </SButton>
          <SButton
            v-else
            variant="secondary"
            circle
            size="small"
            :disabled="selectedTracks.length === 0"
            :title="t('collection.create', { type: t('collection.playlist') })"
            :aria-label="t('collection.create', { type: t('collection.playlist') })"
            @click="createOpen = true"
          >
            <template #icon><IconLucideListPlus /></template>
          </SButton>
          <button
            type="button"
            class="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-1 text-left"
            @click="openFolder"
          >
            <IconLucideFolderOpen class="size-4 shrink-0 text-primary" />
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm font-medium">{{ selectedFolder?.name }}</span>
              <span
                v-if="selectedFolder && selectedFolder.path !== selectedFolder.name"
                class="block truncate text-xs text-on-surface-variant/60"
              >
                {{ selectedFolder.path }}
              </span>
            </span>
            <span class="flex shrink-0 items-center gap-1 text-xs text-on-surface-variant/60">
              <IconLucideMusic class="size-3.5" />
              {{ selectedTracks.length }}
            </span>
            <IconLucideChevronRight
              v-if="viewMode === 'tree'"
              class="size-4 shrink-0 text-on-surface-variant/50"
            />
          </button>
          <SButton
            v-if="viewMode === 'songs'"
            variant="secondary"
            circle
            size="small"
            :aria-label="t('common.back')"
            :title="t('common.back')"
            @click="backToTree"
          >
            <template #icon><IconLucideArrowLeft /></template>
          </SButton>
        </div>
      </div>
      <!-- 文件夹列表 -->
      <div v-if="viewMode === 'tree'" class="flex min-h-0 flex-1 flex-col gap-2 px-3 pb-3">
        <div
          class="min-h-0 flex-1 overflow-hidden rounded-xl border border-solid border-primary/12 bg-surface-panel"
        >
          <STree
            v-model="selectedFolder"
            v-model:expanded="expanded"
            :items="folderTree"
            :get-key="getKey"
            :get-children="getChildren"
            :indent="16"
          >
            <template #node="{ node, isExpanded, hasChildren }">
              <IconLucideChevronRight
                v-if="hasChildren"
                class="size-4 shrink-0 text-on-surface-variant/70 transition-transform duration-200"
                :class="isExpanded ? 'rotate-90' : ''"
              />
              <span v-else class="size-4 shrink-0" />
              <component
                :is="isExpanded && hasChildren ? IconLucideFolderOpen : IconLucideFolder"
                class="size-4 shrink-0"
              />
              <span class="min-w-0 flex-1 truncate text-sm">{{ node.name }}</span>
              <span class="shrink-0 text-xs text-on-surface-variant/50 tabular-nums">
                {{ node.tracks.length }}
              </span>
            </template>
          </STree>
        </div>
        <SButton class="shrink-0" variant="secondary" block @click="openAddDialog">
          <template #icon><IconLucideFolderPlus /></template>
          {{ t("library.addFolder") }}
        </SButton>
      </div>
      <!-- 该文件夹内的音乐 -->
      <div v-else class="flex min-h-0 flex-1 flex-col">
        <div class="flex shrink-0 items-center justify-end px-3 mb-1.5">
          <SInput
            v-model="searchQuery"
            :placeholder="t('common.search')"
            clearable
            round
            class="w-48 min-w-0 focus-within:w-64 lt-compact:flex-1 lt-compact:max-w-56"
            data-search-input
          >
            <template #prefix>
              <IconLucideSearch class="size-4 text-on-surface-variant/40 shrink-0" />
            </template>
          </SInput>
        </div>
        <div class="min-h-0 flex-1 min-w-0">
          <SongList
            v-if="selectedTracks.length > 0"
            ref="songListRef"
            :items="selectedTracks"
            :search-query="searchQuery"
            show-album
            show-duration
            sort-key="folders"
            enable-sort
          />
          <div v-else class="flex h-full items-center justify-center">
            <div class="text-center text-on-surface-variant/50">
              <IconLucideMusic class="size-10 mx-auto mb-2 opacity-30" />
              <div class="text-sm">{{ t("common.noData") }}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <!-- 空状态 -->
    <div v-else class="flex-1 flex items-center justify-center">
      <div class="text-center text-on-surface-variant/50">
        <IconLucideFolder class="size-12 mx-auto mb-3 opacity-30" />
        <div class="text-sm mb-1">{{ t("library.noLocalData") }}</div>
        <div class="text-xs mb-4 opacity-70">{{ t("library.noLocalDataHint") }}</div>
        <SButton type="primary" variant="secondary" @click="router.push('/library')">
          <template #icon><IconLucideMusic /></template>
          {{ t("library.goLibrary") }}
        </SButton>
      </div>
    </div>
    <!-- 添加目录：从设备候选目录里选，已添加的条目不可选 -->
    <SDialog v-model:open="addOpen" :title="t('library.addFolder')" width="420px">
      <template #default>
        <div v-if="candidatesLoading" class="flex justify-center py-6">
          <SLoading class="size-5 text-primary" />
        </div>
        <div v-else-if="candidates.length > 0" class="flex flex-col gap-1">
          <button
            v-for="candidate in candidates"
            :key="candidate.id"
            type="button"
            class="flex items-center gap-2 rounded-lg px-2 py-2 text-left disabled:opacity-60"
            :class="candidate.added ? '' : 'hover:bg-on-surface/6 active:bg-on-surface/10'"
            :disabled="candidate.added || !!addingDir"
            @click="handleAddCandidate(candidate)"
          >
            <IconLucideFolder class="size-4 shrink-0 text-on-surface-variant/70" />
            <span class="min-w-0 flex-1 truncate text-sm">{{ candidate.label }}</span>
            <SLoading v-if="addingDir === candidate.uri" class="size-4 text-primary" />
            <span
              v-else-if="candidate.added"
              class="shrink-0 rounded-md bg-on-surface/6 px-1.5 py-0.5 text-xs text-on-surface-variant/60"
            >
              {{ t("library.folderAdded") }}
            </span>
          </button>
        </div>
        <p v-else class="py-6 text-center text-sm text-on-surface-variant/50">
          {{ t("library.addFolderEmpty") }}
        </p>
      </template>
      <template #footer="{ close }">
        <SButton
          variant="tertiary"
          size="small"
          :loading="pickingFolder"
          @click="handleSystemPicker"
        >
          <template #icon><IconLucideFolderPlus /></template>
          {{ t("library.addFolderPicker") }}
        </SButton>
        <SButton variant="secondary" size="small" @click="close">
          {{ t("common.cancel") }}
        </SButton>
      </template>
    </SDialog>
    <PlaylistCreateDialog
      v-model:open="createOpen"
      mode="local"
      :initial-name="selectedFolder?.name"
      @created="handleCreated"
    />
  </div>
</template>
