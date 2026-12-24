<script setup lang="ts">
import type { Component } from "vue";
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import SIconSwap from "@/components/ui/SIconSwap.vue";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import type { QualityLevel } from "@/utils/quality";
import { formatTime } from "@/utils/time";
import { useGlobalPlayback } from "@/composables/useGlobalPlayback";
import { useDownload } from "@/composables/useDownload";
import DownloadQualityDialog from "@/components/modals/DownloadQualityDialog.vue";
import { useProgressLyric } from "@/composables/useProgressLyric";
import { useTimeFormat } from "@/composables/useTimeFormat";
import { useToastAnchor } from "@/composables/useToastAnchor";
import { resolvePlayMode } from "@/core/player/playMode";
import { can } from "@/platform/capabilities";
import * as player from "@/core/player";
import {
  createActionBarMenuKey,
  getActionBarIdFromMenuKey,
  layoutActionBar,
  type ActionBarAction,
} from "@/components/player/actionBar";
import IconLucideCaptions from "~icons/lucide/captions";
import IconLucideDownload from "~icons/lucide/download";
import IconLucideMessageCircle from "~icons/lucide/message-circle";
import IconLucideRadio from "~icons/lucide/radio";
import IconMaterialSymbolsFavoriteOutlineRounded from "~icons/material-symbols/favorite-outline-rounded";
import IconMaterialSymbolsFavoriteRounded from "~icons/material-symbols/favorite-rounded";
import {
  getMobileActionPriority,
  getVisibleMobileActions,
  type MobileActionAvailability,
  type MobileActionId,
  type MobileActionState,
} from "./mobileActions";

/** 移动端动作描述符把标识收窄到核心注册表 */
interface MobileActionDescriptor extends ActionBarAction {
  id: MobileActionId;
}

const props = withDefaults(
  defineProps<{
    /** 平台可用性覆盖，false 时隐藏对应核心动作 */
    actionAvailability?: MobileActionAvailability;
    /** 追加动作，与核心动作共用优先级排序和溢出收纳 */
    extraActions?: readonly ActionBarAction[];
  }>(),
  { actionAvailability: () => ({}), extraActions: () => [] },
);

/**
 * 移动端播放页的底部控制条
 *
 * 由 MobileLayout 统一渲染，翻页时保持不移动，歌词页与封面页共用同一套进度与控制器
 * 自上而下三行：进度、播放控制、功能按钮
 */
const status = useStatusStore();
const settings = useSettingsStore();
const { enqueue: enqueueDownload } = useDownload();
const {
  view,
  currentTrack: track,
  togglePlay,
  toggleFavorite: toggleCurrentFavorite,
  downloadCurrent,
} = useGlobalPlayback();
const { t } = useI18n();
const { toggleTimeFormat } = useTimeFormat();
const { snapToNearestLyric } = useProgressLyric();
const { repeatMode, shuffleMode, heartMode, fmMode } = storeToRefs(status);
const { isDesktopLyricOpen } = storeToRefs(settings);

/** 收藏入口是否可见由全局投影的支持状态决定 */
const canFavorite = computed(() => !!track.value && view.value.favorite.supported);
/** 收藏激活态直接读取全局投影，避免与列表底栏各自判断 */
const liked = computed(() => view.value.favorite.active);

/** 播放进度与时间文案统一使用全局投影的钳制结果 */
const timeDisplay = computed<readonly [string, string]>(() => {
  const position = view.value.progress.position ?? 0;
  const duration = view.value.progress.duration ?? 0;
  switch (settings.player.timeFormat) {
    case "remaining-total":
      return [`-${formatTime(duration - position)}`, formatTime(duration)];
    case "current-remaining":
      return [formatTime(position), `-${formatTime(duration - position)}`];
    default:
      return [formatTime(position), formatTime(duration)];
  }
});

/** 合并后的播放模式，决定模式按钮的图标 */
const playMode = computed(() => resolvePlayMode(repeatMode.value, shuffleMode.value));

/** 模式按钮文案：FM 与心动模式说明各自的操作，其余按合并后的播放模式 */
const modeLabel = computed(() => {
  if (fmMode.value) return t("player.fm.dislike");
  if (heartMode.value) return t("player.heartMode.exit");
  return t(`player.playMode.${playMode.value}`);
});

