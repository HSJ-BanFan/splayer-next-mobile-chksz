<script setup lang="ts">
defineOptions({ name: "Liked" });

import type { Component } from "vue";
import type { PlaybackContext, Track } from "@shared/types/player";
import type { ContentScope } from "@/types/collection";
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import { can } from "@/platform/capabilities";
import { useLibraryStore } from "@/stores/library";
import { useUserStore } from "@/stores/user";
import { useStatusStore } from "@/stores/status";
import { useHeartMode } from "@/composables/useHeartMode";
import SongList from "@/components/list/SongList.vue";
import { useBatchToggle } from "@/composables/useBatchToggle";
import * as player from "@/core/player";
import IconLucideCloud from "~icons/lucide/cloud";
import IconLucideHardDrive from "~icons/lucide/hard-drive";
import IconLucideListChecks from "~icons/lucide/list-checks";
import IconLucideRefreshCw from "~icons/lucide/refresh-cw";

/** 来源切换项：文案只给读屏与悬浮提示，可见部分用图标，窄屏下不再挤压标题行 */
interface ScopeTab {
  /** 来源标识 */
  key: ContentScope;
  /** 读屏与提示文案 */
  label: string;
  /** 图标组件 */
  icon: Component;
}

const { t } = useI18n();
const library = useLibraryStore();
const user = useUserStore();
const status = useStatusStore();
const { enterHeartMode } = useHeartMode();

/** 在线能力是否可用，移动端为 false */
const onlineAvailable = can("onlinePlatform");

/** 在线 tab 需要登录态：未登录时只保留纯本地的「本地喜欢」 */
const onlineTabAvailable = computed(() => onlineAvailable && user.isLoggedIn);

/** 当前 tab */
const tab = computed({
  get: () => status.likedPageTab,
  set: (v: ContentScope) => (status.likedPageTab = v),
});

const tabs = computed<ScopeTab[]>(() => {
  const list: ScopeTab[] = [
    { key: "local", label: t("liked.tabs.local"), icon: markRaw(IconLucideHardDrive) },
    { key: "online", label: t("liked.tabs.online"), icon: markRaw(IconLucideCloud) },
  ];
  return onlineTabAvailable.value ? list : list.filter((item) => item.key !== "online");
});

/**
 * 切换来源
 * @param key - 目标来源
 */
const selectTab = (key: ContentScope): void => {
  tab.value = key;
};

/** 在线 tab 不可用时把持久化的在线 tab 回落到本地，覆盖登出与冷启动 */
watch(
  onlineTabAvailable,
  (available) => {
    if (!available && tab.value === "online") tab.value = "local";
  },
  { immediate: true },
);

const searchQuery = ref("");

/** 本地喜欢列表 */
const localTracks = computed<Track[]>(() => {
  const byId = new Map<string, Track>(library.tracks.map((track) => [track.id, track]));
  const list: Track[] = [];
  for (const id of library.likedOrderedIds) {
    const track = byId.get(id);
    if (track) list.push(track);
  }
  return list;
});

watch(
  () => [tab.value, user.isLoggedIn, user.likedPlaylistId] as const,
  ([nextTab, loggedIn, plId]) => {
    if (nextTab !== "online" || !loggedIn || !plId) return;
    user.ensureLikedPlaylist();
  },
  { immediate: true },
);

/** 当前 tab 的曲目 */
const currentTracks = computed<Track[]>(() =>
  tab.value === "local" ? localTracks.value : user.likedPlaylistTracks,
);

const playbackContext = computed<PlaybackContext | undefined>(() => {
  if (tab.value === "local") {
    return {
      originId: "liked",
      originType: "page",
      originName: t("liked.title"),
    };
  }
  if (!user.likedPlaylistId) return undefined;
  return {
    provider: "netease",
    originId: user.likedPlaylistId,
    originType: "playlist",
    originName: t("liked.title"),
  };
});

/** 心动模式下点击喜欢页曲目：以该曲为新种子重拉心动列表，保持心动模式 */
const playLikedTrack = (track: Track): Promise<void> => enterHeartMode(track);

/** 喜欢页播放全部：在线心动模式下保持心动重开整轮，其余入口沿用普通列表播放 */
const handlePlayAll = (): void => {
  if (currentTracks.value.length === 0) return;
  if (tab.value === "online" && status.heartMode) {
    void enterHeartMode(undefined, { fromPlayAll: true });
    return;
  }
  player.playFrom(currentTracks.value, { context: playbackContext.value });
};

onMounted(() => {
  if (!library.initialized) library.load();
});

const songListRef = shallowRef<InstanceType<typeof SongList> | null>(null);

/** 更多菜单 */
const moreMenuItems = computed<DropdownMenuItem[]>(() => {
  const items: DropdownMenuItem[] = [];
  if (tab.value === "online") {
    items.push({
      key: "refresh",
      label: t("common.refreshCache"),
      icon: markRaw(IconLucideRefreshCw),
    });
  }
  return items;
});

/** 顶栏批量管理按钮：进入 / 退出多选 */
const { batchActive, toggleBatch } = useBatchToggle(songListRef);

