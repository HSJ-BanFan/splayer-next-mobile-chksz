<script setup lang="ts">
import type { PluginInfo, PluginKind } from "@shared/types/plugin";
import { usePluginsStore } from "@/stores/plugins";
import { toast } from "@/composables/useToast";
import { isExternalUrl, openExternal } from "@/utils/url";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const router = useRouter();
const pluginsStore = usePluginsStore();
const { list, loaded } = storeToRefs(pluginsStore);

const confirmOpen = ref(false);
const pendingUninstallId = ref<string | null>(null);
const settingsDialogOpen = ref(false);
const settingsDialogId = ref<string | null>(null);
const updatingId = ref<string | null>(null);
const checkingId = ref<string | null>(null);
const updateDialogOpen = ref(false);
const updateDialogId = ref<string | null>(null);
const detailDialogOpen = ref(false);
const detailDialogId = ref<string | null>(null);

onMounted(() => {
  if (!loaded.value) void pluginsStore.load();
});

/** 插件 ready 时声明的设置 schema（配置弹窗用） */
const pluginSettings = (info: PluginInfo) => {
  if (info.status.state !== "ready") return [];
  return info.status.settings ?? [];
};

/**
 * 切换插件启用状态
 * @param id - 插件 ID
 * @param currentlyEnabled - 当前是否已启用
 */
const handleToggleEnabled = async (id: string, currentlyEnabled: boolean): Promise<void> => {
  await pluginsStore.setEnabled(id, !currentlyEnabled);
};

/**
 * 手动检查插件更新：拉远端 @version 与本地比对，按结果 toast 反馈
 * @param id - 插件 ID
 */
const handleCheckUpdate = async (id: string): Promise<void> => {
  checkingId.value = id;
  try {
    const res = await pluginsStore.checkUpdate(id);
    if (!res.ok) toast.error(t("settings.plugins.checkUpdateFailed"));
    else if (res.hasUpdate) toast.success(t("settings.plugins.updateFound"));
    else toast.info(t("settings.plugins.updateLatest"));
  } finally {
    checkingId.value = null;
  }
};

/**
 * 一键更新插件：拉取新版原地覆盖，成功后关闭弹窗
 * 失败时弹窗内的「查看更新」外链仍可手动打开
 * @param id - 插件 ID
 */
const handleUpdate = async (id: string): Promise<void> => {
  updatingId.value = id;
  try {
    const res = await pluginsStore.applyUpdate(id);
    if (res.ok) {
      toast.success(t("settings.plugins.updateSuccess"));
      updateDialogOpen.value = false;
    } else {
      toast.error(t("settings.plugins.updateFailed"));
    }
  } finally {
    updatingId.value = null;
  }
};

/** 打开某插件的更新详情弹窗 */
const openUpdateDialog = (id: string): void => {
  updateDialogId.value = id;
  updateDialogOpen.value = true;
};

/** 弹窗内点「更新」 */
const confirmUpdate = (): void => {
  if (updateDialogId.value) void handleUpdate(updateDialogId.value);
};

/** 当前更新弹窗对应的插件 */
const updateDialogInfo = computed(() => {
  if (!updateDialogId.value) return null;
  return list.value.find((info) => info.manifest.id === updateDialogId.value) ?? null;
});

/** 更新地址（用于「查看更新」外链） */
const updateDialogUrl = computed(() => updateDialogInfo.value?.updateInfo?.updateUrl ?? "");

/** 打开某插件详情弹窗 */
const openDetailDialog = (id: string): void => {
  detailDialogId.value = id;
  detailDialogOpen.value = true;
};

/** 当前详情弹窗对应的插件 */
const detailDialogInfo = computed(() => {
  if (!detailDialogId.value) return null;
  return list.value.find((info) => info.manifest.id === detailDialogId.value) ?? null;
});

const openUninstallConfirm = (id: string): void => {
  pendingUninstallId.value = id;
  confirmOpen.value = true;
};

const handleConfirmUninstall = async (): Promise<void> => {
  const id = pendingUninstallId.value;
  confirmOpen.value = false;
  pendingUninstallId.value = null;
  if (!id) return;
  const res = await pluginsStore.uninstall(id);
  if (res.ok) toast.success(t("settings.plugins.uninstallSuccess"));
  else toast.error(res.error ?? t("settings.plugins.uninstallFailed"));
};

/** 写入插件的单个设置项 */
const onSettingChange = async (pluginId: string, key: string, value: unknown): Promise<void> => {
  await pluginsStore.setSetting(pluginId, key, value);
};

/** 当前打开配置弹窗的插件 */
const settingsDialogInfo = computed(() => {
  if (!settingsDialogId.value) return null;
  return list.value.find((info) => info.manifest.id === settingsDialogId.value) ?? null;
});
/** 弹窗内设置表单的 schema 与当前值 */
const settingsDialogSchema = computed(() =>
  settingsDialogInfo.value ? pluginSettings(settingsDialogInfo.value) : [],
);
const settingsDialogValues = computed(() => settingsDialogInfo.value?.settingsValues ?? {});

