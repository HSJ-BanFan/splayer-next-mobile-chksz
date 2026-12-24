<script setup lang="ts">
defineOptions({ inheritAttrs: false });

const { t } = useI18n();

/**
 * 打开系统应用设置页
 *
 * 通知权限与电池优化都由系统管理，应用内只能引导用户跳转
 */
const openSystemSettings = (): void => {
  void window.api.system.openSettings("backgroundPlayback");
};
</script>

<template>
  <div
    class="flex flex-col gap-3 rounded-xl border border-solid border-outline-variant/15 bg-surface-panel px-4 py-3.5"
  >
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0 flex-1">
        <div class="text-base">{{ t("settings.androidBackgroundPanel.label") }}</div>
        <div class="mt-0.5 text-sm leading-relaxed text-on-surface-variant/70">
          {{ t("settings.androidBackgroundPanel.description") }}
        </div>
      </div>
      <SButton class="shrink-0" variant="secondary" @click="openSystemSettings">
        {{ t("settings.androidBackgroundPanel.openSettings") }}
      </SButton>
    </div>
    <ul class="flex flex-col gap-1 text-xs leading-relaxed text-on-surface-variant/60">
      <li>{{ t("settings.androidBackgroundPanel.tipNotification") }}</li>
      <li>{{ t("settings.androidBackgroundPanel.tipBattery") }}</li>
    </ul>
  </div>
</template>
