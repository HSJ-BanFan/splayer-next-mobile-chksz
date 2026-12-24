import type { ComputedRef, Ref } from "vue";
import type { SVirtualListExposed } from "@/components/ui/SVirtualList.vue";

export interface DragSortOptions {
  /** SVirtualList 组件实例引用 */
  virtualListRef: Ref<SVirtualListExposed | null>;
  /** 列表项总数 */
  itemCount: ComputedRef<number>;
  /** 排序完成回调 */
  onReorder: (fromIndex: number, toIndex: number) => void;
  /** 滚动区域顶部内边距 */
  paddingTop?: number;
  /** 触发模式: handle（手柄点击立即触发）| longpress（长按触发） */
  triggerMode?: "handle" | "longpress";
  /** 长按延迟毫秒数，默认 300 */
  longPressDelay?: number;
}

/** 拖拽输入来源，触控笔走 Pointer Events，鼠标与手指沿用各自事件 */
type DragInputKind = "mouse" | "touch" | "pen";
/** 参与拖拽计算的输入事件 */
type DragInputEvent = MouseEvent | TouchEvent | PointerEvent;

/** 阻止触控笔抬起后 WebView 补发的兼容鼠标事件重复触发拖拽 */
const PEN_COMPAT_MOUSE_WINDOW = 600;
/** 长按等待期间允许的指针抖动距离 */
const MOVE_THRESHOLD = 5;

/**
 * 判断事件属于哪种输入来源
 * @param event - 鼠标、触摸或指针事件
 * @returns 输入来源
 */
const getInputKind = (event: DragInputEvent): DragInputKind => {
  if (event.type.startsWith("pointer")) return "pen";
  if ("touches" in event) return "touch";
  return "mouse";
};

/**
 * 列表拖拽排序 composable，配合 SVirtualList 使用
 * 支持手柄触发和长按触发两种模式，拖拽时自动滚动，只渲染行内插入指示而不产生悬浮副本
 */
