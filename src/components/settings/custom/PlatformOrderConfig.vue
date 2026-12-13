<script setup lang="ts">
import { PLATFORM_SHORT_NAME } from "@shared/types/platform";
import { useSortable } from "@vueuse/integrations/useSortable";
import { useSearchPlatforms } from "@/composables/useSearchPlatforms";
import { useSettingsStore } from "@/stores/settings";
import { resolvePlatformOrder } from "@/utils/platformOrder";
import { sortableOptions } from "@/utils/sortable";
import IconLucideGripVertical from "~icons/lucide/grip-vertical";
import IconLucideRotateCcw from "~icons/lucide/rotate-ccw";

defineOptions({ name: "PlatformOrderConfig", inheritAttrs: false });

const { t } = useI18n();
const settings = useSettingsStore();
const { options } = useSearchPlatforms();

/** 全部平台 key，默认顺序为内置平台在前、插件平台在后 */
const allKeys = computed(() => options.value.map((option) => option.key));

/** 按 key 查平台项 */
const byKey = computed(() => new Map(options.value.map((option) => [option.key, option])));

/** 显示在切换条的平台 key，拖动时由 Sortable 改写 */
const visibleKeys = ref<string[]>([]);

/** 被移出切换条的平台 key */
const hiddenKeys = ref<string[]>([]);

const listEl = ref<HTMLElement | null>(null);

/** 把本地列表写回设置，直接生效，不再经过确认弹窗 */
const commit = (): void => {
  settings.platform.order = [...visibleKeys.value];
  settings.platform.hidden = [...hiddenKeys.value];
};

/** 按当前设置重算两份列表，插件增删后也能跟上 */
const syncFromSettings = (): void => {
  const next = resolvePlatformOrder(allKeys.value, settings.platform);
  visibleKeys.value = next;
  hiddenKeys.value = allKeys.value.filter((key) => !next.includes(key));
};

watch([allKeys, () => settings.platform.order, () => settings.platform.hidden], syncFromSettings, {
  immediate: true,
  deep: true,
});

useSortable(
  listEl,
  visibleKeys,
  sortableOptions({
    watchElement: true,
    onEnd: commit,
  }),
);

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
  commit();
};

/**
 * 把平台加回切换条，加回后落在末尾
 * @param key - 目标平台 key
 */
const showKey = (key: string): void => {
  hiddenKeys.value = hiddenKeys.value.filter((item) => item !== key);
  visibleKeys.value = [...visibleKeys.value, key];
  commit();
};

/** 恢复内置平台默认顺序并显示全部平台 */
const restoreDefaults = (): void => {
  visibleKeys.value = [...allKeys.value];
  hiddenKeys.value = [];
  commit();
};
</script>

<template>
  <div
    class="flex flex-col gap-3 rounded-xl border border-solid border-outline-variant/15 bg-surface-panel px-4 py-3.5 lt-md:px-3"
  >
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0 flex-1">
        <div class="text-base">{{ t("settings.platforms.label") }}</div>
        <div class="mt-0.5 text-sm text-on-surface-variant/70 break-words">
          {{ t("settings.platforms.orderHint") }}
        </div>
      </div>
      <SButton class="shrink-0" variant="secondary" size="small" @click="restoreDefaults">
        <template #icon><IconLucideRotateCcw /></template>
        {{ t("settings.platforms.restore") }}
      </SButton>
    </div>

    <div ref="listEl" class="flex flex-col gap-2">
      <div
        v-for="(key, idx) in visibleKeys"
        :key="key"
        class="flex items-center gap-3 rounded-lg bg-on-surface/4 px-3 py-2.5 cursor-grab active:cursor-grabbing"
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
      </div>
    </div>

    <div
      v-if="!visibleKeys.length"
      class="flex h-9 items-center justify-center rounded-lg border border-dashed border-on-surface/15 text-xs text-on-surface-variant/50"
    >
      {{ t("settings.platforms.empty") }}
    </div>

    <div
      v-if="hiddenKeys.length"
      class="flex flex-col gap-2 border-t border-t-solid border-t-outline-variant/10 pt-3"
    >
      <p class="px-0.5 text-sm text-on-surface-variant/70">
        {{ t("settings.platforms.hidden") }}
      </p>
      <div
        v-for="key in hiddenKeys"
        :key="key"
        class="flex items-center gap-3 rounded-lg px-3 py-2.5 opacity-70"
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
      </div>
    </div>

    <div class="text-xs leading-relaxed text-on-surface-variant/60">
      {{ t("settings.platforms.description") }}
    </div>
  </div>
</template>
