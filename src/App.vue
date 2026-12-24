<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";
import { useAndroidBack } from "@/composables/useAndroidBack";
import { useNotificationLyric } from "@/composables/useNotificationLyric";

const settings = useSettingsStore();

useAndroidBack();
useNotificationLyric();

watchEffect(() => {
  document.documentElement.toggleAttribute("data-reduced-motion", settings.reducedMotion);
  const v = settings.appearance.fontFamily;
  const root = document.documentElement.style;
  if (v) root.setProperty("--user-font", `${v}, var(--app-font)`);
  else root.removeProperty("--user-font");
});
</script>

<template>
  <AppBackground />
  <RouterView />
  <PluginInstallDialog />
</template>