/** 桌面歌词窗口两端都可用，能力缺失时隐藏入口 */
const lyricSupported = can("desktopLyric");

/**
 * 拖动结束后吸附到最近的歌词行再跳转
 * @param value - 滑块给出的目标进度（毫秒）
 */
const onSeekDragEnd = (value: number): void => {
  if (view.value.progress.disabled) return;
  player.seek(snapToNearestLyric(value));
};

/** 通过共享动作切换当前歌曲的喜欢状态 */
const onToggleFavorite = (): void => {
  void toggleCurrentFavorite();
};

/** 切换桌面歌词浮窗，开关状态由主进程广播回流 */
const toggleDesktopLyric = (): void => {
  window.api.window.toggleDesktopLyric().catch(() => {});
};

/** 打开当前歌曲的评论弹窗，队列抽屉由 MobileLayout 根据开关状态渲染 */
const openComments = (): void => {
  if (track.value) status.showComments(track.value);
};

/** 下载入口是否可见由全局投影的来源、平台与设置支持状态决定 */
const canDownload = computed(() => !!track.value && view.value.download.supported);

/** 下载音质弹窗的开关，由下载按钮打开 */
const qualityDialogOpen = ref(false);

/** 下载按钮统一先让用户选音质，设置里的默认音质不再拦截选择 */
const onDownloadClick = (): void => {
  if (!track.value || view.value.download.disabled) return;
  qualityDialogOpen.value = true;
};

/**
 * 弹窗选定音质后入队，空音质表示跟随设置
 * @param quality - 弹窗选中的音质
 */
const onQualitySelect = (quality: QualityLevel | ""): void => {
  const current = track.value;
  if (!current || view.value.download.disabled) return;
  if (quality) {
    void enqueueDownload(current, { quality });
    return;
  }
  void downloadCurrent();
};

/** 私人 FM 模式弹窗的开关，从「更多」菜单触发时也沿用同一状态 */
const fmModeOpen = ref(false);

/** 收藏图标沿用原淡入切换效果，并随喜欢状态读取当前图标 */
const FavoriteActionIcon = defineComponent({
  name: "MobileFavoriteActionIcon",
  setup: () => () =>
    h(
      SIconSwap,
      { active: liked.value },
      {
        on: () => h(IconMaterialSymbolsFavoriteRounded),
        off: () => h(IconMaterialSymbolsFavoriteOutlineRounded),
      },
    ),
});

/** 聚合当前播放状态，供核心动作可见性判断 */
const actionState = computed<MobileActionState>(() => ({
  hasTrack: !!track.value,
  favoriteSupported: canFavorite.value,
  downloadAvailable: canDownload.value,
  desktopLyricSupported: lyricSupported,
  fmMode: fmMode.value,
}));

/** 核心动作最终可见标识，按固定优先级排列 */
const visibleActionIds = computed(() =>
  getVisibleMobileActions(actionState.value, props.actionAvailability),
);

/** 核心功能行动作描述符，隐藏项也保留以便状态恢复后原位出现 */
const coreActions = computed<MobileActionDescriptor[]>(() => {
  const visibleIds = new Set(visibleActionIds.value);
  const favoriteLabel = liked.value ? t("liked.action.remove") : t("liked.action.add");
  return [
    {
      id: "comments",
      priority: getMobileActionPriority("comments"),
      visible: visibleIds.has("comments"),
      label: t("comments.name"),
      title: t("comments.name"),
      ariaLabel: t("comments.name"),
      icon: IconLucideMessageCircle,
      handler: openComments,
    },
    {
      id: "favorite",
      priority: getMobileActionPriority("favorite"),
      visible: visibleIds.has("favorite"),
      label: favoriteLabel,
      title: favoriteLabel,
      ariaLabel: favoriteLabel,
      icon: FavoriteActionIcon,
      active: liked.value,
      disabled: view.value.favorite.disabled,
      activeSurface: false,
      handler: onToggleFavorite,
    },
    {
      id: "download",
      priority: getMobileActionPriority("download"),
      visible: visibleIds.has("download"),
      label: t("download.button"),
      title: t("download.button"),
      ariaLabel: t("download.button"),
      icon: IconLucideDownload,
      active: view.value.download.active,
      disabled: view.value.download.disabled,
      handler: onDownloadClick,
    },
    {
      id: "desktopLyric",
      priority: getMobileActionPriority("desktopLyric"),
      visible: visibleIds.has("desktopLyric"),
      label: t("player.desktopLyric"),
      title: t("player.desktopLyric"),
      ariaLabel: t("player.desktopLyric"),
      icon: IconLucideCaptions,
      active: isDesktopLyricOpen.value,
      inactiveClass: "text-cover/50",
      handler: toggleDesktopLyric,
    },
    {
      id: "fmMode",
      priority: getMobileActionPriority("fmMode"),
      visible: visibleIds.has("fmMode"),
      label: t("player.fm.modeTooltip"),
      title: t("player.fm.modeTooltip"),
      ariaLabel: t("player.fm.modeTooltip"),
      icon: IconLucideRadio,
      active: fmModeOpen.value,
      inactiveClass: "text-cover/50",
      handler: () => {
        fmModeOpen.value = true;
      },
    },
  ];
});

