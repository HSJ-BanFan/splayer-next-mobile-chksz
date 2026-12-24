<script setup lang="ts">
import { settingsSchema } from "@/settings/schema";
import { getVisibleSettingsCategories } from "@/settings/visibility";
import PageTitleBar from "@/components/layout/PageTitleBar.vue";
import { isSettingsEnteredDirectly, resolveSettingsBack } from "./back-target";
import { useSettingsDialog } from "@/settings/useSettingsDialog";
import { useSettingsStore } from "@/stores/settings";
import { useResponsiveLayout } from "@/composables/useResponsiveLayout";
import { openExternal } from "@/utils/url";
import { detectPlatform } from "@/platform/detect";
import { compactButtonKey } from "@/components/ui/buttonDensity";
import { REPO_URL, REPO_NAME, APP_VERSION, IS_APPX } from "@/utils/config";

const props = defineProps<{
  /** 分类列表页的返回动作，由承载页面传入，缺省时回退历史 */
  backHandler?: () => void;
}>();

// 只收拢 Android 设置组件树内的按钮，播放器和其它页面的弹窗保持原触控尺寸
provide(compactButtonKey, detectPlatform() === "android");

const { initialCategory, initialHighlight, initialParentKeys, rememberCategory } =
  useSettingsDialog();

// 同步后端配置
useSettingsStore().syncSystem();
const { t } = useI18n();
const route = useRoute();
const router = useRouter();

/** 窄屏下改为页面式布局：先选分类，再进入分类内容 */
const { isCompact } = useResponsiveLayout();

const activeId = ref(initialCategory.value);
const highlightKey = ref(initialHighlight.value);
/** Android 以独立页面承载设置时，分类项按链接渲染 */
const settingsLinkBase = detectPlatform() === "android" ? "#/settings?category=" : undefined;
const scrollRef = ref<HTMLElement>();
const isSearchActive = ref(false);
/** 窄屏下是否已进入分类详情，默认先展示分类列表，带分类参数进入时直接展开 */
const mobileDetailOpen = ref(
  Boolean(initialHighlight.value) || typeof route.query.category === "string",
);
/** 本次进入设置是否为外部直达某个分类，只由入口决定，页内切换分类不会重置 */
const enteredDirectly = isSettingsEnteredDirectly(route.query);

// 同一页面内切换分类链接时只变查询参数，需要同步到当前选中的分类
watch(
  () => route.query.category,
  (next) => {
    if (typeof next === "string") {
      activeId.value = next;
      mobileDetailOpen.value = true;
      return;
    }
    // 回到不带分类的地址表示要看分类列表
    mobileDetailOpen.value = false;
  },
);

/** 仅展示自定义页面或非空可见分区，避免进入没有可操作内容的分类 */
const categories = computed(() => getVisibleSettingsCategories(settingsSchema));

const activeCategory = computed(() => categories.value.find((c) => c.id === activeId.value));

/** 计算每个 section 的全局起始索引 */
const sectionStartIndices = computed(() => {
  const indices: number[] = [];
  let idx = 0;
  for (const sec of activeCategory.value?.sections ?? []) {
    indices.push(idx);
    idx += 1 + sec.items.length;
  }
  return indices;
});

/**
 * 切换设置分类
 * @param id - 目标分类 id
 */
const onCategorySelect = (id: string) => {
  activeId.value = id;
  highlightKey.value = undefined;
  mobileDetailOpen.value = true;
  rememberCategory(id);
  // 独立页面下同步地址，保证返回箭头与页面状态一致
  if (settingsLinkBase && route.query.category !== id) {
    void router.replace({ query: { ...route.query, category: id } });
  }
  nextTick(() => scrollRef.value?.scrollTo({ top: 0 }));
};

/** 窄屏从分类内容返回分类列表 */
const backToCategories = (): void => {
  mobileDetailOpen.value = false;
  highlightKey.value = undefined;
  if (settingsLinkBase && typeof route.query.category === "string") {
    const query = { ...route.query };
    delete query.category;
    void router.replace({ query });
  }
};

/**
 * 窄屏返回按钮：详情页按入口方式收起或离开设置，分类列表页直接离开设置
 * @returns 无返回值，导航在内部完成
 */
const onBack = (): void => {
  const target = resolveSettingsBack({
    detailOpen: mobileDetailOpen.value,
    enteredDirectly,
    hasHistory: Boolean(window.history.state?.back),
  });
  if (target === "categories") {
    backToCategories();
    return;
  }
  if (!mobileDetailOpen.value && props.backHandler) {
    props.backHandler();
    return;
  }
  if (target === "history") router.back();
  else void router.push("/");
};

/**
 * 定位设置项，子项收起时定位最近的父项
 * @param categoryId - 设置分类
 * @param itemKey - 设置项键名
 * @param parentKeys - 从外到内的父项键名
 */
