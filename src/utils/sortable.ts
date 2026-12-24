import type { Options } from "sortablejs";
import { getCurrentScope, onScopeDispose } from "vue";

/** sortablejs 跟随指针的克隆体类名，样式与清理逻辑共用同一份 */
export const SORTABLE_FALLBACK_CLASS = "sortable-fallback";
const SORTABLE_PLACEHOLDER_CLASS = "sortable-placeholder";
const SORTABLE_CHOSEN_CLASS = "sortable-chosen";
const SORTABLE_DRAG_CLASS = "sortable-drag";

interface ActiveDrag {
  item: HTMLElement;
}

/** 当前活动的拖拽，用于在异常时机定位克隆体与源节点 */
let activeDrag: ActiveDrag | null = null;

/** 移除拖拽期间注册的失焦、离屏与 Esc 监听 */
const removeInterruptListeners = (): void => {
  const doc = activeDrag?.item.ownerDocument;
  const view = doc?.defaultView;
  if (!doc || !view) return;
  view.removeEventListener("blur", handleDragInterrupted);
  view.removeEventListener("pagehide", handleDragInterrupted);
  view.removeEventListener("keydown", handleKeyDown);
  doc.removeEventListener("visibilitychange", handleVisibilityChange);
};

/** 为当前拖拽注册失焦、离屏与 Esc 监听，避免克隆体跨页面残留 */
const addInterruptListeners = (item: HTMLElement): void => {
  const doc = item.ownerDocument;
  const view = doc.defaultView;
  if (!view) return;
  view.addEventListener("blur", handleDragInterrupted);
  view.addEventListener("pagehide", handleDragInterrupted);
  view.addEventListener("keydown", handleKeyDown);
  doc.addEventListener("visibilitychange", handleVisibilityChange);
};

/** 页面隐藏时中断当前拖拽，避免克隆体跨页面残留 */
const handleVisibilityChange = (): void => {
  if (activeDrag?.item.ownerDocument.visibilityState === "hidden") handleDragInterrupted();
};

/** 按下 Esc 时中断当前拖拽 */
const handleKeyDown = (event: KeyboardEvent): void => {
  if (event.key === "Escape") handleDragInterrupted();
};

/** 窗口失焦或页面隐藏时中断当前拖拽 */
const handleDragInterrupted = (): void => {
  cancelActiveSortableDrag();
};

/**
 * 放弃当前拖拽并清理 sortablejs 留下的克隆体和节点样式
 * 用于组件卸载、实例销毁等拿不到 end 事件的时机，不触发 onEnd
 */
export const discardSortableDragArtifacts = (): void => {
  if (!activeDrag) return;
  const { item } = activeDrag;
  removeInterruptListeners();
  item.ownerDocument
    .querySelectorAll<HTMLElement>(`.${SORTABLE_FALLBACK_CLASS}`)
    .forEach((ghost) => ghost.remove());
  item.classList.remove(SORTABLE_CHOSEN_CLASS, SORTABLE_PLACEHOLDER_CLASS, SORTABLE_DRAG_CLASS);
  item.style.removeProperty("will-change");
  item.style.removeProperty("transform");
  activeDrag = null;
};

/**
 * 通过取消事件结束当前拖拽，让 sortablejs 完整移除克隆体、还原节点并触发 onEnd
 * 用于失焦、页面隐藏、Esc 等场景，无活动拖拽时不做任何事
 */
export const cancelActiveSortableDrag = (): void => {
  if (!activeDrag) return;
  removeInterruptListeners();
  const doc = activeDrag.item.ownerDocument;
  doc.dispatchEvent(new Event("pointercancel", { bubbles: true, cancelable: true }));
  // 不支持 PointerEvent 的旧 WebView 只监听 touchcancel
  if (activeDrag) doc.dispatchEvent(new Event("touchcancel", { bubbles: true, cancelable: true }));
  if (activeDrag) discardSortableDragArtifacts();
};

/**
 * 记录本次拖拽的源节点，供异常清理时定位克隆体并还原样式
 * @param item - sortablejs 传入的被拖拽节点
 */
const beginSortableDrag = (item: HTMLElement): void => {
  discardSortableDragArtifacts();
  activeDrag = { item };
  addInterruptListeners(item);
};

/** 正常结束时只解绑监听，克隆体与类名已由 sortablejs 清理 */
const finishSortableDrag = (): void => {
  if (!activeDrag) return;
  removeInterruptListeners();
  activeDrag = null;
};

/** 共享配置，允许调用点追加 vueuse 的 watchElement 等字段 */
type SortableConfig = Options & { watchElement?: boolean };

/**
 * 生成排序拖拽配置，公共参数与调用点回调合并
 * @param config - 调用点自己的 handle、draggable、onEnd 等配置
 * @returns 合并后的 sortable 配置
 */
export const sortableOptions = (config: SortableConfig = {}): SortableConfig => {
  const { onStart, onEnd, ...rest } = config;
  // 组件作用域销毁时先丢弃克隆体，之后 useSortable 的 destroy 才不会留下残影
  if (getCurrentScope()) onScopeDispose(discardSortableDragArtifacts);
  return {
    animation: 150,
    forceFallback: true,
    fallbackOnBody: false,
    fallbackTolerance: 4,
    fallbackClass: SORTABLE_FALLBACK_CLASS,
    ghostClass: SORTABLE_PLACEHOLDER_CLASS,
    chosenClass: SORTABLE_CHOSEN_CLASS,
    dragClass: SORTABLE_DRAG_CLASS,
    ...rest,
    onStart: (evt) => {
      beginSortableDrag(evt.item);
      onStart?.(evt);
    },
    onEnd: (evt) => {
      try {
        onEnd?.(evt);
      } finally {
        finishSortableDrag();
      }
    },
  };
};
