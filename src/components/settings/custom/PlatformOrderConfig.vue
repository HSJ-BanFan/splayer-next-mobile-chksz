<script setup lang="ts">
import { dialog } from "@/composables/useDialog";
import { useSearchPlatforms } from "@/composables/useSearchPlatforms";
import { useSettingsStore } from "@/stores/settings";
import type { PlatformPrefs } from "@/types/settings";
import { DEFAULT_PLATFORM_PREFS } from "@/types/settings";
import {
  hidePlatform,
  movePlatform,
  resolvePlatformOrder,
  showPlatform,
} from "@/utils/platformOrder";

defineOptions({ name: "PlatformOrderConfig", inheritAttrs: false });

const { t } = useI18n();
const settings = useSettingsStore();
const { options } = useSearchPlatforms();

/** 全部平台 key，默认顺序为内置平台在前、插件平台在后 */
const allKeys = computed(() => options.value.map((option) => option.key));

/** 可见平台 key，按用户排序偏好排列 */
const visibleKeys = computed(() => resolvePlatformOrder(allKeys.value, settings.platform));

/** 可见平台项 */
const visibleOptions = computed(() => {
  const byKey = new Map(options.value.map((option) => [option.key, option]));
  return visibleKeys.value.flatMap((key) => {
    const option = byKey.get(key);
    return option ? [option] : [];
  });
});

/** 被移出切换条的平台项 */
const hiddenOptions = computed(() => {
  const visible = new Set(visibleKeys.value);
  return options.value.filter((option) => !visible.has(option.key));
});

/**
 * 写入新的排序与删除偏好
 * @param next - 新偏好
 */
const applyPrefs = (next: PlatformPrefs): void => {
  settings.platform.order = [...next.order];
  settings.platform.hidden = [...next.hidden];
};

/**
 * 在可见顺序中移动平台
 * @param key - 目标平台 key
 * @param offset - -1 上移，1 下移
 */
const move = (key: string, offset: -1 | 1): void => {
  settings.platform.order = movePlatform(visibleKeys.value, key, offset);
};

/**
 * 把平台移出切换条，已下载与收藏数据不受影响
 * @param key - 目标平台 key
 */
const remove = (key: string): void => {
  applyPrefs(hidePlatform(settings.platform, visibleKeys.value, key));
};

/**
 * 把平台加回切换条，加回后落在末尾
 * @param key - 目标平台 key
 */
const add = (key: string): void => {
  applyPrefs(showPlatform(settings.platform, key));
};

/** 恢复内置平台默认顺序并显示全部平台 */
const restore = async (): Promise<void> => {
  const confirmed = await dialog.confirm({
    title: t("settings.platforms.confirmTitle"),
    description: t("settings.platforms.confirmContent"),
    type: "warning",
    confirmText: t("settings.platforms.restore"),
  });
  if (!confirmed) return;
  applyPrefs(DEFAULT_PLATFORM_PREFS);
};
</script>

<template>
  <div class="flex flex-col gap-2.5" v-bind="$attrs">
    <p class="px-0.5 text-sm text-on-surface-variant/70">
      {{ t("settings.platforms.description") }}
    </p>

    <div v-if="visibleOptions.length" class="flex flex-col gap-1.5">
      <div
        v-for="(option, index) in visibleOptions"
        :key="option.key"
        class="flex items-center gap-3 rounded-xl bg-on-surface/4 px-2.5 py-1.5"
      >
        <span
          class="flex size-7 shrink-0 items-center justify-center rounded-md bg-on-surface/6 text-[0.65rem] font-medium text-on-surface-variant"
        >
          {{ option.label }}
        </span>
        <div class="flex min-w-0 flex-1 flex-col">
          <span class="truncate text-sm">{{ option.title }}</span>
          <span v-if="option.pluginName" class="truncate text-xs text-on-surface-variant/60">
            {{ t("settings.platforms.pluginSource", { plugin: option.pluginName }) }}
          </span>
        </div>
        <div class="flex shrink-0 items-center">
          <SButton
            variant="tertiary"
            :size="26"
            :icon-size="14"
            round
            :disabled="index === 0"
            :title="t('settings.platforms.moveUp')"
            @click="move(option.key, -1)"
          >
            <template #icon><IconLucideChevronUp /></template>
          </SButton>
          <SButton
            variant="tertiary"
            :size="26"
            :icon-size="14"
            round
            :disabled="index === visibleOptions.length - 1"
            :title="t('settings.platforms.moveDown')"
            @click="move(option.key, 1)"
          >
            <template #icon><IconLucideChevronDown /></template>
          </SButton>
          <SButton
            variant="tertiary"
            :size="26"
            :icon-size="14"
            round
            :title="t('settings.platforms.remove')"
            @click="remove(option.key)"
          >
            <template #icon><IconLucideX /></template>
          </SButton>
        </div>
      </div>
    </div>

    <div
      v-else
      class="flex h-9 items-center justify-center rounded-lg border border-dashed border-on-surface/15 text-xs text-on-surface-variant/50"
    >
      {{ t("settings.platforms.empty") }}
    </div>

    <template v-if="hiddenOptions.length">
      <p class="px-0.5 text-sm text-on-surface-variant/70">{{ t("settings.platforms.hidden") }}</p>
      <div
        v-for="option in hiddenOptions"
        :key="option.key"
        class="flex items-center gap-3 rounded-xl bg-on-surface/4 px-2.5 py-1.5 opacity-70"
      >
        <span
          class="flex size-7 shrink-0 items-center justify-center rounded-md bg-on-surface/6 text-[0.65rem] font-medium text-on-surface-variant"
        >
          {{ option.label }}
        </span>
        <div class="flex min-w-0 flex-1 flex-col">
          <span class="truncate text-sm">{{ option.title }}</span>
          <span v-if="option.pluginName" class="truncate text-xs text-on-surface-variant/60">
            {{ t("settings.platforms.pluginSource", { plugin: option.pluginName }) }}
          </span>
        </div>
        <SButton
          variant="tertiary"
          :size="26"
          :icon-size="14"
          round
          :title="t('settings.platforms.add')"
          @click="add(option.key)"
        >
          <template #icon><IconLucidePlus /></template>
        </SButton>
      </div>
    </template>

    <div class="flex justify-end">
      <SButton variant="secondary" size="small" @click="restore">
        <template #icon><IconLucideRotateCcw /></template>
        {{ t("settings.platforms.restore") }}
      </SButton>
    </div>
  </div>
</template>
