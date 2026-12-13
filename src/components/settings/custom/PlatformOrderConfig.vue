<script setup lang="ts">
import { PLATFORM_SHORT_NAME } from "@shared/types/platform";
import { useSortable } from "@vueuse/integrations/useSortable";
import { useSearchPlatforms } from "@/composables/useSearchPlatforms";
import { useSettingsStore } from "@/stores/settings";
import { resolvePlatformOrder } from "@/utils/platformOrder";
import IconLucideGripVertical from "~icons/lucide/grip-vertical";
import IconLucideRotateCcw from "~icons/lucide/rotate-ccw";

defineOptions({ name: "PlatformOrderConfig", inheritAttrs: false });

const { t } = useI18n();
const settings = useSettingsStore();
const { options } = useSearchPlatforms();

const open = ref(false);

/** 全部平台 key，默认顺序为内置平台在前、插件平台在后 */
const allKeys = computed(() => options.value.map((option) => option.key));

/** 按 key 查平台项 */
const byKey = computed(() => new Map(options.value.map((option) => [option.key, option])));

/** 草稿里显示在切换条的平台 key */
const visibleKeys = ref<string[]>([]);

/** 草稿里被移出切换条的平台 key */
const hiddenKeys = ref<string[]>([]);

const listEl = ref<HTMLElement | null>(null);

watch(open, (val) => {
  if (!val) return;
  visibleKeys.value = resolvePlatformOrder(allKeys.value, settings.platform);
  hiddenKeys.value = allKeys.value.filter((key) => !visibleKeys.value.includes(key));
});

useSortable(listEl, visibleKeys, {
  animation: 150,
  forceFallback: true,
  watchElement: true,
  fallbackClass: "sortable-ghost",
});

/**
 * 平台短名，缺失时退回 key
 * @param key - 平台 key
 * @returns 平台短名
 */
const shortNameOf = (key: string): string => PLATFORM_SHORT_NAME[key] ?? key;

/**
 * 把平台移出切换条，已下载与收藏数据不受影响
 * @param key - 目标平台 key
 */
const hideKey = (key: string): void => {
  visibleKeys.value = visibleKeys.value.filter((item) => item !== key);
  hiddenKeys.value = [...hiddenKeys.value, key];
};

/**
 * 把平台加回切换条，加回后落在末尾
 * @param key - 目标平台 key
 */
const showKey = (key: string): void => {
  hiddenKeys.value = hiddenKeys.value.filter((item) => item !== key);
  visibleKeys.value = [...visibleKeys.value, key];
};

/** 恢复内置平台默认顺序并显示全部平台 */
const handleReset = (): void => {
  visibleKeys.value = [...allKeys.value];
  hiddenKeys.value = [];
};

/** 把草稿写回设置并关闭弹窗 */
const handleConfirm = (): void => {
  settings.platform.order = [...visibleKeys.value];
  settings.platform.hidden = [...hiddenKeys.value];
  open.value = false;
};
</script>

<template>
  <SButton type="primary" variant="secondary" size="small" @click="open = true">
    {{ t("common.configure") }}
  </SButton>
  <SDialog
    v-model:open="open"
    :title="t('settings.platforms.label')"
    :description="t('settings.platforms.orderHint')"
    width="420px"
  >
    <div ref="listEl" class="flex flex-col gap-2.5">
      <SCard
        v-for="(key, idx) in visibleKeys"
        :key="key"
        variant="settings"
        class="flex items-center gap-3 cursor-grab active:cursor-grabbing"
      >
        <span class="w-5 shrink-0 text-center text-xs text-on-surface-variant/60 font-medium">
          {{ idx + 1 }}
        </span>
        <span
          class="flex size-7 shrink-0 items-center justify-center rounded-md bg-on-surface/6 text-[0.65rem] font-medium text-on-surface-variant"
        >
          {{ shortNameOf(key) }}
        </span>
        <div class="flex min-w-0 flex-1 flex-col">
          <span class="truncate text-sm">{{ byKey.get(key)?.title ?? key }}</span>
          <span
            v-if="byKey.get(key)?.pluginName"
            class="truncate text-xs text-on-surface-variant/60"
          >
            {{ t("settings.platforms.pluginSource", { plugin: byKey.get(key)?.pluginName }) }}
          </span>
        </div>
        <SButton
          variant="tertiary"
          :size="26"
          :icon-size="14"
          round
          :title="t('settings.platforms.remove')"
          @click="hideKey(key)"
        >
          <template #icon><IconLucideX /></template>
        </SButton>
        <IconLucideGripVertical class="shrink-0 text-on-surface-variant/40" />
      </SCard>
    </div>

    <div
      v-if="!visibleKeys.length"
      class="flex h-9 items-center justify-center rounded-lg border border-dashed border-on-surface/15 text-xs text-on-surface-variant/50"
    >
      {{ t("settings.platforms.empty") }}
    </div>

    <template v-if="hiddenKeys.length">
      <p class="mt-3 px-0.5 text-sm text-on-surface-variant/70">
        {{ t("settings.platforms.hidden") }}
      </p>
      <div class="flex flex-col gap-2.5">
        <SCard
          v-for="key in hiddenKeys"
          :key="key"
          variant="settings"
          class="flex items-center gap-3 opacity-70"
        >
          <span
            class="flex size-7 shrink-0 items-center justify-center rounded-md bg-on-surface/6 text-[0.65rem] font-medium text-on-surface-variant"
          >
            {{ shortNameOf(key) }}
          </span>
          <div class="flex min-w-0 flex-1 flex-col">
            <span class="truncate text-sm">{{ byKey.get(key)?.title ?? key }}</span>
            <span
              v-if="byKey.get(key)?.pluginName"
              class="truncate text-xs text-on-surface-variant/60"
            >
              {{ t("settings.platforms.pluginSource", { plugin: byKey.get(key)?.pluginName }) }}
            </span>
          </div>
          <SButton
            variant="tertiary"
            :size="26"
            :icon-size="14"
            round
            :title="t('settings.platforms.add')"
            @click="showKey(key)"
          >
            <template #icon><IconLucidePlus /></template>
          </SButton>
        </SCard>
      </div>
    </template>

    <template #footer="{ close }">
      <SButton variant="secondary" @click="handleReset">
        <template #icon><IconLucideRotateCcw /></template>
        {{ t("settings.platforms.restore") }}
      </SButton>
      <SButton variant="secondary" @click="close">{{ t("common.cancel") }}</SButton>
      <SButton type="primary" @click="handleConfirm">{{ t("common.confirm") }}</SButton>
    </template>
  </SDialog>
</template>
