<script setup lang="ts">
import { toast } from "@/composables/useToast";
import { useSettingsStore } from "@/stores/settings";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const settings = useSettingsStore();

/** 添加索引弹窗开关 */
const addOpen = ref(false);

/** 新增索引的临时输入，确认添加后才写入 */
const draftName = ref("");
const draftUrl = ref("");
/** 新增失败标记：地址非法或与已有索引重复 */
const addFailed = ref(false);

/** 复位新增表单，关闭后不残留上一次的输入与报错 */
const resetDraft = (): void => {
  draftName.value = "";
  draftUrl.value = "";
  addFailed.value = false;
};

/** 打开添加索引弹窗 */
const openAdd = (): void => {
  resetDraft();
  addOpen.value = true;
};

/** 添加自定义索引，成功后关闭弹窗并提示，失败留在表单说明原因 */
const handleAdd = (): void => {
  addFailed.value = !settings.addMarketSource(draftName.value, draftUrl.value);
  if (addFailed.value) return;
  toast.success(t("settings.pluginMarket.addSuccess"));
  addOpen.value = false;
};

/** 弹窗关闭后清空草稿，取消与点遮罩关闭走同一条路 */
watch(addOpen, (open) => {
  if (!open) resetDraft();
});

/**
 * 切换索引启用状态
 * @param id - 索引 id
 * @param enabled - 目标启用状态
 */
const handleToggle = (id: string, enabled: boolean): void => {
  settings.setMarketSourceEnabled(id, enabled);
};

/** 恢复内置索引并清空自定义索引 */
const handleReset = (): void => {
  settings.resetMarketSources();
  resetDraft();
};
</script>

<template>
  <div
    v-bind="$attrs"
    class="rounded-xl border border-solid border-outline-variant/15 bg-surface-panel px-4 py-3"
  >
    <div class="flex flex-col gap-3">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <p class="text-sm font-medium text-on-surface">
            {{ t("settings.pluginMarket.label") }}
          </p>
          <p class="mt-0.5 text-xs leading-relaxed text-on-surface-variant/60">
            {{ t("settings.pluginMarket.description") }}
          </p>
        </div>
        <SButton variant="secondary" size="small" @click="handleReset">
          {{ t("settings.pluginMarket.restore") }}
        </SButton>
      </div>

      <div class="flex flex-col gap-2">
        <div
          v-for="source in settings.marketSources"
          :key="source.url"
          class="flex items-center gap-2 rounded-lg bg-on-surface/5 px-3 py-2"
        >
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm text-on-surface">{{ source.name }}</p>
            <p class="truncate text-xs text-on-surface-variant/60">{{ source.url }}</p>
          </div>
          <STag v-if="source.builtin" size="tiny" round variant="soft" type="info">
            {{ t("settings.pluginMarket.builtin") }}
          </STag>
          <SSwitch
            :model-value="source.enabled"
            @update:model-value="(value: boolean) => handleToggle(source.id, value)"
          />
          <SButton
            v-if="!source.builtin"
            variant="tertiary"
            circle
            :size="34"
            @click="settings.removeMarketSource(source.id)"
          >
            <template #icon><IconLucideTrash2 /></template>
          </SButton>
        </div>
      </div>

      <SButton type="primary" size="small" block @click="openAdd">
        <template #icon><IconLucidePlus /></template>
        {{ t("settings.pluginMarket.add") }}
      </SButton>
    </div>

    <SDialog
      v-model:open="addOpen"
      :title="t('settings.pluginMarket.addTitle')"
      width="min(420px, calc(100vw - 2rem))"
    >
      <div class="flex flex-col gap-3">
        <SInput v-model="draftName" :placeholder="t('settings.pluginMarket.namePlaceholder')" />
        <SInput v-model="draftUrl" :placeholder="t('settings.pluginMarket.urlPlaceholder')" />
        <p v-if="addFailed" class="text-xs text-red-500/85">
          {{ t("settings.pluginMarket.invalid") }}
        </p>
        <p v-else class="text-xs leading-relaxed text-on-surface-variant/60">
          {{ t("settings.pluginMarket.addHint") }}
        </p>
      </div>
      <template #footer="{ close }">
        <SButton variant="secondary" size="small" @click="close">
          {{ t("common.cancel") }}
        </SButton>
        <SButton type="primary" size="small" @click="handleAdd">
          <template #icon><IconLucidePlus /></template>
          {{ t("settings.pluginMarket.add") }}
        </SButton>
      </template>
    </SDialog>
  </div>
</template>
