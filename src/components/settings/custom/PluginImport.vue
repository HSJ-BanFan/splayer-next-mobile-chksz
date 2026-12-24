<script setup lang="ts">
import { usePluginsStore } from "@/stores/plugins";
import { toast } from "@/composables/useToast";
import { isExternalUrl, openExternal } from "@/utils/url";

defineOptions({ inheritAttrs: false });

/** 插件开发文档地址 */
const DOCS_URL = "https://splayer-next.imsyy.top/plugins/";

const { t } = useI18n();
const pluginsStore = usePluginsStore();

const importing = ref(false);
const urlDialogOpen = ref(false);
const urlInput = ref("");
const urlSubmitting = ref(false);

/** 通过原生文件选择框导入本地脚本 */
const handleImportLocal = async (): Promise<void> => {
  importing.value = true;
  try {
    const res = await pluginsStore.pickAndInstall();
    if (res.cancelled) return;
    // 装好但脚本没跑起来时给出具体原因，避免「装了却不能用」的错觉
    if (!res.ok) toast.error(res.error ?? t("settings.plugins.importFailed"));
    else if (res.warning)
      toast.warning(t("settings.plugins.installWarning", { reason: res.warning }));
    else toast.success(t("settings.plugins.importSuccess"));
  } finally {
    importing.value = false;
  }
};

const openUrlDialog = (): void => {
  urlInput.value = "";
  urlDialogOpen.value = true;
};

/** 从 URL 下载并导入 */
const handleImportFromUrl = async (): Promise<void> => {
  const url = urlInput.value.trim();
  if (!isExternalUrl(url)) {
    toast.error(t("settings.plugins.importUrlInvalid"));
    return;
  }
  urlSubmitting.value = true;
  try {
    const res = await pluginsStore.installFromUrl(url);
    if (res.cancelled) return;
    if (res.ok) {
      if (res.warning) toast.warning(t("settings.plugins.installWarning", { reason: res.warning }));
      else toast.success(t("settings.plugins.importSuccess"));
      urlDialogOpen.value = false;
    } else {
      toast.error(res.error ?? t("settings.plugins.importFailed"));
    }
  } finally {
    urlSubmitting.value = false;
  }
};
</script>

<template>
  <div
    class="rounded-xl bg-surface-panel border border-solid border-outline-variant/15 px-4 py-3.5"
  >
    <div class="text-sm text-on-surface">{{ t("settings.plugins.hint") }}</div>
    <div class="mt-0.5 flex flex-wrap items-center gap-1 text-xs text-on-surface-variant/70">
      <span>{{ t("settings.plugins.hintDetail") }}</span>
      <a class="text-primary cursor-pointer hover:underline" @click="openExternal(DOCS_URL)">
        {{ t("settings.plugins.docs") }}
      </a>
    </div>
    <div class="mt-3 flex gap-2">
      <SButton
        class="flex-1"
        variant="secondary"
        size="small"
        :loading="importing"
        @click="handleImportLocal"
      >
        <template #icon>
          <IconLucideFolderOpen class="size-4" />
        </template>
        {{ t("settings.plugins.importLocal") }}
      </SButton>
      <SButton class="flex-1" variant="secondary" size="small" @click="openUrlDialog">
        <template #icon>
          <IconLucideLink class="size-4" />
        </template>
        {{ t("settings.plugins.importFromUrl") }}
      </SButton>
    </div>
  </div>

  <!-- 在线导入 -->
  <SDialog
    v-model:open="urlDialogOpen"
    :title="t('settings.plugins.importUrlTitle')"
    :fullscreen="false"
    width="min(420px, calc(100vw - 2rem))"
  >
    <SInput
      v-model="urlInput"
      :placeholder="t('settings.plugins.importUrlPlaceholder')"
      :disabled="urlSubmitting"
      clearable
      @keydown.enter="handleImportFromUrl"
    />
    <template #footer="{ close }">
      <SButton variant="secondary" size="small" :disabled="urlSubmitting" @click="close">
        {{ t("common.cancel") }}
      </SButton>
      <SButton
        variant="secondary"
        size="small"
        type="primary"
        :loading="urlSubmitting"
        @click="handleImportFromUrl"
      >
        {{ t("settings.plugins.importUrlSubmit") }}
      </SButton>
    </template>
  </SDialog>
</template>