/** 打开某插件的配置弹窗 */
const openSettingsDialog = (id: string): void => {
  settingsDialogId.value = id;
  settingsDialogOpen.value = true;
};

/** 弹窗内修改某设置项 */
const onDialogSettingChange = (key: string, value: unknown): void => {
  if (settingsDialogId.value) void onSettingChange(settingsDialogId.value, key, value);
};

/** 当前待卸载的插件名（对话框提示） */
const pendingName = computed(() => {
  if (!pendingUninstallId.value) return "";
  return (
    list.value.find((info) => info.manifest.id === pendingUninstallId.value)?.manifest.name ?? ""
  );
});

/** 已安装列表的分类筛选，市场页是独立路由，返回时组件重新挂载，靠 sessionStorage 保持选择 */
const TAB_KEY = "splayer:plugin-tab";
const savedTab = sessionStorage.getItem(TAB_KEY);
const tab = ref<"all" | "source" | "control">(
  savedTab === "source" || savedTab === "control" ? savedTab : "all",
);
watch(tab, (value) => sessionStorage.setItem(TAB_KEY, value));
const tabs = computed(() => [
  { key: "all", label: t("settings.plugins.tabAll") },
  { key: "source", label: t("settings.plugins.tabSource") },
  { key: "control", label: t("settings.plugins.tabControl") },
]);

/** 插件市场是独立页面，入口卡片直接跳转过去 */
const openMarket = (): void => {
  void router.push({ name: "plugin-market" });
};

/**
 * 插件命中的类别，主类别优先排列
 * @param info - 插件条目
 * @returns 类别列表
 */
const kindsOf = (info: PluginInfo): PluginKind[] => {
  if (info.kinds?.length) return info.kinds;
  return info.kind && info.kind !== "unknown" ? [info.kind] : [];
};

/** 按分类过滤已安装插件，同时具备两类能力的插件两个分类下都会出现 */
const filteredList = computed(() => {
  const kind = tab.value;
  if (kind !== "source" && kind !== "control") return list.value;
  return list.value.filter((info) => kindsOf(info).includes(kind));
});

const isEmpty = computed(() => filteredList.value.length === 0);

/** 空态文案随分类变化，分别说明两类插件的作用 */
const emptyCopy = computed(() => {
  if (tab.value === "source")
    return {
      title: t("settings.plugins.emptySource"),
      hint: t("settings.plugins.emptySourceHint"),
    };
  if (tab.value === "control")
    return {
      title: t("settings.plugins.emptyControl"),
      hint: t("settings.plugins.emptyControlHint"),
    };
  return { title: t("settings.plugins.empty"), hint: t("settings.plugins.emptyHint") };
});
</script>