/** 核心动作与调用方追加动作的完整列表 */
const allActions = computed<ActionBarAction[]>(() =>
  [...coreActions.value, ...props.extraActions].map((action) => ({
    ...action,
    icon: markRaw(toRaw(action.icon)),
  })),
);

/** 底部功能行布局：最多直显五个普通动作，其余可见动作全部收进「更多」 */
const actionLayout = computed(() => layoutActionBar(allActions.value));

/**
 * 为菜单动作图标叠加激活圆点，同时保留原图标
 * @param icon - 动作原图标
 * @returns 带激活标记的图标组件
 */
const withActiveIndicator = (icon: Component): Component =>
  defineComponent({
    name: "MobileActionActiveIcon",
    setup: () => () =>
      h("span", { class: "relative inline-flex items-center justify-center" }, [
        h(icon, { class: "size-full" }),
        h("span", {
          class: "absolute -right-0.5 -top-0.5 size-1 rounded-full bg-current",
          "aria-hidden": "true",
          "data-action-active-indicator": "",
        }),
      ]),
  });

/** 溢出动作转成「更多」菜单项，保持原图标、文案和禁用态 */
const overflowMenuItems = computed<DropdownMenuItem[]>(() =>
  actionLayout.value.overflow.map((action) => ({
    key: createActionBarMenuKey(action.id),
    label: action.label,
    icon: action.active ? withActiveIndicator(action.icon) : action.icon,
    disabled: action.disabled,
  })),
);

/**
 * 执行从「更多」菜单选择的溢出动作
 * @param key - 菜单回传键
 */
const onToolbarExtraSelect = (key: string): void => {
  const id = getActionBarIdFromMenuKey(key);
  if (!id) return;
  const action = allActions.value.find((item) => item.id === id);
  if (!action || !action.visible || action.disabled) return;
  action.handler();
};

/** 进度条上沿交给全局提示，播放页的提示落在进度条上方而不是盖住控制按钮 */
const progressAnchorRef = shallowRef<HTMLElement | null>(null);
useToastAnchor(progressAnchorRef);
</script>

