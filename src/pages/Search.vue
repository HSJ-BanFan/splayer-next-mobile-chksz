<script setup lang="ts">
defineOptions({ name: "SearchPage" });

import type { PlaybackContext, Track } from "@shared/types/player";
import type { PluginSearchResult } from "@shared/types/plugin";
import {
  planPluginSearch,
  resolveSelectionKey,
  type PluginSearchTarget,
  type PluginSourceEntry,
} from "@/pages/search/platform-tabs";
import type { CoverItem } from "@/types/artist";
import { searchSongs, searchAlbums, searchArtists, searchPlaylists } from "@/apis/search";
import { useStatusStore } from "@/stores/status";
import { searchablePlatforms } from "@/platform/capabilities";
import { useKeyboardInset } from "@/composables/useKeyboardInset";
import { useSearchPlatforms } from "@/composables/useSearchPlatforms";
import { navigateToAlbum, navigateToArtist, navigateToPlaylist } from "@/utils/navigate";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const status = useStatusStore();

type TabKey = "songs" | "albums" | "artists" | "playlists";

const TAB_KEYS: readonly TabKey[] = ["songs", "albums", "artists", "playlists"];

const PAGE_SIZE = 50;

/** 当前生效的 tab */
const activeTab = ref<TabKey>("songs");

/** 当前生效的关键词 */
const keyword = ref("");

const tabs = computed(() => [
  { key: "songs", label: t("search.tabs.songs") },
  { key: "albums", label: t("search.tabs.albums") },
  { key: "artists", label: t("search.tabs.artists") },
  { key: "playlists", label: t("search.tabs.playlists") },
]);

/** 路由里记录的插件音源选择，旧链接只靠 source 也能命中同一平台 */
const pluginSelection = computed(() =>
  typeof route.query.plugin === "string" && typeof route.query.source === "string"
    ? { pluginId: route.query.plugin, source: route.query.source }
    : null,
);

/** 平台切换条：内置平台在前、插件平台在后，顺序按设置里的排序偏好，被移出的平台不出现 */
const {
  onlineAvailable,
  pluginsAvailable,
  tabs: platformTabs,
} = useSearchPlatforms(() => pluginSelection.value);

/** 是否存在可用的搜索来源，两者都缺失时整页提示不可用 */
const searchAvailable = onlineAvailable || pluginsAvailable;

/** 当前选中的平台 key：插件平台用聚合 key，内置平台用 Platform 字面量 */
const selectedPlatform = computed(() =>
  resolveSelectionKey(platformTabs.value, {
    pluginId: pluginSelection.value?.pluginId,
    source: pluginSelection.value?.source,
    platform: status.searchPlatform,
  }),
);

/** 当前选中的平台 tab */
const selectedPlatformTab = computed(
  () => platformTabs.value.find((tab) => tab.key === selectedPlatform.value) ?? null,
);

/** 当前是否选中插件平台 */
const isPluginTab = computed(() => (selectedPlatformTab.value?.entries?.length ?? 0) > 0);

/** 选中的插件平台当前是否可用于搜索 */
const pluginAvailable = computed(
  () => !isPluginTab.value || selectedPlatformTab.value?.usable === true,
);

/** 选中平台不可用时的原因文案：保留可选项，同时说明为什么搜不到结果 */
const selectedPlatformHint = computed(() => {
  const tab = selectedPlatformTab.value;
  if (!tab || tab.usable || !tab.reason) return "";
  return t(`search.platformState.${tab.reason}`);
});

/** 当前选中项全名，作为别名 tab 的悬浮提示 */
const selectedPlatformTitle = computed(() => selectedPlatformTab.value?.title ?? "");

interface TabState<T> {
  items: T[];
  total: number;
  page: number;
  hasMore: boolean;
  loaded: boolean;
  loading: boolean;
  loadingMore: boolean;
}

/**
 * 创建搜索分类的分页状态
 * @returns 空的搜索状态
 */
const createState = <T,>(): TabState<T> => ({
  items: [],
  total: 0,
  page: 0,
  hasMore: false,
  loaded: false,
  loading: false,
  loadingMore: false,
});

const states = {
  songs: shallowReactive(createState<Track>()),
  albums: shallowReactive(createState<CoverItem>()),
  artists: shallowReactive(createState<CoverItem>()),
  playlists: shallowReactive(createState<CoverItem>()),
};
let searchGeneration = 0;

const error = ref("");

/** 派发到 apis 层的统一调用 */
const fetchers = {
  songs: searchSongs,
  albums: searchAlbums,
  artists: searchArtists,
  playlists: searchPlaylists,
} as const;

/** 上次命中结果的搜索目标，翻页时优先复用，避免同一列表里跳插件 */
const lastHitEntry = ref<PluginSearchTarget | null>(null);

