<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useUpdateStore } from "@/stores/update";
import { useOrpheusProtocol } from "@/composables/useOrpheusProtocol";
import { useExternalFileHandler } from "@/composables/useExternalFileHandler";
import { useResponsiveLayout } from "@/composables/useResponsiveLayout";
import { useRouteScrollMemory } from "@/composables/useRouteScrollMemory";
import { coverTransitionActive, installCoverTransitions } from "@/services/coverTransition";
import {
  fullPlayerReady,
  playerTransitionActive,
  cancelPlayerTransition,
} from "@/services/playerTransition";

const route = useRoute();
const router = useRouter();
const status = useStatusStore();
const settings = useSettingsStore();
const update = useUpdateStore();
const { sidebarCollapsed, isCompact } = useResponsiveLayout();

/** 窄屏抽屉侧栏开关 */
const sidebarOpen = ref(false);

// 路由变化后收起抽屉，避免抽屉盖住新页面
watch(
  () => route.fullPath,
  () => {
    sidebarOpen.value = false;
  },
);

// 接入 orpheus 协议唤起与外部音频文件播放
useOrpheusProtocol();
useExternalFileHandler();
// 应用回到前台或窗口重新获得焦点时按节流间隔静默检查更新
useEventListener(document, "visibilitychange", () => update.checkOnResume());
useEventListener(window, "focus", () => update.checkOnResume());

/** 有歌曲信息时显示播放条 */
const showPlayerBar = computed(() => !!useMediaStore().track);
const { isPlayerExpanded } = storeToRefs(status);

/** 播放页展开状态同步与懒加载 */
const FullPlayer = defineAsyncComponent(() => import("@/components/player/FullPlayer/index.vue"));
const fullPlayerLoaded = ref(isPlayerExpanded.value);
watch(
  isPlayerExpanded,
  (expanded) => {
    if (expanded) fullPlayerLoaded.value = true;
    window.api.window.setPlayerExpanded(expanded);
  },
  { immediate: true },
);

const { appearance } = settings;

/** 路由切换动效 */
const routeTransitionName = computed(() => {
  const transition = appearance.routeTransition;
  return transition === "none" ? "" : `route-${transition}`;
});

/** 详情按路径和服务器隔离实例，列表沿用父路由缓存 */
const routeKey = computed(() => {
  const hasParam = route.matched.some((m) => m.path.includes(":"));
  return hasParam
    ? `${route.path}:${route.query.serverId ?? ""}`
    : (route.matched[1]?.path ?? route.path);
});

/** 需要受控缓存的页面组件白名单 */
const cachedViews = [
  "Home",
  "Library",
  "Liked",
  "History",
  "Download",
  "Daily",
  "Favorites",
  "Cloud",
  "LocalList",
  "Folders",
  "SearchPage",
  "Artist",
  "Stats",
  "StreamingIndex",
];

const mainContainerRef = shallowRef<HTMLElement | null>(null);
const { getSavedScrollTop, saveScrollTop } = useRouteScrollMemory("layout");

// 路由离开前记录滚动位置
watch(
  () => route.fullPath,
  (_newPath, oldPath) => {
    if (oldPath && mainContainerRef.value) {
      saveScrollTop(oldPath, mainContainerRef.value.scrollTop);
    }
  },
);

/** 在页面入场前恢复主内容区滚动位置 */
const restoreMainScroll = (): void => {
  if (!mainContainerRef.value) return;
  mainContainerRef.value.scrollTop = getSavedScrollTop(route.fullPath);
};

let disposeCoverTransitions: (() => void) | undefined;
watch(
  () => appearance.seamlessTransition && !settings.reducedMotion,
  (enabled) => {
    if (!enabled) cancelPlayerTransition();
    disposeCoverTransitions?.();
    disposeCoverTransitions = enabled
      ? installCoverTransitions(router, () => mainContainerRef.value, restoreMainScroll)
      : undefined;
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  window.api.window.setPlayerExpanded(false);
  disposeCoverTransitions?.();
  cancelPlayerTransition();
  fullPlayerReady.value = false;
});

/** 侧边栏样式 */
const sidebarClass = computed(() => {
  const classes: string[] = [];
  if (appearance.layoutMode === "floating") {
    classes.push("ml-3 mt-3 mb-3 rounded-xl border border-solid border-primary/10");
  } else {
    classes.push("border-r border-r-solid border-r-primary/10");
    if (showPlayerBar.value && appearance.layoutMode === "default") classes.push("mb-20");
  }
  return classes.join(" ");
});

/** 主界面底部边距，跟随播放条安全区留白 */
const mainMarginClass = computed(() => {
  if (!showPlayerBar.value || appearance.layoutMode === "floating") return "";
  // 窄屏播放条固定64px，桌面为 80px
  return isCompact.value
    ? "mb-[calc(4rem+var(--safe-bottom))]"
    : "mb-[calc(5rem+var(--safe-bottom))]";
});