<template>
  <div
    class="relative z-20 flex shrink-0 flex-col gap-1 px-5 pb-[calc(env(safe-area-inset-bottom)+0.875rem)] pt-1"
    :data-playback-identity="view.identity"
    :data-quality="view.quality.value"
    :data-lyric-shown="String(view.lyric.shown)"
  >
    <div
      ref="progressAnchorRef"
      class="flex w-full items-center gap-2"
      data-mobile-progress
      data-pager-ignore
    >
      <span
        class="w-9 shrink-0 text-center text-[0.6875rem] tabular-nums text-cover/50"
        @click="toggleTimeFormat"
      >
        {{ timeDisplay[0] }}
      </span>
      <SSlider
        :model-value="view.progress.position ?? 0"
        :min="0"
        :max="view.progress.duration ?? 0"
        :step="100"
        :always-show-thumb="false"
        :disabled="view.progress.disabled"
        cover
        class="flex-1 touch-none"
        @drag-end="onSeekDragEnd"
      />
      <span
        class="w-9 shrink-0 text-center text-[0.6875rem] tabular-nums text-cover/50"
        @click="toggleTimeFormat"
      >
        {{ timeDisplay[1] }}
      </span>
    </div>

    <div
      class="grid min-h-16 w-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center"
      data-mobile-controls
      data-pager-ignore
    >
      <div class="flex items-center justify-self-start">
        <SButton
          :type="fmMode ? 'default' : 'cover'"
          variant="ghost"
          circle
          :size="44"
          :disabled="fmMode"
          :title="modeLabel"
          :aria-label="modeLabel"
          @click="
            fmMode
              ? player.dislikeFmTrack()
              : heartMode
                ? player.exitHeartMode()
                : player.cyclePlayMode()
          "
        >
          <template #icon>
            <IconLucideHeartOff v-if="fmMode" />
            <IconSpHeartMode v-else-if="heartMode" />
            <IconLucideShuffle v-else-if="playMode === 'shuffle'" />
            <IconLucideRepeat1 v-else-if="playMode === 'one'" />
            <IconLucideRepeat v-else />
          </template>
        </SButton>
      </div>
      <div class="flex items-center gap-3 justify-self-center" data-mobile-playback>
        <SButton
          data-mobile-prev
          class="will-change-transform"
          type="primary"
          variant="ghost"
          circle
          ripple
          :size="48"
          :disabled="!track || fmMode"
          @click="player.prevTrack()"
        >
          <template #icon><IconLucideSkipBack /></template>
        </SButton>
        <SButton
          data-mobile-play
          type="primary"
          variant="secondary"
          circle
          ripple
          class="mx-1 will-change-transform"
          :size="56"
          :loading="view.playToggle.loading"
          :disabled="view.playToggle.disabled"
          :data-playing="String(view.playToggle.playing)"
          :data-loading="String(view.playToggle.loading)"
          @click="togglePlay()"
        >
          <template #icon>
            <SIconSwap :active="view.playToggle.playing">
              <template #on><IconLucidePause /></template>
              <template #off><IconLucidePlay /></template>
            </SIconSwap>
          </template>
        </SButton>
        <SButton
          data-mobile-next
          class="will-change-transform"
          type="primary"
          variant="ghost"
          circle
          ripple
          :size="48"
          :disabled="!track"
          @click="player.nextTrack()"
        >
          <template #icon><IconLucideSkipForward /></template>
        </SButton>
      </div>
      <div class="flex items-center justify-self-end">
        <SButton
          type="cover"
          :variant="status.fullQueueOpen ? 'tertiary' : 'ghost'"
          circle
          :size="44"
          :class="status.fullQueueOpen ? undefined : 'text-cover/50'"
          :title="t('playlist.title')"
          :aria-label="t('playlist.title')"
          @click="status.fullQueueOpen = !status.fullQueueOpen"
        >
          <template #icon><IconLucideListMusic /></template>
        </SButton>
      </div>
    </div>

    <!--
      功能行：所有入口都是本行的直接 flex 子项（Toolbar 用 spread 摊平），
      space-between 让相邻间距恒等、首个贴左、末个贴右，数量变化时自动重排；
      gap-x-2 只是间距下限，多出的空间仍由 space-between 均分；
      直显上限配合始终存在的「更多」保证单行最多六个按钮
    -->
    <div
      class="flex min-h-12 w-full items-center justify-between gap-x-2"
      data-mobile-actions
      data-pager-ignore
    >
      <SButton
        v-for="action in actionLayout.direct"
        :key="action.id"
        :data-mobile-action="action.id"
        type="cover"
        :variant="action.active && action.activeSurface !== false ? 'tertiary' : 'ghost'"
        circle
        :size="40"
        :class="action.active ? undefined : action.inactiveClass"
        :title="action.title"
        :aria-label="action.ariaLabel"
        :disabled="action.disabled"
        @click="action.handler"
      >
        <template #icon><component :is="action.icon" /></template>
      </SButton>
      <Toolbar
        cover
        compact
        spread
        :size="40"
        :show-queue="false"
        :show-fm-button="false"
        :extra-items="overflowMenuItems"
        @extra-select="onToolbarExtraSelect"
      />
    </div>

    <FmModeDialog v-model:open="fmModeOpen" />
    <DownloadQualityDialog
      v-model:open="qualityDialogOpen"
      :track="track"
      @select="onQualitySelect"
    />
  </div>
</template>