const handleMoreMenu = (key: string): void => {
  if (key === "refresh") user.ensureLikedPlaylist(true);
};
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
            {{ t("liked.title") }}
          </h1>
          <span
            v-if="currentTracks.length > 0"
            class="text-sm text-on-surface-variant/50 flex items-center gap-1"
          >
            <IconLucideMusic class="size-3.5" />
            {{ t("common.totalSongs", { count: currentTracks.length }) }}
          </span>
        </div>
      </div>
      <div class="flex items-center justify-between gap-4">
        <div class="flex shrink-0 items-center gap-3">
          <SButton
            type="primary"
            variant="secondary"
            round
            :disabled="currentTracks.length === 0"
            @click="handlePlayAll"
          >
            <template #icon>
              <IconLucidePlay />
            </template>
            <span class="lt-compact:sr-only">{{ t("common.playAll") }}</span>
          </SButton>
          <SButton
            data-batch-toggle
            variant="secondary"
            circle
            :type="batchActive ? 'primary' : 'default'"
            :aria-pressed="batchActive"
            :disabled="
              tab === 'local'
                ? localTracks.length === 0
                : !user.isLoggedIn || user.likedPlaylistTracks.length === 0
            "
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
          <SDropdownMenu
            v-if="moreMenuItems.length > 0"
            :items="moreMenuItems"
            align="start"
            @select="handleMoreMenu"
          >
            <template #trigger>
              <SButton variant="secondary" circle>
                <template #icon>
                  <IconLucideEllipsis />
                </template>
              </SButton>
            </template>
          </SDropdownMenu>
        </div>
        <div class="flex min-w-0 flex-1 items-center justify-end gap-2">
          <SInput
            v-model="searchQuery"
            :placeholder="t('common.search')"
            clearable
            round
            class="w-0 min-w-0 flex-1 max-w-56"
            data-search-input
          >
            <template #prefix>
              <IconLucideSearch class="size-4 text-on-surface-variant/40 shrink-0" />
            </template>
          </SInput>
          <div
            v-if="onlineAvailable"
            role="group"
            :aria-label="`${t('liked.tabs.local')} / ${t('liked.tabs.online')}`"
            class="flex shrink-0 items-center rounded-full bg-on-surface/3 p-0.5"
          >
            <SButton
              v-for="item in tabs"
              :key="item.key"
              :data-liked-scope="item.key"
              :type="tab === item.key ? 'primary' : 'default'"
              :variant="tab === item.key ? 'tertiary' : 'ghost'"
              circle
              :size="36"
              :title="item.label"
              :aria-label="item.label"
              :aria-pressed="tab === item.key"
              :class="tab === item.key ? undefined : 'text-on-surface-variant/70'"
              @click="selectTab(item.key)"
            >
              <template #icon>
                <component :is="item.icon" />
              </template>
            </SButton>
          </div>
        </div>
      </div>
    </div>
    <!-- 列表 -->
    <Transition name="fade" mode="out-in" :duration="150">
      <!-- 本地 tab -->
      <div v-if="tab === 'local' && localTracks.length > 0" key="local-list" class="flex-1 min-h-0">
        <SongList
          ref="songListRef"
          :items="localTracks"
          :search-query="searchQuery"
          :show-size="false"
          source="local"
          sort-key="liked.local"
          enable-sort
        />
      </div>
      <div
        v-else-if="tab === 'local'"
        key="local-empty"
        class="flex-1 flex items-center justify-center"
      >
        <div class="text-center text-on-surface-variant/50">
          <IconMaterialSymbolsFavoriteOutlineRounded class="size-12 mx-auto mb-3 opacity-30" />
          <div class="text-sm">{{ t("liked.empty.local") }}</div>
        </div>
      </div>
      <!-- 在线 tab -->
      <div
        v-else-if="tab === 'online' && !user.isLoggedIn"
        key="online-login"
        class="flex-1 flex items-center justify-center"
      >
        <div class="text-center text-on-surface-variant/50">
          <IconMaterialSymbolsFavoriteOutlineRounded class="size-12 mx-auto mb-3 opacity-30" />
          <div class="text-sm">{{ t("liked.needLogin") }}</div>
        </div>
      </div>
      <div
        v-else-if="tab === 'online' && user.likedPlaylistTracks.length > 0"
        key="online-list"
        class="flex-1 min-h-0"
      >
        <SongList
          ref="songListRef"
          :items="user.likedPlaylistTracks"
          :search-query="searchQuery"
          source="netease"
          :collection-id="user.likedPlaylistId ?? undefined"
          :playback-context="playbackContext"
          :play-track="status.heartMode ? playLikedTrack : undefined"
          collection-type="playlist"
          sort-key="liked.online"
          enable-sort
        />
      </div>
      <div
        v-else-if="tab === 'online' && user.likedPlaylistLoading"
        key="online-loading"
        class="flex-1 flex items-center justify-center"
      >
        <div class="text-center text-on-surface-variant/60">
          <SLoading class="text-4xl text-primary/70 mb-4 mx-auto block" />
          <div class="text-sm">{{ t("common.loading") }}</div>
        </div>
      </div>
      <div v-else key="online-empty" class="flex-1 flex items-center justify-center">
        <div class="text-center text-on-surface-variant/50">
          <IconMaterialSymbolsFavoriteOutlineRounded class="size-12 mx-auto mb-3 opacity-30" />
          <div class="text-sm">{{ t("liked.empty.online") }}</div>
        </div>
      </div>
    </Transition>
  </div>
</template>