/** 外层播放条样式 */
const playerBarWrapperClass = computed(() => {
  const base =
    "fixed bottom-0 z-50 transition-[left] duration-300 pointer-events-none pb-[var(--safe-bottom)]";
  const collapsed = sidebarCollapsed.value;
  // 窄屏侧栏为抽屉，播放条铺满宽度
  if (isCompact.value) return `${base} left-0 right-0 bg-surface-panel`;
  switch (appearance.layoutMode) {
    case "sidebar-full":
      return `${base} ${collapsed ? "left-16" : "left-60"} right-0 bg-surface-panel`;
    case "floating":
      return `${base} ${collapsed ? "left-[76px]" : "left-[252px]"} right-0 px-4 pb-6`;
    default:
      return `${base} left-0 right-0 bg-surface-panel`;
  }
});

/** 内层播放条样式 */
const playerBarInnerClass = computed(() => {
  // 禁用底部播放栏交互
  const base = isPlayerExpanded.value ? "pointer-events-none" : "pointer-events-auto";
  // 窄屏极简播放条固定64px 高度
  if (isCompact.value) return `${base} h-16`;
  switch (appearance.layoutMode) {
    case "floating":
      return `${base} mx-auto max-w-4xl glass-panel rounded-full shadow-xl border border-solid border-primary/10`;
    default:
      return `${base} h-20 bg-surface-panel border-t border-t-solid border-t-primary/10`;
  }
});
</script>

<template>
  <!-- 主界面-->
  <div
    class="player-shell h-dvh flex overflow-hidden bg-app pt-[var(--safe-top)] text-on-surface transition-[transform,opacity] duration-360 ease-[cubic-bezier(0.25,1,0.35,1)] origin-center"
    :style="playerTransitionActive ? { transition: 'none' } : undefined"
    :class="isPlayerExpanded && fullPlayerReady ? 'scale-95 opacity-0 pointer-events-none' : ''"
  >
    <!-- 侧边栏（宽屏常驻）-->
    <aside
      v-if="!isCompact"
      class="shrink-0 bg-surface-panel overflow-y-auto z-10 transition-[width,margin] duration-300"
      :class="[sidebarCollapsed ? 'w-16' : 'w-60', sidebarClass]"
    >
      <SideBar />
    </aside>

    <!-- 右侧主区域-->
    <div class="flex-1 flex flex-col min-w-0 min-h-0" :class="mainMarginClass">
      <!-- 顶部导航 -->
      <header class="h-16 shrink-0 flex items-center px-3">
        <NavHeader @open-sidebar="sidebarOpen = true" />
      </header>

      <!-- 主内容区 -->
      <main
        ref="mainContainerRef"
        class="s-page-scroll flex-1 overflow-y-auto overflow-x-hidden"
        :class="{ '[scrollbar-gutter:stable]': route.name === 'home' || route.name === 'stats' }"
      >
        <RouterView v-slot="{ Component }">
          <Transition
            :name="routeTransitionName"
            :css="!coverTransitionActive"
            :mode="coverTransitionActive ? undefined : 'out-in'"
            @enter="restoreMainScroll"
          >
            <KeepAlive :max="10" :include="cachedViews">
              <component :is="Component" :key="routeKey" />
            </KeepAlive>
          </Transition>
        </RouterView>
      </main>
    </div>
  </div>

  <!-- 窄屏侧栏抽屉 -->
  <SDrawer
    v-if="isCompact"
    v-model:open="sidebarOpen"
    side="left"
    width="min(288px, 84vw)"
    safe-area
    title="SPlayer"
    :closable="false"
  >
    <SideBar hide-logo />
  </SDrawer>

  <!-- 底部播放条-->
  <Transition
    enter-active-class="transition-transform duration-300 ease-out"
    leave-active-class="transition-transform duration-300 ease-in"
    enter-from-class="translate-y-full"
    leave-to-class="translate-y-full"
  >
    <div v-if="showPlayerBar" :class="playerBarWrapperClass">
      <footer :class="playerBarInnerClass">
        <PlayerBar />
      </footer>
    </div>
  </Transition>

  <!-- Toast -->
  <SToast :max="1" />
  <!-- 性能监视器-->
  <SPerformanceMonitor v-if="appearance.showPerformanceMonitor" />
  <!-- Dialog -->
  <SDialogProvider />
  <!-- 全屏播放页-->
  <FullPlayer v-if="fullPlayerLoaded" @vue:mounted="fullPlayerReady = true" />
  <!-- 全局设置 -->
  <SettingsDialog />
  <!-- 更新弹窗 -->
  <UpdateDialog />
  <!-- 评论弹窗 -->
  <MusicCommentsDialog />
  <!-- 输出信息弹窗 -->
  <AudioInfoDialog />
</template>