const onSearchSelect = (categoryId: string, itemKey: string, parentKeys: string[] = []) => {
  highlightKey.value = itemKey;
  if (activeId.value !== categoryId) {
    activeId.value = categoryId;
  }
  mobileDetailOpen.value = true;
  nextTick(() => {
    setTimeout(() => {
      const el = [itemKey, ...parentKeys.toReversed()]
        .map((key) => document.getElementById(`setting-${key}`))
        .find((element) => element !== null);
      if (el) highlightKey.value = el.id.slice("setting-".length);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      setTimeout(() => {
        highlightKey.value = undefined;
      }, 2500);
    }, 100);
  });
};

onMounted(() => {
  if (initialHighlight.value) {
    onSearchSelect(initialCategory.value, initialHighlight.value, initialParentKeys.value);
  }
});
</script>

<template>
  <div class="flex h-full overflow-hidden">
    <!-- 宽屏左栏 -->
    <div v-if="!isCompact" class="w-70 shrink-0 flex flex-col bg-surface-panel p-5">
      <h2 class="text-2xl font-bold mb-1 px-1">{{ t("settings.title") }}</h2>
      <p class="text-sm text-on-surface-variant/80 mb-5 px-1">{{ t("settings.subtitle") }}</p>

      <!-- 搜索 -->
      <SettingsSearch
        class="mb-4"
        @select="onSearchSelect"
        @active-change="isSearchActive = $event"
      />

      <!-- 菜单 -->
      <Transition name="fade">
        <div
          v-show="!isSearchActive"
          class="flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable] -mr-5 pr-5"
        >
          <SettingsMenu
            :categories="categories"
            :active-id="activeId"
            :link-base="settingsLinkBase"
            @select="onCategorySelect"
          />
        </div>
      </Transition>

      <!-- 底部 -->
      <div class="shrink-0 mt-auto pt-4 px-1 flex items-center gap-1">
        <SButton variant="text" size="tiny" @click="openExternal(REPO_URL)">
          <template #icon><IconLucideGithub /></template>
          {{ REPO_NAME }}
        </SButton>
        <STag size="tiny">v{{ APP_VERSION }}</STag>
        <STag v-if="IS_APPX" size="tiny">{{ t("settings.storeVersion") }}</STag>
      </div>
    </div>

    <!-- 宽屏右栏 -->
    <div
      v-if="!isCompact"
      ref="scrollRef"
      class="flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-surface py-6 px-8"
    >
      <div v-if="activeCategory" :key="activeCategory.id" class="animate-fade-in">
        <component
          :is="activeCategory.component"
          v-if="activeCategory.component"
          :highlight-key="highlightKey"
        />
        <template v-else>
          <SettingsSection
            v-for="(sec, si) in activeCategory.sections"
            :key="sec.id"
            :section="sec"
            :highlight-key="highlightKey"
            :start-index="sectionStartIndices[si] ?? 0"
          />
        </template>
      </div>
    </div>

    <!-- 窄屏页面式布局 -->
    <div v-if="isCompact" class="flex-1 min-w-0 flex flex-col min-h-0 bg-surface">
      <!-- 吸顶头部：返回与搜索，不铺底色也不加模糊，直接露出页面背景 -->
      <div class="shrink-0 px-4 pt-2 pb-3">
        <PageTitleBar
          :title="
            mobileDetailOpen && activeId ? t(`settings.group.${activeId}`) : t('settings.title')
          "
          :prefer-history="false"
          :back-handler="onBack"
        />
        <SettingsSearch
          class="mt-2"
          @select="onSearchSelect"
          @active-change="isSearchActive = $event"
        />
        <!-- 搜索栏与分类列表之间的分割线，两端留白避免与页面边缘粘连 -->
        <div class="mt-3 h-px bg-on-surface/10" />
      </div>

      <!-- 分类列表：分类与详情共用同一个历史条目，按链接渲染会多压一条记录，返回按钮就回不到分类列表 -->
      <div v-if="!mobileDetailOpen" class="flex-1 min-h-0 overflow-y-auto px-3 py-3">
        <SettingsMenu
          :categories="categories"
          :active-id="mobileDetailOpen ? '' : activeId"
          @select="onCategorySelect"
        />
        <div class="mt-4 px-2 flex items-center gap-1">
          <SButton variant="text" size="small" @click="openExternal(REPO_URL)">
            <template #icon><IconLucideGithub /></template>
            {{ REPO_NAME }}
          </SButton>
          <STag size="tiny">v{{ APP_VERSION }}</STag>
          <STag v-if="IS_APPX" size="tiny">{{ t("settings.storeVersion") }}</STag>
        </div>
      </div>

      <!-- 分类内容 -->
      <div v-else ref="scrollRef" class="flex-1 min-h-0 overflow-y-auto px-4 py-4">
        <div v-if="activeCategory" :key="activeCategory.id" class="animate-fade-in">
          <component
            :is="activeCategory.component"
            v-if="activeCategory.component"
            :highlight-key="highlightKey"
          />
          <template v-else>
            <SettingsSection
              v-for="(sec, si) in activeCategory.sections"
              :key="sec.id"
              :section="sec"
              :highlight-key="highlightKey"
              :start-index="sectionStartIndices[si] ?? 0"
            />
          </template>
        </div>
      </div>
    </div>
  </div>
</template>
