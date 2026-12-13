<script setup lang="ts">
import { toast } from "@/composables/useToast";
import { useSettingsStore } from "@/stores/settings";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const settings = useSettingsStore();

/** 卡片内的两个视图，切换时原地转场而不是另开弹窗 */
const view = ref<"list" | "add">("list");

/** 新增索引的临时输入，确认添加后才写入 */
const draftName = ref("");
const draftUrl = ref("");
/** 新增失败标记：地址非法或与已有索引重复 */
const addFailed = ref(false);

/** 复位新增表单，离开添加视图后不残留上一次的输入与报错 */
const resetDraft = (): void => {
  draftName.value = "";
  draftUrl.value = "";
  addFailed.value = false;
};

/** 切到添加索引视图 */
const openAdd = (): void => {
  resetDraft();
  view.value = "add";
};

/** 回到索引列表，返回键与关闭按钮共用这条路径 */
const closeAdd = (): void => {
  resetDraft();
  view.value = "list";
};

/** 添加自定义索引，成功后回到列表并提示，失败留在表单说明原因 */
const handleAdd = (): void => {
  addFailed.value = !settings.addMarketSource(draftName.value, draftUrl.value);
  if (addFailed.value) return;
  toast.success(t("settings.pluginMarket.addSuccess"));
  closeAdd();
};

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
    <Transition name="scale-switch" mode="out-in">
      <!-- 索引列表 -->
      <div v-if="view === 'list'" key="list" class="flex flex-col gap-3">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <p class="text-sm font-medium text-on-surface">
              {{ t("settings.pluginMarket.label") }}
            </p>
            <p class="mt-0.5 text-xs leading-relaxed text-on-surface-variant/60">
              {{ t("settings.pluginMarket.description") }}
            </p>
          </div>
          <SButton variant="secondary" size="small" @click="openAdd">
            <template #icon><IconLucidePlus /></template>
            {{ t("settings.pluginMarket.add") }}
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

        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <p class="min-w-0 flex-1 text-xs leading-relaxed text-on-surface-variant/60">
            {{ t("settings.pluginMarket.hint") }}
          </p>
          <SButton variant="text" size="tiny" @click="handleReset">
            {{ t("settings.pluginMarket.restore") }}
          </SButton>
        </div>
      </div>

      <!-- 添加索引 -->
      <div v-else key="add" class="flex flex-col gap-3">
        <div class="flex items-center gap-2">
          <SButton
            variant="tertiary"
            circle
            :size="34"
            :aria-label="t('common.back')"
            @click="closeAdd"
          >
            <template #icon><IconLucideArrowLeft /></template>
          </SButton>
          <p class="min-w-0 flex-1 truncate text-sm font-medium text-on-surface">
            {{ t("settings.pluginMarket.addTitle") }}
          </p>
          <SButton
            variant="tertiary"
            circle
            :size="34"
            :aria-label="t('common.close')"
            @click="closeAdd"
          >
            <template #icon><IconLucideX /></template>
          </SButton>
        </div>

        <SInput v-model="draftName" :placeholder="t('settings.pluginMarket.namePlaceholder')" />
        <SInput v-model="draftUrl" :placeholder="t('settings.pluginMarket.urlPlaceholder')" />
        <p v-if="addFailed" class="text-xs text-red-500/85">
          {{ t("settings.pluginMarket.invalid") }}
        </p>
        <p v-else class="text-xs leading-relaxed text-on-surface-variant/60">
          {{ t("settings.pluginMarket.addHint") }}
        </p>
        <SButton type="primary" size="small" block @click="handleAdd">
          <template #icon><IconLucidePlus /></template>
          {{ t("settings.pluginMarket.add") }}
        </SButton>
      </div>
    </Transition>
  </div>
</template>
