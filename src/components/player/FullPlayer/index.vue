<script setup lang="ts">
import type { Component } from "vue";
import type { PlayerLayout } from "@/types/settings";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useImmersiveMode } from "@/composables/useImmersiveMode";
import { useResponsiveLayout } from "@/composables/useResponsiveLayout";
import { playerTransitionActive, switchPlayerLayout } from "@/services/playerTransition";
import { fullPlayerContextKey } from "./context";
import ClassicLayout from "./layouts/standard/ClassicLayout.vue";
import FullCoverLayout from "./layouts/standard/FullCoverLayout.vue";
import FullLyricLayout from "./layouts/standard/FullLyricLayout.vue";
import AppleLayout from "./layouts/apple/AppleLayout.vue";
import MobileLayout from "./layouts/mobile/MobileLayout.vue";

/** 布局设置与布局组件的对应关系 */
const LAYOUTS: Record<PlayerLayout, Component> = {
  classic: ClassicLayout,
  fullCover: FullCoverLayout,
  fullLyric: FullLyricLayout,
  apple: AppleLayout,
};

const status = useStatusStore();
const settings = useSettingsStore();
const { isPlaying, isPlayerExpanded } = storeToRefs(status);

const lyricMounted = ref(false);
const lyricReady = ref(false);
const contentPrepared = ref(false);
const playerVisible = ref(false);
const visualizerMounted = ref(false);
let visualizerIdle = 0;
const visibility = useDocumentVisibility();

const contentActive = computed(
  () => isPlayerExpanded.value && contentPrepared.value && visibility.value === "visible",
);

/** 实际渲染的布局，与设置解耦以便在切换前截取旧快照 */
const layout = ref(settings.player.layout);
watch(
  () => settings.player.layout,
  (value) => switchPlayerLayout(() => (layout.value = value)),
  { flush: "sync" },
);

/** 歌词首帧就绪后在空闲时段创建可视化，避免布局测量与 WebGL 初始化争抢一帧 */
const scheduleVisualizers = (): void => {
  if (
    visualizerIdle ||
    visualizerMounted.value ||
    playerTransitionActive.value ||
    !isPlayerExpanded.value ||
    visibility.value !== "visible"
  ) {
    return;
  }
  visualizerIdle = requestIdleCallback(
    () => {
      visualizerIdle = 0;
      if (
        isPlayerExpanded.value &&
        !playerTransitionActive.value &&
        visibility.value === "visible"
      ) {
        visualizerMounted.value = true;
      }
    },
    { timeout: 500 },
  );
};

/** 歌词完成首次布局后安排可视化初始化 */
const onLyricReady = (): void => {
  if (!isPlayerExpanded.value) return;
  lyricReady.value = true;
  scheduleVisualizers();
};

watch(visibility, (value) => {
  if (value === "visible" && lyricReady.value) scheduleVisualizers();
});

/** 每次展开只初始化一次歌词，复用已挂载内容处理快速收起再展开 */
const preparePlayerContent = (): void => {
  if (contentPrepared.value) return;
  contentPrepared.value = true;
  lyricMounted.value = true;
  nextTick(() => {
    if (isPlayerExpanded.value && lyricReady.value) scheduleVisualizers();
  });
};

/** 展开前仅显示静态背景与封面 */
const onBeforeEnter = (): void => {
  cancelDragFrame();
  clearSettleTimer();
  dragOffset.value = 0;
  dragActive.value = false;
  dragSettling.value = false;
  dragClosing.value = false;
  playerVisible.value = true;
  contentPrepared.value = false;
};

/** 普通过渡完成后准备内容，共享过渡由快照结束驱动 */
const onAfterEnter = (): void => {
  if (!isPlayerExpanded.value || playerTransitionActive.value) return;
  preparePlayerContent();
};

watch(
  playerTransitionActive,
  (active, previous, onCleanup) => {
    if (active || !previous || !isPlayerExpanded.value) return;
    // 动画结束后再加载歌词引擎，避免解析抢占动画帧
    const idle = requestIdleCallback(
      () => {
        if (!playerTransitionActive.value && isPlayerExpanded.value) preparePlayerContent();
      },
      { timeout: 300 },
    );
    onCleanup(() => cancelIdleCallback(idle));
  },
  { immediate: true },
);

/** 收起动画期间钉在面板上的安全区取值 */
const frozenInsetStyle = ref<Record<string, string> | null>(null);

