<script setup lang="ts">
import PluginMarket from "@/components/settings/custom/PluginMarket.vue";
import PluginMarketSources from "@/components/settings/custom/PluginMarketSources.vue";
import PageTitleBar from "@/components/layout/PageTitleBar.vue";
import { usePluginsStore } from "@/stores/plugins";
import { openExternal } from "@/utils/url";

defineOptions({ name: "PluginMarketPage" });

const router = useRouter();
const { t } = useI18n();
const pluginsStore = usePluginsStore();
const { loaded } = storeToRefs(pluginsStore);

/** 市场列表加载态：加载中隐藏发布入口，初始先隐藏避免首帧闪现 */
const marketLoading = ref(true);

/** 插件开发文档 */
const DOCS_URL = "https://splayer-next.imsyy.top/plugins/";
/** 提交入口 */
const SUBMIT_URL = "https://github.com/LiuyeStudio/SPlayer-Plugins/issues/new/choose";

// 市场卡片的「已安装 / 可更新」状态依赖已安装列表，直接进入本页时补一次加载
onMounted(() => {
  if (!loaded.value) void pluginsStore.load();
});

/** 返回插件管理：有历史就回退，直接进入市场页时落回插件分类 */
const goBack = (): void => {
  if (window.history.state?.back) router.back();
  else void router.push({ name: "settings", query: { category: "plugins" } });
};

/**
 * 同步市场列表的加载态
 * @param value - 是否正在加载
 */
const handleMarketLoading = (value: boolean): void => {
  marketLoading.value = value;
};
</script>

<template>
  <div class="s-safe-page flex h-full flex-col">
    <div class="shrink-0 px-5 pb-2 lt-compact:px-4">
      <PageTitleBar class="mt-2" :title="t('settings.plugins.market')" :back-handler="goBack" />
    </div>

    <div
      class="min-h-0 flex-1 overflow-y-auto px-5 pb-10 [scrollbar-gutter:stable] lt-compact:px-4 lt-compact:pb-8"
    >
      <div class="flex flex-col gap-4">
        <!-- 索引配置：市场页内完成添加 / 启停 / 删除 -->
        <PluginMarketSources />

        <PluginMarket @loading="handleMarketLoading" />

        <!-- 发布入口 -->
        <div
          v-if="!marketLoading"
          class="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 pt-2 text-xs text-on-surface-variant/60"
        >
          <span>{{ t("settings.plugins.publishHint") }}</span>
          <SButton variant="text" type="primary" size="tiny" @click="openExternal(SUBMIT_URL)">
            <template #icon><IconLucideUpload /></template>
            {{ t("settings.plugins.publishAction") }}
          </SButton>
          <span class="opacity-40">·</span>
          <SButton variant="text" type="primary" size="tiny" @click="openExternal(DOCS_URL)">
            <template #icon><IconLucideBookOpen /></template>
            {{ t("settings.plugins.docs") }}
          </SButton>
        </div>
      </div>
    </div>
  </div>
</template>