/**
 * 在聚合平台的音源之间搜索，插件音源都不可用时退回官方同名平台
 * @param entries - 聚合 tab 内的音源条目，按插件安装顺序
 * @param page - 页码，从 1 开始
 * @param limit - 每页数量
 * @param append - 是否追加下一页，追加时优先复用上次命中的音源
 * @returns 首个有结果的搜索结果，全部为空时返回空结果
 */
const searchAcrossPlugins = async (
  entries: readonly PluginSourceEntry[],
  page: number,
  limit: number,
  append: boolean,
): Promise<PluginSearchResult> => {
  const plan = planPluginSearch(entries, { onlineAvailable, usablePlatforms: searchablePlatforms });
  if (plan.targets.length === 0) {
    if (!plan.platform) return { items: [], total: 0, hasMore: false };
    // 只实现了取址的音源没有搜索接口，退回官方同名平台，避免整页空结果
    return searchSongs(plan.platform, keyword.value, (page - 1) * limit, limit);
  }
  const hit = append ? lastHitEntry.value : null;
  const preferred = hit
    ? plan.targets.filter(
        (target) => target.pluginId === hit.pluginId && target.source === hit.source,
      )
    : [];
  // 命中来源已不在当前 tab 时退回全量扇出
  const targets = preferred.length > 0 ? preferred : plan.targets;
  let lastError: unknown = null;
  for (const target of targets) {
    try {
      const result = await window.api.plugins.search({
        pluginId: target.pluginId,
        source: target.source,
        keyword: keyword.value,
        page,
        limit,
      });
      if (result.items.length > 0) {
        lastHitEntry.value = target;
        return result;
      }
    } catch (err) {
      // 单个插件失败不阻断其他插件，最终仍无结果时抛出最后一个错误
      lastError = err;
    }
  }
  if (lastError) throw lastError;
  return { items: [], total: 0, hasMore: false };
};

/**
 * 读取指定搜索分类并忽略已过期的请求结果
 * @param tab - 搜索分类
 * @param append - 是否追加下一页
 */
