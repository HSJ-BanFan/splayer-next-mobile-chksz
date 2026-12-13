<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const settings = useSettingsStore();

const open = ref(false);
/** 新增索引的临时输入，确认添加后才写入 */
const draftName = ref("");
const draftUrl = ref("");
/** 新增失败标记：地址非法或与已有索引重复 */
const addFailed = ref(false);

/** 已启用的索引数量，提示当前市场会合并哪几个来源 */
const enabledCount = computed(
  () => settings.marketSources.filter((source) => source.enabled).length,
);

/** 复位新增表单，关闭弹窗后不残留上一次的输入与报错 */
const resetDraft = (): void => {
  draftName.value = "";
  draftUrl.value = "";
  addFailed.value = false;
};

watch(open, (value) => {
  if (!value) resetDraft();
});

/** 添加自定义索引，地址非法或重复时提示 */
const handleAdd = (): void => {
  addFailed.value = !settings.addMarketSource(draftName.value, draftUrl.value);
  if (!addFailed.value) resetDraft();
};

/**
 * 切换索引启用状态
 * @param id - 索引 id
 * @param enabled - 目标启用状态
 */
const handleToggle = (id: string, enabled: boolean): void => {
  settings.setMarketSourceEnabled(id, enabled);
};

/** 恢复内置索引并清空自定义索引，需要用户二次确认 */
const handleReset = (): void => {
  settings.resetMarketSources();
  resetDraft();
};
</script>

<template>
  <div class="flex flex-col gap-3" v-bind="$attrs">
    <div class="flex items-center justify-between gap-3">
      <p class="min-w-0 text-sm text-on-surface-variant">
        {{ t("settings.pluginMarket.enabledCount", { count: enabledCount }) }}
      </p>
      <SButton variant="secondary" size="small" @click="open = true">
        {{ t("settings.pluginMarket.button") }}
      </SButton>
    </div>
  </div>

  <SDialog
    v-model:open="open"
    :title="t('settings.pluginMarket.label')"
    :description="t('settings.pluginMarket.hint')"
    width="600px"
  >
    <div class="flex flex-col gap-3 pt-1">
      <div
        v-for="source in settings.marketSources"
        :key="source.url"
        class="flex items-center gap-2 rounded-xl bg-on-surface/5 px-3 py-2"
      >
        <div class="min-w-0 flex-1">
          <p class="truncate text-sm font-medium">{{ source.name }}</p>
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

      <div class="flex flex-col gap-2 sm:flex-row">
        <SInput
          v-model="draftName"
          :placeholder="t('settings.pluginMarket.namePlaceholder')"
          class="sm:w-40"
        />
        <SInput
          v-model="draftUrl"
          :placeholder="t('settings.pluginMarket.urlPlaceholder')"
          class="flex-1"
        />
        <SButton variant="secondary" size="small" @click="handleAdd">
          <template #icon><IconLucidePlus /></template>
          {{ t("settings.pluginMarket.add") }}
        </SButton>
      </div>
      <p v-if="addFailed" class="text-xs text-error">
        {{ t("settings.pluginMarket.invalid") }}
      </p>
      <p v-else class="text-xs leading-relaxed text-on-surface-variant/60">
        {{ t("settings.pluginMarket.addHint") }}
      </p>
    </div>

    <template #footer="{ close }">
      <SButton variant="secondary" @click="handleReset">
        {{ t("settings.pluginMarket.restore") }}
      </SButton>
      <div class="flex-1" />
      <SButton type="primary" @click="close">{{ t("common.close") }}</SButton>
    </template>
  </SDialog>
</template>
