<script setup lang="ts">
import { defaultUpdateMirrors } from "@shared/defaults/settings";
import { useSettingsStore } from "@/stores/settings";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const settings = useSettingsStore();

const open = ref(false);
/** 风险确认弹窗开关，开启加速下载前必须先确认 */
const riskOpen = ref(false);
/** 编辑副本，确认后才写回配置 */
const mirrors = ref<string[]>([]);

/** 当前是否启用加速下载 */
const enabled = computed(() => settings.system.update.useMirror === true);

watch(open, (value) => {
  if (value) mirrors.value = [...settings.system.update.mirrors];
});

/**
 * 切换加速下载，开启前先弹风险确认
 * @param value - 开关目标状态
 */
const handleToggle = (value: boolean): void => {
  if (value) {
    riskOpen.value = true;
    return;
  }
  void settings.setSystem("update.useMirror", false);
};

const acceptRisk = async (): Promise<void> => {
  await settings.setSystem("update.useMirror", true);
  riskOpen.value = false;
};

/**
 * 追加一条空白地址，由用户填写
 */
const addMirror = (): void => {
  mirrors.value.push("");
};

/**
 * 删除指定行
 * @param index - 行号
 */
const removeMirror = (index: number): void => {
  mirrors.value.splice(index, 1);
};

/** 恢复内置默认加速地址 */
const restoreDefaults = (): void => {
  mirrors.value = [...defaultUpdateMirrors];
};

/** 去掉空白与重复项后写回配置，留空即直连 GitHub */
const handleConfirm = async (): Promise<void> => {
  const next = [...new Set(mirrors.value.map((item) => item.trim()).filter(Boolean))];
  await settings.setSystem("update.mirrors", next);
  open.value = false;
};
</script>

<template>
  <div class="flex flex-col gap-3" v-bind="$attrs">
    <div class="flex items-center justify-between gap-3">
      <div class="min-w-0">
        <p class="text-sm font-medium">{{ t("settings.updateMirror.enableLabel") }}</p>
      </div>
      <SSwitch :model-value="enabled" @update:model-value="handleToggle" />
    </div>
    <div class="flex items-center gap-2">
      <SButton variant="secondary" size="small" @click="open = true">
        {{ t("settings.updateMirror.button") }}
      </SButton>
      <span v-if="!enabled" class="text-xs text-on-surface-variant/60">
        {{ t("settings.updateMirror.disabledHint") }}
      </span>
    </div>
  </div>

  <SDialog v-model:open="riskOpen" :title="t('settings.updateMirror.riskTitle')" width="520px">
    <p class="text-sm leading-relaxed text-on-surface-variant">
      {{ t("settings.updateMirror.riskContent") }}
    </p>
    <template #footer="{ close }">
      <div class="flex-1" />
      <SButton variant="secondary" @click="close">{{ t("common.cancel") }}</SButton>
      <SButton type="primary" @click="acceptRisk">
        {{ t("settings.updateMirror.riskAccept") }}
      </SButton>
    </template>
  </SDialog>

  <SDialog
    v-model:open="open"
    :title="t('settings.updateMirror.label')"
    :description="t('settings.updateMirror.hint')"
    width="540px"
  >
    <div class="flex flex-col gap-2 pt-1">
      <div v-for="(_, index) in mirrors" :key="index" class="flex items-center gap-2">
        <SInput
          v-model="mirrors[index]"
          :placeholder="t('settings.updateMirror.placeholder')"
          class="flex-1"
        />
        <SButton variant="tertiary" circle :size="34" @click="removeMirror(index)">
          <template #icon><IconLucideTrash2 /></template>
        </SButton>
      </div>
      <p v-if="mirrors.length === 0" class="text-sm text-on-surface-variant/60">
        {{ t("settings.updateMirror.empty") }}
      </p>
      <SButton variant="secondary" size="small" class="self-start" @click="addMirror">
        <template #icon><IconLucidePlus /></template>
        {{ t("settings.updateMirror.add") }}
      </SButton>
    </div>

    <template #footer="{ close }">
      <SButton variant="secondary" @click="restoreDefaults">
        {{ t("settings.updateMirror.restore") }}
      </SButton>
      <div class="flex-1" />
      <SButton variant="secondary" @click="close">{{ t("common.cancel") }}</SButton>
      <SButton type="primary" @click="handleConfirm">{{ t("common.save") }}</SButton>
    </template>
  </SDialog>
</template>