<template>
  <div class="flex flex-col gap-3">
    <STabs v-model="tab" type="bar" :tabs="tabs" />

    <!-- 已安装 -->
    <div class="flex flex-col gap-4">
      <!-- 空态 -->
      <div
        v-if="isEmpty"
        class="flex flex-col items-center gap-3 rounded-xl bg-surface-panel border border-solid border-outline-variant/15 py-10"
      >
        <div
          class="size-12 rounded-xl bg-on-surface/6 flex items-center justify-center text-on-surface-variant"
        >
          <IconLucidePuzzle class="size-6" />
        </div>
        <div class="text-sm text-on-surface-variant">{{ emptyCopy.title }}</div>
        <div class="text-xs text-on-surface-variant/60">{{ emptyCopy.hint }}</div>
      </div>

      <div class="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(220px,1fr))]">
        <PluginCard
          v-for="info in filteredList"
          :key="info.manifest.id"
          :info="info"
          :checking="checkingId === info.manifest.id"
          @toggle="handleToggleEnabled"
          @uninstall="openUninstallConfirm"
          @configure="openSettingsDialog"
          @check="handleCheckUpdate"
          @view-update="openUpdateDialog"
          @detail="openDetailDialog"
        />
      </div>
    </div>

    <!-- 市场入口 -->
    <button
      type="button"
      class="flex w-full cursor-pointer items-center gap-3 rounded-xl bg-surface-panel border border-solid border-outline-variant/15 px-4 py-3 text-left outline-none transition-colors hover:bg-on-surface/8 focus-visible:ring-2 focus-visible:ring-primary/60"
      @click="openMarket"
    >
      <div
        class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"
      >
        <IconLucideStore class="size-5" />
      </div>
      <div class="flex min-w-0 flex-1 flex-col gap-0.5">
        <span class="text-sm text-on-surface">{{ t("settings.plugins.marketEntryTitle") }}</span>
        <span class="text-xs text-on-surface-variant/60">
          {{ t("settings.plugins.marketEntryDesc") }}
        </span>
      </div>
      <IconLucideChevronRight class="size-4 shrink-0 text-on-surface-variant/50" />
    </button>

    <!-- 卸载确认 -->
    <SDialog
      v-model:open="confirmOpen"
      :title="t('settings.plugins.uninstallConfirmTitle')"
      width="400px"
    >
      <p class="text-sm text-on-surface-variant">
        {{ t("settings.plugins.uninstallConfirm", { name: pendingName }) }}
      </p>
      <template #footer="{ close }">
        <SButton variant="secondary" @click="close">{{ t("common.cancel") }}</SButton>
        <SButton variant="secondary" type="error" @click="handleConfirmUninstall">
          {{ t("common.confirm") }}
        </SButton>
      </template>
    </SDialog>

    <!-- 插件配置 -->
    <SDialog
      v-model:open="settingsDialogOpen"
      :title="settingsDialogInfo?.manifest.name ?? ''"
      :description="t('settings.plugins.configSubtitle')"
      width="min(520px, calc(100vw - 2rem))"
    >
      <PluginSettingsForm
        :schema="settingsDialogSchema"
        :values="settingsDialogValues"
        @change="onDialogSettingChange"
      />
      <template #footer="{ close }">
        <SButton variant="secondary" @click="close">{{ t("common.close") }}</SButton>
      </template>
    </SDialog>

    <!-- 插件更新 -->
    <SDialog
      v-model:open="updateDialogOpen"
      :title="updateDialogInfo?.manifest.name ?? ''"
      width="min(460px, calc(100vw - 2rem))"
    >
      <div v-if="updateDialogInfo?.updateInfo" class="flex flex-col gap-4">
        <div class="flex items-center gap-2 text-sm">
          <STag type="default" size="small">v{{ updateDialogInfo.manifest.version }}</STag>
          <template v-if="updateDialogInfo.updateInfo.version">
            <IconLucideArrowRight class="size-4 text-on-surface-variant/50" />
            <STag type="primary" size="small">v{{ updateDialogInfo.updateInfo.version }}</STag>
          </template>
        </div>
        <dl
          class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-xl bg-on-surface/4 p-3 text-xs"
        >
          <dt class="text-on-surface-variant/60">{{ t("settings.plugins.detail.name") }}</dt>
          <dd class="m-0 text-on-surface">
            {{ updateDialogInfo.updateInfo.name || updateDialogInfo.manifest.name }}
          </dd>
          <dt class="text-on-surface-variant/60">{{ t("settings.plugins.detail.id") }}</dt>
          <dd class="m-0 break-all font-mono text-on-surface">
            {{ updateDialogInfo.manifest.id }}
          </dd>
          <dt class="text-on-surface-variant/60">{{ t("settings.plugins.detail.author") }}</dt>
          <dd class="m-0 break-all text-on-surface">
            {{
              updateDialogInfo.updateInfo.author ||
              updateDialogInfo.manifest.author ||
              t("settings.plugins.detail.unknown")
            }}
          </dd>
          <dt class="text-on-surface-variant/60">{{ t("settings.plugins.detail.homepage") }}</dt>
          <dd class="m-0 break-all text-on-surface">
            {{
              updateDialogInfo.updateInfo.homepage ||
              updateDialogInfo.manifest.homepage ||
              t("settings.plugins.detail.unknown")
            }}
          </dd>
        </dl>
        <section class="flex flex-col gap-2">
          <h4 class="m-0 text-xs font-medium text-on-surface-variant/60">
            {{ t("settings.plugins.detail.grants") }}
          </h4>
          <div v-if="updateDialogInfo.updateInfo.grant?.length" class="flex flex-wrap gap-2">
            <div
              v-for="grant in updateDialogInfo.updateInfo.grant"
              :key="grant"
              class="rounded-lg bg-on-surface/4 px-2.5 py-1.5 text-xs"
            >
              <span class="font-medium text-on-surface">
                {{ t(`settings.plugins.grant.${grant}.label`) }}
              </span>
              <span class="ml-1 text-on-surface-variant">
                {{ t(`settings.plugins.grant.${grant}.desc`) }}
              </span>
            </div>
          </div>
          <p v-else class="m-0 text-xs text-on-surface-variant">
            {{ t("settings.plugins.detail.grantNone") }}
          </p>
        </section>
        <div
          class="max-h-80 overflow-y-auto whitespace-pre-wrap break-words text-sm"
          :class="
            updateDialogInfo.updateInfo.log
              ? 'text-on-surface-variant'
              : 'text-on-surface-variant/50'
          "
        >
          {{ updateDialogInfo.updateInfo.log || t("settings.plugins.noChangelog") }}
        </div>
      </div>
      <template #footer="{ close }">
        <SButton variant="secondary" @click="close">{{ t("common.cancel") }}</SButton>
        <SButton
          v-if="isExternalUrl(updateDialogUrl)"
          variant="secondary"
          @click="openExternal(updateDialogUrl)"
        >
          {{ t("settings.plugins.openUpdateUrl") }}
        </SButton>
        <SButton
          variant="secondary"
          type="primary"
          :loading="updatingId === updateDialogId"
          @click="confirmUpdate"
        >
          {{ t("settings.plugins.update") }}
        </SButton>
      </template>
    </SDialog>

    <!-- 插件详情 -->
    <PluginDetailDialog v-model:open="detailDialogOpen" :info="detailDialogInfo" />
  </div>
</template>
