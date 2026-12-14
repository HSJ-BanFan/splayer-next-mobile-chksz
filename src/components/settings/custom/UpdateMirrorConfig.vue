<script setup lang="ts">
defineOptions({ inheritAttrs: false });

const { t } = useI18n();

const open = ref(false);
</script>

<template>
  <SButton variant="secondary" size="small" @click="open = true">
    {{ t("settings.updateMirror.button") }}
  </SButton>
  <UpdateMirrorDialog v-model:open="open" />
</template>
