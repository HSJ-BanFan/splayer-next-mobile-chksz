<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";
import { normalizeAndroidLyricFontWeight } from "@/settings/appearanceAvailability";

const { t } = useI18n();
const settings = useSettingsStore();

/** 原生两档字重，旧的非 600 以上值按粗体展示 */
const weight = computed(() =>
  normalizeAndroidLyricFontWeight(settings.system.desktopLyric.fontWeight),
);

const options = computed(() => [
  { value: 400, label: t("settings.desktopLyricFontWeight.normal") },
  { value: 700, label: t("settings.desktopLyricFontWeight.bold") },
]);

/**
 * 保存原生支持的两档字重
 * @param value - 选中的字重
 */
const updateWeight = async (value: string | number | boolean): Promise<void> => {
  await settings.setSystem(
    "desktopLyric.fontWeight",
    normalizeAndroidLyricFontWeight(Number(value)),
  );
};
</script>

<template>
  <SSelect :model-value="weight" :options="options" @update:model-value="updateWeight" />
</template>