const fetchTab = async (tab: TabKey, append: boolean): Promise<void> => {
  if (!keyword.value) return;
  const state = states[tab];
  if (isPluginTab.value && tab !== "songs") {
    state.loaded = true;
    error.value = "";
    return;
  }
  if (!pluginAvailable.value) {
    // 平台仍留在选择器里，用原因文案说明为什么点它也没有结果
    error.value = selectedPlatformHint.value || t("errors.NO_PLUGIN_AVAILABLE");
    return;
  }
  const generation = searchGeneration;
  if (append) {
    if (!state.loaded || state.loadingMore || !state.hasMore) return;
    state.loadingMore = true;
  } else {
    if (state.loading) return;
    state.loading = true;
  }
  error.value = "";
  try {
    const offset = append ? state.items.length : 0;
    const page = append ? state.page + 1 : 1;
    const entries = isPluginTab.value ? (selectedPlatformTab.value?.entries ?? []) : null;
    const result =
      entries !== null
        ? await searchAcrossPlugins(entries, page, PAGE_SIZE, append)
        : await (fetchers[tab] as typeof searchSongs)(
            status.searchPlatform,
            keyword.value,
            offset,
            PAGE_SIZE,
          );
    if (generation !== searchGeneration) return;
    const items = result.items.map((item) => markRaw(item));
    state.items = append ? ([...state.items, ...items] as Track[]) : (items as Track[]);
    state.page = page;
    state.total = result.total;
    state.hasMore = result.hasMore;
    state.loaded = true;
  } catch (err) {
    if (generation !== searchGeneration) return;
    if (activeTab.value === tab) {
      error.value = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (generation === searchGeneration) {
      state.loading = false;
      state.loadingMore = false;
    }
  }
};

/**
 * 清空各分类结果并使旧搜索请求失效
 */
const resetStates = (): void => {
  searchGeneration++;
  (Object.keys(states) as TabKey[]).forEach((tab) => {
    states[tab].items = [];
    states[tab].total = 0;
    states[tab].page = 0;
    states[tab].hasMore = false;
    states[tab].loaded = false;
    states[tab].loading = false;
    states[tab].loadingMore = false;
  });
  lastHitEntry.value = null;
  error.value = "";
};

let lastLoadedKeyword = "";
let lastLoadedSource = "";
let lastAvailable = true;

/** 仅在当前处于搜索路由时同步路由参数，避免离开到其他页面时因 query 为空而误清空状态 */
const syncFromRoute = (): void => {
  if (route.name !== "search") return;
  const q = typeof route.query.q === "string" ? route.query.q.trim() : "";
  const tab =
    typeof route.query.tab === "string" && (TAB_KEYS as readonly string[]).includes(route.query.tab)
      ? (route.query.tab as TabKey)
      : "songs";

  if (activeTab.value !== tab) error.value = "";
  activeTab.value = tab;
  keyword.value = q;

  const keywordChanged = q !== lastLoadedKeyword;
  const sourceChanged =
    selectedPlatform.value !== lastLoadedSource || pluginAvailable.value !== lastAvailable;

  if (keywordChanged || sourceChanged) {
    lastLoadedKeyword = q;
    lastLoadedSource = selectedPlatform.value;
    lastAvailable = pluginAvailable.value;
    resetStates();
    if (q) fetchTab(tab, false);
  } else if (q && !states[tab].loaded) {
    fetchTab(tab, false);
  }
};

watch(
  () => [route.name, route.query.q, route.query.tab, selectedPlatform.value, pluginAvailable.value],
  syncFromRoute,
  {
    immediate: true,
  },
);

const onTabSwitch = (key: string): void => {
  router.replace({ query: { ...route.query, tab: key } });
};

/**
 * 切换内置平台或插件平台，并同步到路由
 * @param key - 平台字面量或 platform:/plugin: 前缀的聚合标识
 */
const onPlatformSwitch = (key: string): void => {
  const tab = platformTabs.value.find((item) => item.key === key);
  if (!tab) return;
  if (tab.platform) status.searchPlatform = tab.platform;
  // 聚合平台写入一个可搜索的音源，旧链接仍可凭 source 定位同一个 tab
  const primary =
    tab.entries?.find((entry) => entry.state === "ready" && entry.searchable) ?? tab.entries?.[0];
  router.replace({
    query: {
      ...route.query,
      platform: undefined,
      plugin: primary?.pluginId,
      source: primary?.source,
    },
  });
};

/** 失败后重试加载当前 tab */
const onRetry = (): void => {
  error.value = "";
  fetchTab(activeTab.value, false);
};

/** 滚动触底加载下一页 */
const onReachBottom = (tab: TabKey): void => {
  fetchTab(tab, true);
};

/** 当前 tab 首屏加载中 */
const isInitialLoading = computed(() => {
  const state = states[activeTab.value];
  return state.loading && !state.loaded;
});

/** 当前 tab 已加载且为空 */
const isEmptyResult = computed(() => {
  const state = states[activeTab.value];
  return state.loaded && state.items.length === 0;
});

/** 搜索页播放来源上下文 */
const playbackContext = computed<PlaybackContext>(() => ({
  provider: isPluginTab.value ? "plugin" : status.searchPlatform,
  originId: `search:${selectedPlatform.value}:${keyword.value}`,
  originType: "page",
  originName: keyword.value ? `${t("search.title")}: ${keyword.value}` : t("search.title"),
}));

/** 软键盘遮挡高度：结果区底部留白，避免最后一行被键盘盖住 */
const { inset: keyboardInset } = useKeyboardInset();
</script>

<template>
  <div
    class="s-safe-page flex flex-col h-full"
    :style="{ paddingBottom: keyboardInset ? `${keyboardInset}px` : undefined }"
  >
    <!-- 顶栏 -->
    <div class="shrink-0 px-5 pb-2 lt-compact:px-4">
      <div
        class="mt-2 mb-4 flex items-end justify-between gap-4 lt-compact:mt-1 lt-compact:mb-2 lt-compact:flex-col lt-compact:items-stretch lt-compact:gap-2"
      >
        <h1 class="min-w-0 flex items-baseline pr-3">
          <span class="min-w-0 truncate text-3xl font-bold text-on-surface lt-compact:text-2xl">
            {{ keyword || t("search.title") }}
          </span>
          <span
            v-if="keyword"
            class="ml-2 shrink-0 whitespace-nowrap font-medium text-lg text-on-surface-variant/60 lt-compact:hidden"
          >
            {{ t("search.titleSuffix") }}
          </span>
        </h1>
        <!-- 平台切换：内置平台与插件音源平铺，别名显示、完整名称悬浮可查 -->
        <div
          v-if="searchAvailable && platformTabs.length > 1"
          class="platform-tabs flex min-w-0 shrink-0 items-center lt-compact:w-full"
          :title="selectedPlatformTitle || undefined"
        >
          <div
            class="min-w-0 max-w-[24rem] overflow-x-auto lt-compact:w-full lt-compact:max-w-none"
          >
            <STabs
              :model-value="selectedPlatform"
              :tabs="platformTabs"
              type="segment"
              round
              @update:model-value="onPlatformSwitch"
            />
          </div>
        </div>
      </div>
      <!-- 选中音源暂时不可用时说明原因，平台选项本身仍然保留 -->
      <p v-if="selectedPlatformHint" class="mb-2 text-xs text-on-surface-variant/70">
        {{ selectedPlatformHint }}
      </p>
      <div
        class="lt-compact:-mx-4 lt-compact:overflow-x-auto lt-compact:overflow-y-hidden lt-compact:px-4"
      >
        <STabs
          v-if="searchAvailable"
          :model-value="activeTab"
          :tabs="tabs"
          @update:model-value="onTabSwitch"
        />
      </div>
    </div>
    <!-- 结果分类不可用：保留页面并提示 -->
    <CapabilityUnavailable v-if="!searchAvailable" :hint="t('capability.onlineHint')" />
    <!-- 空关键词 -->
    <div v-else-if="!keyword" class="flex-1 flex items-center justify-center">
      <div class="text-center text-on-surface-variant/60">
        <IconLucideSearch class="size-14 mx-auto mb-4 opacity-30" />
        <div class="text-sm">{{ t("search.emptyKeyword") }}</div>
      </div>
    </div>
    <!-- 错误态 -->
    <div v-else-if="error" class="flex-1 flex items-center justify-center px-6">
      <div class="text-center flex flex-col items-center">
        <div class="text-red-500/85 mb-4">
          <IconLucideTriangleAlert class="size-14 mx-auto mb-3 opacity-50" />
          <div class="text-sm font-medium mb-1">{{ t("search.errorTitle") }}</div>
          <div class="text-xs opacity-80 break-all max-w-xs">{{ error }}</div>
        </div>
        <SButton
          variant="secondary"
          size="small"
          :loading="states[activeTab].loading"
          @click="onRetry"
        >
          <template #icon>
            <IconLucideRotateCw class="size-3.5" />
          </template>
          {{ t("common.retry") }}
        </SButton>
      </div>
    </div>
    <!-- 首次加载 -->
    <div v-else-if="isInitialLoading" class="flex-1 flex items-center justify-center">
      <div class="text-center text-on-surface-variant/60">
        <SLoading class="text-4xl text-primary/70 mb-4 mx-auto block" />
        <div class="text-sm">{{ t("common.loading") }}</div>
      </div>
    </div>
    <!-- 无结果 -->
    <div v-else-if="isEmptyResult" class="flex-1 flex items-center justify-center">
      <div class="text-center text-on-surface-variant/60">
        <IconLucideSearchX class="size-14 mx-auto mb-4 opacity-30" />
        <div class="text-sm mb-1">{{ t("search.noResults") }}</div>
        <div class="text-xs opacity-70">{{ t("search.noResultsHint") }}</div>
      </div>
    </div>
    <!-- 各 tab 内容 -->
    <div v-else class="flex-1 min-h-0">
      <SongList
        v-if="activeTab === 'songs'"
        :items="states.songs.items"
        :source="isPluginTab ? 'plugin' : status.searchPlatform"
        :playback-context="playbackContext"
        :show-size="false"
        :has-more="states.songs.hasMore"
        :loading-more="states.songs.loadingMore"
        @reach-bottom="onReachBottom('songs')"
      />
      <CoverList
        v-else-if="activeTab === 'albums'"
        :items="states.albums.items"
        :padding-x="20"
        :padding-top="8"
        :padding-bottom="20"
        :has-more="states.albums.hasMore"
        :loading-more="states.albums.loadingMore"
        @click="
          (item) => navigateToAlbum(item.title, { source: status.searchPlatform, albumId: item.id })
        "
        @reach-bottom="onReachBottom('albums')"
      />
      <CoverList
        v-else-if="activeTab === 'artists'"
        :items="states.artists.items"
        type="artist"
        :min-size="120"
        :padding-x="20"
        :padding-top="8"
        :padding-bottom="20"
        :has-more="states.artists.hasMore"
        :loading-more="states.artists.loadingMore"
        @click="
          (item) =>
            navigateToArtist(item.title, { source: status.searchPlatform, artistId: item.id })
        "
        @reach-bottom="onReachBottom('artists')"
      />
      <CoverList
        v-else
        :items="states.playlists.items"
        :padding-x="20"
        :padding-top="8"
        :padding-bottom="20"
        :has-more="states.playlists.hasMore"
        :loading-more="states.playlists.loadingMore"
        @click="
          (item) => navigateToPlaylist(item.id, { source: status.searchPlatform, name: item.title })
        "
        @reach-bottom="onReachBottom('playlists')"
      />
    </div>
  </div>
</template>

<style scoped>
/* 别名只有 2–3 个字母：给每个 tab 保底宽度，音源多时由外层横向滚动，不隐藏任何音源 */
.platform-tabs :deep([role="tab"]) {
  flex: 1 0 auto;
  min-width: 3rem;
}
</style>