/**
 * 读取根元素上当前生效的安全区变量
 * @param name - CSS 变量名
 * @returns 变量取值，未设置时按 0 处理
 */
const readSafeAreaVar = (name: string): string => {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || "0px";
};

/** 收起前取消可视化初始化，歌词随 contentActive 冻结 */
const onBeforeLeave = (): void => {
  cancelIdleCallback(visualizerIdle);
  visualizerIdle = 0;
  cancelDragFrame();
  clearSettleTimer();
  // 收起瞬间原生会恢复系统栏，根上的 --safe-top/--safe-bottom 从 0 跳回真实高度；
  // 把收起前的取值钉在面板上，顶栏内边距与两个页面的占位在整段动画里保持不动
  frozenInsetStyle.value = {
    "--safe-top": readSafeAreaVar("--safe-top"),
    "--safe-bottom": readSafeAreaVar("--safe-bottom"),
  };
};

/** 收起结束后卸载歌词与可视化，并放开安全区与手势位移 */
const onAfterLeave = (): void => {
  playerVisible.value = false;
  lyricMounted.value = false;
  lyricReady.value = false;
  visualizerMounted.value = false;
  frozenInsetStyle.value = null;
  dragOffset.value = 0;
  dragSettling.value = false;
  dragClosing.value = false;
};

onBeforeUnmount(() => {
  cancelIdleCallback(visualizerIdle);
  cancelDragFrame();
  clearSettleTimer();
});

const { immersive, onPlayerMouseEnter, onPlayerMouseLeave, onMainMove, onBarEnter, onBarLeave } =
  useImmersiveMode(isPlayerExpanded);

const { isCompact } = useResponsiveLayout();

/** 窄屏统一使用双页移动端布局，桌面四种布局保持原有选择 */
const activeLayout = computed(() => (isCompact.value ? MobileLayout : LAYOUTS[layout.value]));

/** 手指下移超过该距离即关闭全屏页 */
const DRAG_CLOSE_DISTANCE = 96;
/** 手指移动速度超过该阈值（px/ms）即关闭全屏页 */
const DRAG_CLOSE_VELOCITY = 0.6;
/** 只有从面板顶部该高度内起手才判定为下滑关闭，避免打断歌词滚动 */
const DRAG_START_ZONE = 96;

/** 未达关闭阈值时面板滑回原位的时长，需与内联过渡保持一致 */
const DRAG_SETTLE_MS = 220;
/** 松手后滑出屏幕的时长，需与离场过渡的 duration-500 保持一致 */
const DRAG_CLOSE_MS = 500;

const dragOffset = ref(0);
const dragActive = ref(false);
/** 回弹中：必须保留内联过渡，否则清空样式会让面板瞬跳回原位 */
const dragSettling = ref(false);
/** 滑出屏幕中：位移改由内联过渡驱动，离场类会被内联 transform 盖住 */
const dragClosing = ref(false);
let dragStartY = 0;
let dragStartAt = 0;
/** 最新手指位置，touchmove 只记录，位移在下一帧统一提交 */
let pendingY = 0;
let dragFrame = 0;
let settleTimer: ReturnType<typeof setTimeout> | undefined;

/** 面板拖动样式，只在紧凑布局的手势与离场过程中生效 */
const panelStyle = computed<Record<string, string> | undefined>(() => {
  if (!isCompact.value || (!dragActive.value && !dragSettling.value && !dragClosing.value)) {
    return undefined;
  }
  if (dragClosing.value) {
    // 从松手时的位移接着滑出，不换手给离场类，避免中间有一帧跳回原位
    return {
      transform: "translate3d(0, 100%, 0)",
      willChange: "transform",
      transition: `transform ${DRAG_CLOSE_MS}ms cubic-bezier(0.7, 0, 0.3, 1)`,
    };
  }
  return {
    transform: `translate3d(0, ${dragOffset.value}px, 0)`,
    // 单次手势内只提升一次图层，位移全程走合成层，不触碰布局属性
    willChange: "transform",
    transition: dragActive.value
      ? "none"
      : `transform ${DRAG_SETTLE_MS}ms cubic-bezier(0.22, 0.61, 0.36, 1)`,
  };
});

/** 把最新手指位置提交成一次位移，一帧只写一次响应式状态 */
const commitDragOffset = (): void => {
  dragFrame = 0;
  const delta = pendingY - dragStartY;
  dragOffset.value = delta > 0 ? delta : 0;
};

