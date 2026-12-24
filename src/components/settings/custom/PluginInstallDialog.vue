<script setup lang="ts">
import type { PluginInstallPreview, PluginInstallResult } from "@shared/types/plugin";
import { usePluginsStore } from "@/stores/plugins";
import {
  settleInstallConfirmation,
  subscribeInstallPreview,
} from "@/platform/android/plugin-host/install-preview";

const { t } = useI18n();
const pluginsStore = usePluginsStore();
const preview = ref<PluginInstallPreview | null>(null);
const busy = ref(false);
let unsubscribe: (() => void) | null = null;

/** 接收排队中的安装清单 */
const acceptPreview = (next: PluginInstallPreview | null): void => {
  preview.value = next;
  busy.value = false;
};

onMounted(() => {
  unsubscribe = subscribeInstallPreview(acceptPreview);
});

onBeforeUnmount(() => {
  unsubscribe?.();
});

/** 用户关闭安装确认时取消安装并释放暂存脚本 */
const handleOpenChange = (open: boolean): void => {
  if (!open) cancelInstall();
};

/** 取消当前安装并释放宿主暂存脚本 */
const cancelInstall = (): void => {
  const current = preview.value;
  if (!current || busy.value) return;
  void window.api.plugins.discardPreview?.(current.token);
  settleInstallConfirmation({ ok: false, cancelled: true });
};

/** 用户确认后调用宿主安装，再展示排队中的下一份清单 */
const confirmInstall = async (): Promise<void> => {
  const current = preview.value;
  if (!current || busy.value) return;
  busy.value = true;
  let result: PluginInstallResult & { cancelled?: boolean };
  try {
    result = (await window.api.plugins.confirmPreview?.(current.token)) ?? {
      ok: false,
      error: "plugin confirmation is not supported",
    };
    if (result.ok || result.id) await pluginsStore.load();
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  settleInstallConfirmation(result);
};
</script>

<template>
  <SDialog
    :open="Boolean(preview)"
    :title="
      preview?.installedVersion
        ? t('settings.plugins.confirmUpdateTitle')
        : t('settings.plugins.confirmInstallTitle')
    "
    width="min(520px, calc(100vw - 2rem))"
    @update:open="handleOpenChange"
  >
    <div v-if="preview" class="flex flex-col gap-4">
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-base font-semibold text-on-surface">{{ preview.name }}</span>
        <STag size="small" round type="default" variant="soft">v{{ preview.version }}</STag>
      </div>
      <p v-if="preview.installedVersion" class="m-0 text-sm text-warning">
        {{ t("settings.plugins.confirmUpdateHint", { version: preview.installedVersion }) }}
      </p>
      <p class="m-0 text-sm leading-relaxed text-on-surface-variant">
        {{ preview.description || t("settings.plugins.detail.noDescription") }}
      </p>
      <dl
        class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-xl bg-on-surface/4 p-3 text-xs"
      >
        <dt class="text-on-surface-variant/60">{{ t("settings.plugins.detail.id") }}</dt>
        <dd class="m-0 break-all font-mono text-on-surface">{{ preview.id }}</dd>
        <dt class="text-on-surface-variant/60">{{ t("settings.plugins.detail.version") }}</dt>
        <dd class="m-0 text-on-surface">{{ preview.version }}</dd>
        <dt class="text-on-surface-variant/60">{{ t("settings.plugins.detail.author") }}</dt>
        <dd class="m-0 break-all text-on-surface">
          {{ preview.author || t("settings.plugins.detail.unknown") }}
        </dd>
        <dt class="text-on-surface-variant/60">{{ t("settings.plugins.detail.homepage") }}</dt>
        <dd class="m-0 break-all text-on-surface">
          {{ preview.homepage || t("settings.plugins.detail.unknown") }}
        </dd>
      </dl>
      <section class="flex flex-col gap-2">
        <h4 class="m-0 text-xs font-medium text-on-surface-variant/60">
          {{ t("settings.plugins.detail.grants") }}
        </h4>
        <div v-if="preview.grant.length" class="flex flex-wrap gap-2">
          <div
            v-for="grant in preview.grant"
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
      <p class="m-0 text-xs leading-relaxed text-on-surface-variant/70">
        {{ t("settings.plugins.confirmNotice") }}
      </p>
    </div>
    <template #footer>
      <SButton variant="secondary" :disabled="busy" @click="cancelInstall()">
        {{ t("common.cancel") }}
      </SButton>
      <SButton variant="secondary" type="primary" :loading="busy" @click="confirmInstall()">
        {{
          preview?.installedVersion
            ? t("settings.plugins.update")
            : t("settings.plugins.confirmInstall")
        }}
      </SButton>
    </template>
  </SDialog>
</template>
