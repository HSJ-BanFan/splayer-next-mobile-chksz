<script setup lang="ts">
import type { MarketPlugin, PluginKind } from "@shared/types/plugin";
import { usePluginsStore } from "@/stores/plugins";
import { toast } from "@/composables/useToast";

const { t } = useI18n();
const pluginsStore = usePluginsStore();
const { marketPlugins, marketErrors, list } = storeToRefs(pluginsStore);

const loading = ref(false);
const errored = ref(false);
const installingId = ref<string | null>(null);
const emit = defineEmits<{ loading: [value: boolean] }>();

/** 拉取失败的索引，只提示域名，长地址放不下 */
const failedSources = computed(() =>
  marketErrors.value
    .map((item) => {
      try {
        return new URL(item.url).hostname;
      } catch {
        return item.url;
      }
    })
    .join("、"),
);

/** 逐段数字比较 remote 是否比 local 新 */
const isNewer = (remote: string, local: string): boolean => {
  const remoteParts = remote.split(".").map((part) => Number(part) || 0);
  const localParts = local.split(".").map((part) => Number(part) || 0);
  for (let i = 0; i < Math.max(remoteParts.length, localParts.length); i++) {
    const a = remoteParts[i] ?? 0;
    const b = localParts[i] ?? 0;
    if (a !== b) return a > b;
  }
  return false;
};

/** 各市场插件按钮状态：未装 install / 有新版 update / 已最新 installed（一次算好，模板里 O(1) 查） */
const cardStates = computed(() => {
  const installed = new Map(
    list.value.map((info) => [info.manifest.id.toLowerCase(), info.manifest.version]),
  );
  const states = new Map<string, "install" | "update" | "installed">();
  for (const plugin of marketPlugins.value) {
    const local = installed.get(plugin.id.toLowerCase());
    states.set(
      plugin.id,
      local === undefined ? "install" : isNewer(plugin.version, local) ? "update" : "installed",
    );
  }
  return states;
});

/** 拉取市场列表 */
const refresh = async (force = false): Promise<void> => {
  loading.value = true;
  errored.value = false;
  const res = await pluginsStore.fetchMarket(force);
  errored.value = !res.ok;
  loading.value = false;
};

/** 市场条目只有名称与描述可用，靠关键词判断是否音源类 */
const MARKET_SOURCE_MARKERS = /音源|音乐源|乐源|聚合|music-?source|\bsource\b/i;
/** 控制类的关键词，与音源关键词重叠时以音源优先 */
const MARKET_CONTROL_MARKERS = /控制|歌词|菜单|增强|均衡|control|lyric|menu|equalizer/i;

/**
 * 推断市场条目的类别
 *
 * 市场数据没有能力声明，先信服务端给的 kind，再按名称与描述判断，都判不出返回 null
 * @param plugin - 市场条目
 * @returns 类别，判不出时为 null
 */
const marketKind = (plugin: MarketPlugin): PluginKind | null => {
  if (plugin.kind) return plugin.kind;
  const text = `${plugin.name} ${plugin.description}`;
  if (MARKET_SOURCE_MARKERS.test(text)) return "source";
  if (MARKET_CONTROL_MARKERS.test(text)) return "control";
  return null;
};

/**
 * 类别标签文案
 * @param plugin - 市场条目
 * @returns 标签文案，判不出类别时为空串
 */
const kindLabel = (plugin: MarketPlugin): string => {
  const kind = marketKind(plugin);
  return kind ? t(`settings.plugins.kind.${kind}`) : "";
};

onMounted(() => void refresh());
defineExpose({ refresh });

/** 加载状态向上同步，供页面在拉取期间隐藏底部入口 */
watch(loading, (value) => emit("loading", value), { immediate: true });