/** 取消尚未执行的手势帧 */
const cancelDragFrame = (): void => {
  if (!dragFrame) return;
  cancelAnimationFrame(dragFrame);
  dragFrame = 0;
};

/** 清除回弹结束计时 */
const clearSettleTimer = (): void => {
  if (settleTimer === undefined) return;
  clearTimeout(settleTimer);
  settleTimer = undefined;
};

/**
 * 开始下滑手势，只响应面板顶部区域
 * @param event - 原生触摸事件
 */
const onDragStart = (event: TouchEvent): void => {
  if (!isCompact.value || !isPlayerExpanded.value || event.touches.length !== 1) return;
  const touch = event.touches[0];
  if (touch.clientY > DRAG_START_ZONE) return;
  cancelDragFrame();
  clearSettleTimer();
  dragSettling.value = false;
  dragClosing.value = false;
  dragOffset.value = 0;
  dragStartY = touch.clientY;
  pendingY = touch.clientY;
  dragStartAt = Date.now();
  dragActive.value = true;
};

/**
 * 跟随手指下移，只记录位置，位移交给下一帧统一提交
 * @param event - 原生触摸事件
 */
const onDragMove = (event: TouchEvent): void => {
  if (!dragActive.value || event.touches.length !== 1) return;
  pendingY = event.touches[0].clientY;
  if (dragFrame) return;
  dragFrame = requestAnimationFrame(commitDragOffset);
};

/** 结束手势，位移或速度达标则收起全屏页，否则滑回原位 */
const onDragEnd = (): void => {
  if (!dragActive.value) return;
  cancelDragFrame();
  // 松手前的最后一段位移可能还没进帧，这里直接补算，距离与速度都不会少算
  const delta = pendingY - dragStartY;
  const distance = delta > 0 ? delta : 0;
  const velocity = distance / Math.max(Date.now() - dragStartAt, 1);
  dragActive.value = false;
  if (distance > DRAG_CLOSE_DISTANCE || velocity > DRAG_CLOSE_VELOCITY) {
    // 保留当前位移继续滑出屏幕，清空内联位移会让面板先跳回原位再开始离场
    dragSettling.value = false;
    dragClosing.value = true;
    status.isPlayerExpanded = false;
    return;
  }
  if (dragOffset.value === 0) return;
  dragSettling.value = true;
  dragOffset.value = 0;
  clearSettleTimer();
  settleTimer = setTimeout(() => {
    settleTimer = undefined;
    dragSettling.value = false;
  }, DRAG_SETTLE_MS + 40);
};

provide(fullPlayerContextKey, {
  immersive,
  playerVisible,
  lyricMounted,
  contentActive,
  onLyricReady,
  onBarEnter,
  onBarLeave,
});
</script>

<template>
  <Teleport to="body">
    <Transition
      appear
      :css="!playerTransitionActive"
      enter-active-class="transition-transform duration-500 ease-[cubic-bezier(0.7,0,0.3,1)]"
      leave-active-class="transition-transform duration-500 ease-[cubic-bezier(0.7,0,0.3,1)]"
      enter-from-class="translate-y-full"
      leave-to-class="translate-y-full"
      @after-enter="onAfterEnter"
      @before-enter="onBeforeEnter"
      @before-leave="onBeforeLeave"
      @after-leave="onAfterLeave"
    >
      <div
        v-show="isPlayerExpanded"
        class="player-panel fixed inset-0 z-200 overflow-hidden text-cover"
        :class="immersive ? 'cursor-none [&_*]:!cursor-none' : ''"
        :style="[frozenInsetStyle, panelStyle]"
        style="--lp-color: rgb(var(--s-cover))"
        @mouseenter="onPlayerMouseEnter"
        @mousemove="onMainMove"
        @mouseleave="onPlayerMouseLeave"
        @touchstart="onDragStart"
        @touchmove="onDragMove"
        @touchend="onDragEnd"
        @touchcancel="onDragEnd"
      >
        <PlayerBackground :visible="playerVisible" :active="visualizerMounted" />
        <BottomSpectrum
          v-if="isPlayerExpanded && visualizerMounted && settings.player.enableSpectrum"
          :show="isPlaying && immersive"
        />
        <component :is="activeLayout" />
      </div>
    </Transition>
  </Teleport>
</template>