export const useDragSort = (options: DragSortOptions) => {
  const {
    virtualListRef,
    itemCount,
    onReorder,
    paddingTop = 0,
    triggerMode = "handle",
    longPressDelay = 300,
  } = options;

  const isDragging = ref(false);
  const draggedIndex = ref(-1);
  const targetIndex = ref(-1);
  const dropIndicator = reactive({ index: -1, position: "none" as string });
  const dragLabelData = ref<{ name: string } | null>(null);
  const dragLabelPosition = reactive({ top: 0, left: 0 });
  let listRect: DOMRect | null = null;
  let autoScrollRafId: number | null = null;
  let longPressTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingIndex = -1;
  let pendingLabelText = "";
  let pointerStartX = 0;
  let pointerStartY = 0;
  let safetyListenersBound = false;
  let lastPenDownAt = 0;

  /**
   * 从鼠标、触摸或触控笔事件中提取坐标
   * @param event - 当前输入事件
   * @returns 视口坐标
   */
  const getPointerPos = (event: DragInputEvent) => {
    if ("touches" in event && event.touches.length > 0) {
      return { x: event.touches[0].clientX, y: event.touches[0].clientY };
    }
    return { x: (event as MouseEvent).clientX, y: (event as MouseEvent).clientY };
  };

  /** 停止自动滚动 */
  const stopAutoScroll = () => {
    if (autoScrollRafId !== null) {
      cancelAnimationFrame(autoScrollRafId);
      autoScrollRafId = null;
    }
  };

  /** 取消长按计时器 */
  const cancelLongPress = () => {
    if (longPressTimer !== null) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  };

  /** 移除长按等待阶段的移动与释放监听 */
  const removePendingListeners = () => {
    window.removeEventListener("mousemove", handleLongPressMove);
    window.removeEventListener("mouseup", handleLongPressCancel);
    window.removeEventListener("touchmove", handleLongPressMove);
    window.removeEventListener("touchend", handleLongPressCancel);
    window.removeEventListener("touchcancel", handleLongPressCancel);
    window.removeEventListener("pointermove", handleLongPressMove);
    window.removeEventListener("pointerup", handleLongPressCancel);
    window.removeEventListener("pointercancel", handleLongPressCancel);
  };

  /** 取消尚未成形的长按手势 */
  const cancelPendingGesture = () => {
    cancelLongPress();
    removePendingListeners();
  };

  /** 移除三种输入方式在拖拽期间的移动与释放监听 */
  const removeDragListeners = () => {
    window.removeEventListener("mousemove", handleDragMove);
    window.removeEventListener("mouseup", handleDragEnd);
    window.removeEventListener("touchmove", handleDragMove);
    window.removeEventListener("touchend", handleDragEnd);
    window.removeEventListener("touchcancel", handleDragCancel);
    window.removeEventListener("pointermove", handleDragMove);
    window.removeEventListener("pointerup", handleDragEnd);
    window.removeEventListener("pointercancel", handleDragCancel);
  };

  /** 解绑失焦、离屏与 Esc 保护监听 */
  const unbindSafetyListeners = () => {
    if (!safetyListenersBound) return;
    safetyListenersBound = false;
    window.removeEventListener("blur", handleSafetyInterrupt);
    window.removeEventListener("pagehide", handleSafetyInterrupt);
    window.removeEventListener("keydown", handleSafetyKeyDown);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  };

  /** 绑定失焦、离屏与 Esc 保护监听，确保异常场景也能结束拖拽 */
  const bindSafetyListeners = () => {
    if (safetyListenersBound) return;
    safetyListenersBound = true;
    window.addEventListener("blur", handleSafetyInterrupt);
    window.addEventListener("pagehide", handleSafetyInterrupt);
    window.addEventListener("keydown", handleSafetyKeyDown);
    document.addEventListener("visibilitychange", handleVisibilityChange);
  };

  /** 窗口失焦或页面隐藏时中断当前手势 */
  const handleVisibilityChange = () => {
    if (document.visibilityState === "hidden") handleSafetyInterrupt();
  };

  /**
   * 按下 Esc 时中断当前手势
   * @param event - 键盘事件
   */
  const handleSafetyKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") handleSafetyInterrupt();
  };

  /** 安全中断：拖拽中放弃重排，长按等待中则撤销计时器 */
  const handleSafetyInterrupt = () => {
    if (isDragging.value) {
      cleanupDragState();
      return;
    }
    cancelPendingGesture();
    unbindSafetyListeners();
  };

  /**
   * 根据指针 Y 坐标计算放置目标索引和行内指示线位置
   * @param clientY - 指针相对视口的纵坐标
   * @param overrideScrollTop - 自动滚动推算出的滚动位置
   */
  const calculateTargetIndex = (clientY: number, overrideScrollTop?: number) => {
    if (!listRect || !virtualListRef.value) return;
    const currentScrollTop = overrideScrollTop ?? virtualListRef.value.getScrollTop();
    const relativeY = clientY - listRect.top + currentScrollTop - paddingTop;
    const dropInfo = virtualListRef.value.getDropInfoByOffset(relativeY);
    let gapIndex = dropInfo.index;
    if (dropInfo.position === "bottom") gapIndex += 1;
    const maxGap = itemCount.value;
    gapIndex = Math.max(0, Math.min(gapIndex, maxGap));
    if (gapIndex === maxGap) {
      dropIndicator.index = maxGap - 1;
      dropIndicator.position = "bottom";
    } else {
      dropIndicator.index = gapIndex;
      dropIndicator.position = "top";
    }
    let insertIndex = draggedIndex.value;
    if (draggedIndex.value < gapIndex) {
      insertIndex = gapIndex - 1;
    } else if (draggedIndex.value > gapIndex) {
      insertIndex = gapIndex;
    }
    targetIndex.value = Math.max(0, Math.min(insertIndex, maxGap - 1));
  };

  /**
   * 更新拖拽指针位置，供自动滚动命中计算复用
   * @param event - 当前输入事件
   */
  const updateDragLabelPosition = (event: DragInputEvent) => {
    const { x, y } = getPointerPos(event);
    dragLabelPosition.left = x;
    dragLabelPosition.top = y;
  };

  /**
   * 启动 RAF 驱动的自动滚动循环
   * @param amount - 每帧滚动增量，负值向上
   */
  const startAutoScroll = (amount: number) => {
    if (autoScrollRafId !== null) return;
    let expectedScroll = virtualListRef.value?.getScrollTop() || 0;
    const scrollStep = () => {
      if (!isDragging.value) return stopAutoScroll();
      const actualScroll = virtualListRef.value?.getScrollTop() || 0;
      if (Math.abs(actualScroll - expectedScroll) > Math.abs(amount) * 3) {
        expectedScroll = actualScroll;
      }
      expectedScroll = Math.max(0, expectedScroll + amount);
      virtualListRef.value?.scrollTo(expectedScroll, "auto");
      const wrapper = virtualListRef.value?.wrapperRef;
      if (wrapper) listRect = wrapper.getBoundingClientRect();
      calculateTargetIndex(dragLabelPosition.top, expectedScroll);
      autoScrollRafId = requestAnimationFrame(scrollStep);
    };
    autoScrollRafId = requestAnimationFrame(scrollStep);
  };

  /**
   * 检测指针是否靠近列表边缘，触发或停止自动滚动
   * @param clientY - 指针相对视口的纵坐标
   * @param rect - 列表容器当前矩形
   */
  const handleAutoScroll = (clientY: number, rect: DOMRect) => {
    const edgeThreshold = 40;
    const scrollSpeed = 12;
    if (clientY < rect.top + edgeThreshold) {
      startAutoScroll(-scrollSpeed);
    } else if (clientY > rect.bottom - edgeThreshold) {
      startAutoScroll(scrollSpeed);
    } else {
      stopAutoScroll();
    }
  };

  /**
   * 处理拖拽移动，更新指针位置并计算目标索引
   * @param event - 移动事件
   */
  const handleDragMove = (event: DragInputEvent) => {
    if (!isDragging.value) return;
    // 触摸与触控笔移动时阻止页面跟着滚动，列表滚动交给自动滚动逻辑
    if (event.cancelable) event.preventDefault();
    updateDragLabelPosition(event);
    const wrapper = virtualListRef.value?.wrapperRef;
    if (wrapper) listRect = wrapper.getBoundingClientRect();
    if (!listRect) return;
    const { y: clientY } = getPointerPos(event);
    handleAutoScroll(clientY, listRect);
    calculateTargetIndex(clientY);
  };

  /** 处理拖拽释放，触发排序回调并清理状态 */
  const handleDragEnd = () => {
    if (!isDragging.value) return;
    const fromIndex = draggedIndex.value;
    const toIndex = targetIndex.value;
    try {
      if (fromIndex !== toIndex && toIndex !== -1) onReorder(fromIndex, toIndex);
    } finally {
      cleanupDragState();
    }
  };

  /** 输入被系统取消或组件失活时放弃本次拖拽，不提交重排 */
  const handleDragCancel = () => {
    cleanupDragState();
  };

  /** 重置所有拖拽状态并移除事件监听 */
  const cleanupDragState = () => {
    stopAutoScroll();
    cancelPendingGesture();
    unbindSafetyListeners();
    isDragging.value = false;
    draggedIndex.value = -1;
    targetIndex.value = -1;
    dropIndicator.index = -1;
    dropIndicator.position = "none";
    dragLabelData.value = null;
    removeDragListeners();
    listRect = null;
  };

  /**
   * 绑定当前输入方式对应的移动与释放监听
   * @param inputKind - 本次手势的输入来源
   */
  const bindDragListeners = (inputKind: DragInputKind) => {
    if (inputKind === "mouse") {
      window.addEventListener("mousemove", handleDragMove);
      window.addEventListener("mouseup", handleDragEnd);
    } else if (inputKind === "touch") {
      window.addEventListener("touchmove", handleDragMove, { passive: false });
      window.addEventListener("touchend", handleDragEnd);
      window.addEventListener("touchcancel", handleDragCancel);
    } else {
      window.addEventListener("pointermove", handleDragMove);
      window.addEventListener("pointerup", handleDragEnd);
      window.addEventListener("pointercancel", handleDragCancel);
    }
  };

  /**
   * 绑定长按等待阶段的移动与释放监听
   * @param inputKind - 本次手势的输入来源
   */
  const bindPendingListeners = (inputKind: DragInputKind) => {
    if (inputKind === "mouse") {
      window.addEventListener("mousemove", handleLongPressMove);
      window.addEventListener("mouseup", handleLongPressCancel);
    } else if (inputKind === "touch") {
      window.addEventListener("touchmove", handleLongPressMove, { passive: false });
      window.addEventListener("touchend", handleLongPressCancel);
      window.addEventListener("touchcancel", handleLongPressCancel);
    } else {
      window.addEventListener("pointermove", handleLongPressMove);
      window.addEventListener("pointerup", handleLongPressCancel);
      window.addEventListener("pointercancel", handleLongPressCancel);
    }
  };

  /**
   * 长按等待期间检测指针移动，超过阈值则视为滚动或点击
   * @param event - 移动事件
   */
  const handleLongPressMove = (event: DragInputEvent) => {
    const { x, y } = getPointerPos(event);
    if (Math.sqrt((x - pointerStartX) ** 2 + (y - pointerStartY) ** 2) > MOVE_THRESHOLD) {
      cancelPendingGesture();
      unbindSafetyListeners();
    }
  };

  /** 长按等待期间释放指针，取消长按 */
  const handleLongPressCancel = () => {
    cancelPendingGesture();
    unbindSafetyListeners();
  };

  /**
   * 激活拖拽，记录初始索引并绑定当前输入方式的监听
   * @param event - 触发拖拽的输入事件
   * @param index - 被拖拽项的索引
   * @param labelText - 被拖拽项的标签文本，保留给兼容字段 dragLabelData
   */
  const activateDrag = (event: DragInputEvent, index: number, labelText: string) => {
    if (event.cancelable) event.preventDefault();
    isDragging.value = true;
    draggedIndex.value = index;
    targetIndex.value = index;
    dragLabelData.value = { name: labelText };
    const wrapper = virtualListRef.value?.wrapperRef;
    if (wrapper) listRect = wrapper.getBoundingClientRect();
    updateDragLabelPosition(event);
    bindSafetyListeners();
    bindDragListeners(getInputKind(event));
  };

  /**
   * 统一入口：handle 模式立即激活，longpress 模式延迟激活
   * @param event - pointerdown、mousedown 或 touchstart 事件
   * @param index - 被按下的列表项索引
   * @param labelText - 标签文本
   */
  const handlePointerDown = (event: DragInputEvent, index: number, labelText: string) => {
    if (isDragging.value) return;
    if (event.type === "pointerdown") {
      // 鼠标与手指已有对应监听，Pointer Events 只接管触控笔，避免同一次按压激活两次
      if ((event as PointerEvent).pointerType !== "pen") return;
    } else if (event.type === "mousedown") {
      if ((event as MouseEvent).button !== 0) return;
      // 个别 WebView 在触控笔按压后仍补发兼容鼠标事件，短时间内忽略
      if (Date.now() - lastPenDownAt < PEN_COMPAT_MOUSE_WINDOW) return;
    }
    const inputKind = getInputKind(event);
    if (inputKind === "pen") lastPenDownAt = Date.now();
    bindSafetyListeners();
    if (triggerMode === "handle") {
      activateDrag(event, index, labelText);
      return;
    }
    const { x, y } = getPointerPos(event);
    pointerStartX = x;
    pointerStartY = y;
    pendingIndex = index;
    pendingLabelText = labelText;
    cancelLongPress();
    removePendingListeners();
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      navigator.vibrate?.(50);
      removePendingListeners();
      if (isDragging.value) return;
      activateDrag(event, pendingIndex, pendingLabelText);
    }, longPressDelay);
    bindPendingListeners(inputKind);
  };

  onUnmounted(() => {
    cleanupDragState();
  });

  onDeactivated(() => {
    cleanupDragState();
  });

  return {
    isDragging,
    draggedIndex,
    dropIndicator,
    /** 兼容字段：当前拖拽项标签，队列列表改为行内指示后不再渲染悬浮标签 */
    dragLabelData,
    /** 兼容字段：最近一次指针位置 */
    dragLabelPosition,
    handlePointerDown,
    cleanupDragState,
  };
};