/** 从市场安装 / 更新 */
const handleInstall = async (plugin: MarketPlugin): Promise<void> => {
  installingId.value = plugin.id;
  try {
    const res = await pluginsStore.installFromMarket(plugin);
    if (res.cancelled) return;
    if (res.ok) {
      // 装好但脚本没跑起来时给出具体原因，避免「装了却不能用」的错觉
      if (res.warning) toast.warning(t("settings.plugins.installWarning", { reason: res.warning }));
      else toast.success(t("settings.plugins.importSuccess"));
    } else toast.error(res.error ?? t("settings.plugins.importFailed"));
  } finally {
    installingId.value = null;
  }
};
</script>

<template>
  <div class="flex flex-col gap-3">
    <!-- 加载 -->
    <div
      v-if="loading && marketPlugins.length === 0"
      class="flex flex-col items-center gap-3 py-12"
    >
      <SLoading class="text-4xl text-primary/70" />
      <span class="text-sm text-on-surface-variant">{{ t("common.loading") }}</span>
    </div>
    <template v-else>
      <!-- 部分索引失败：其余索引的条目照常展示 -->
      <div
        v-if="marketErrors.length > 0 && marketPlugins.length > 0"
        class="flex items-start gap-2 rounded-xl bg-warning/10 px-3 py-2"
      >
        <IconLucideTriangleAlert class="mt-0.5 size-4 shrink-0 text-warning" />
        <div class="min-w-0 text-xs leading-relaxed text-on-surface-variant">
          <p>{{ t("settings.plugins.marketPartialError", { count: marketErrors.length }) }}</p>
          <p class="truncate">{{ failedSources }}</p>
        </div>
      </div>
      <!-- 加载失败 -->
      <div
        v-if="errored && marketPlugins.length === 0"
        class="flex flex-col items-center gap-3 py-12"
      >
        <span class="text-sm text-on-surface-variant">{{ t("settings.plugins.marketError") }}</span>
        <SButton variant="secondary" size="small" @click="refresh(true)">
          {{ t("common.refreshCache") }}
        </SButton>
      </div>
      <!-- 空 -->
      <div v-else-if="marketPlugins.length === 0" class="flex flex-col items-center gap-3 py-12">
        <IconLucidePuzzle class="size-8 text-on-surface-variant/40" />
        <span class="text-sm text-on-surface-variant">{{ t("settings.plugins.marketEmpty") }}</span>
      </div>
      <!-- 列表 -->
      <div v-else class="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(220px,1fr))]">
        <PluginCardBase
          v-for="plugin in marketPlugins"
          :key="plugin.id"
          :name="plugin.name"
          :description="plugin.description"
          :author="plugin.author"
        >
          <template #title-end>
            <STag size="small" round type="default" variant="soft">v{{ plugin.version }}</STag>
          </template>
          <template v-if="kindLabel(plugin)" #tags>
            <STag
              size="tiny"
              round
              variant="soft"
              :type="marketKind(plugin) === 'source' ? 'info' : 'warning'"
            >
              {{ kindLabel(plugin) }}
            </STag>
          </template>
          <template #actions>
            <SButton
              v-if="cardStates.get(plugin.id) === 'installed'"
              variant="secondary"
              size="small"
              type="success"
              block
              disabled
            >
              <template #icon><IconLucideCircleCheck class="size-4" /></template>
              {{ t("settings.plugins.installed") }}
            </SButton>
            <SButton
              v-else
              variant="secondary"
              size="small"
              :type="cardStates.get(plugin.id) === 'update' ? 'warning' : 'primary'"
              block
              :loading="installingId === plugin.id"
              @click="handleInstall(plugin)"
            >
              <template #icon>
                <IconLucideArrowUpCircle
                  v-if="cardStates.get(plugin.id) === 'update'"
                  class="size-4"
                />
                <IconLucideDownload v-else class="size-4" />
              </template>
              {{
                cardStates.get(plugin.id) === "update"
                  ? t("settings.plugins.update")
                  : t("settings.plugins.install")
              }}
            </SButton>
          </template>
        </PluginCardBase>
      </div>
    </template>
  </div>
</template>
