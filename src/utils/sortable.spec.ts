import type Sortable from "sortablejs";
import { effectScope } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SORTABLE_FALLBACK_CLASS,
  discardSortableDragArtifacts,
  sortableOptions,
} from "@/utils/sortable";

/** 构造一次仅供配置回调使用的 start/end 事件 */
const dragEvent = (item: HTMLElement): Sortable.SortableEvent =>
  ({ item }) as unknown as Sortable.SortableEvent;

/** 创建列表与源节点并挂到文档上 */
const mountDragItem = () => {
  const list = document.createElement("div");
  const item = document.createElement("div");
  item.className = "row";
  item.textContent = "第一项";
  list.append(item);
  document.body.append(list);
  return { list, item };
};

/**
 * 模拟 sortablejs 在 fallback 拖拽中的 DOM 写入
 * @param list - 列表容器，克隆体被追加到这里
 * @param item - 被拖拽的源节点
 * @returns 模拟生成的克隆体
 */
const attachFallbackGhost = (list: HTMLElement, item: HTMLElement): HTMLElement => {
  const ghost = item.cloneNode(true) as HTMLElement;
  ghost.className = "row sortable-drag sortable-fallback";
  ghost.style.opacity = "0.8";
  list.append(ghost);
  item.classList.add("sortable-placeholder", "sortable-chosen");
  item.style.willChange = "all";
  return ghost;
};

afterEach(() => {
  discardSortableDragArtifacts();
  document.body.innerHTML = "";
});

describe("sortableOptions", () => {
  it("给出统一的拖拽参数，克隆体类名与清理逻辑共用", () => {
    const options = sortableOptions();
    expect(options.animation).toBe(150);
    expect(options.forceFallback).toBe(true);
    expect(options.fallbackOnBody).toBe(false);
    expect(options.fallbackTolerance).toBe(4);
    expect(options.fallbackClass).toBe(SORTABLE_FALLBACK_CLASS);
    expect(options.ghostClass).toBe("sortable-placeholder");
    expect(options.chosenClass).toBe("sortable-chosen");
    expect(options.dragClass).toBe("sortable-drag");
  });

  it("保留调用点自己的 handle 与 onEnd", () => {
    const onEnd = vi.fn();
    const options = sortableOptions({ handle: ".item-handle", onEnd });
    expect(options.handle).toBe(".item-handle");
    options.onEnd?.(dragEvent(document.createElement("div")));
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("正常结束后解绑中断监听，不再派发取消事件", () => {
    const { list, item } = mountDragItem();
    const ghost = attachFallbackGhost(list, item);
    const userOnEnd = vi.fn();
    const options = sortableOptions({ onEnd: userOnEnd });
    const cancelSpy = vi.fn();
    document.addEventListener("pointercancel", cancelSpy);
    document.addEventListener("touchcancel", cancelSpy);

    options.onStart?.(dragEvent(item));
    // 正常结束时 sortablejs 自己移除克隆体、还原类名，然后派发 end
    ghost.remove();
    item.classList.remove("sortable-placeholder", "sortable-chosen");
    item.style.removeProperty("will-change");
    options.onEnd?.(dragEvent(item));

    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(userOnEnd).toHaveBeenCalledTimes(1);
    expect(cancelSpy).not.toHaveBeenCalled();
    document.removeEventListener("pointercancel", cancelSpy);
    document.removeEventListener("touchcancel", cancelSpy);
  });

  it("窗口失焦时派发 pointercancel，让 sortablejs 走完整的取消收尾", () => {
    const { list, item } = mountDragItem();
    const ghost = attachFallbackGhost(list, item);
    const userOnEnd = vi.fn();
    const options = sortableOptions({ onEnd: userOnEnd });
    /** 模拟 sortablejs 收到 pointercancel 后清理 DOM 并派发 end */
    const onCancel = (): void => {
      ghost.remove();
      item.classList.remove("sortable-placeholder", "sortable-chosen", "sortable-drag");
      item.style.removeProperty("will-change");
      options.onEnd?.(dragEvent(item));
    };
    document.addEventListener("pointercancel", onCancel);

    options.onStart?.(dragEvent(item));
    window.dispatchEvent(new Event("blur"));

    expect(userOnEnd).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".sortable-fallback")).toBeNull();
    expect(item.classList.contains("sortable-placeholder")).toBe(false);
    expect(item.style.willChange).toBe("");
    window.dispatchEvent(new Event("blur"));
    expect(userOnEnd).toHaveBeenCalledTimes(1);
    document.removeEventListener("pointercancel", onCancel);
  });

  it("没有 sortablejs 响应时仍强制移除克隆体并还原源节点内联样式", () => {
    const { list, item } = mountDragItem();
    const options = sortableOptions();
    options.onStart?.(dragEvent(item));
    attachFallbackGhost(list, item);
    item.style.transform = "translate3d(0, 24px, 0)";

    window.dispatchEvent(new Event("blur"));

    expect(document.querySelector(".sortable-fallback")).toBeNull();
    expect(item.className).toBe("row");
    expect(item.style.willChange).toBe("");
    expect(item.style.transform).toBe("");
  });

  it("按 Esc 中断当前拖拽", () => {
    const { list, item } = mountDragItem();
    const options = sortableOptions();
    options.onStart?.(dragEvent(item));
    attachFallbackGhost(list, item);
    const cancelSpy = vi.fn();
    document.addEventListener("pointercancel", cancelSpy);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(document.querySelector(".sortable-fallback")).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".sortable-fallback")).toBeNull();
    document.removeEventListener("pointercancel", cancelSpy);
  });

  it("页面隐藏或进入后台缓存时清理克隆体", () => {
    const { list, item } = mountDragItem();
    const options = sortableOptions();
    options.onStart?.(dragEvent(item));
    const ghost = attachFallbackGhost(list, item);

    window.dispatchEvent(new Event("pagehide"));
    expect(ghost.isConnected).toBe(false);
    expect(item.classList.contains("sortable-placeholder")).toBe(false);

    options.onStart?.(dragEvent(item));
    const hiddenGhost = attachFallbackGhost(list, item);
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility);
    else Reflect.deleteProperty(document, "visibilityState");
    expect(hiddenGhost.isConnected).toBe(false);
  });

  it("onEnd 抛错时也会解除监听，不把拖拽状态留在界面上", () => {
    const { item } = mountDragItem();
    const options = sortableOptions({
      onEnd: () => {
        throw new Error("保存顺序失败");
      },
    });
    const cancelSpy = vi.fn();
    document.addEventListener("pointercancel", cancelSpy);
    options.onStart?.(dragEvent(item));
    expect(() => options.onEnd?.(dragEvent(item))).toThrow("保存顺序失败");
    window.dispatchEvent(new Event("blur"));
    expect(cancelSpy).not.toHaveBeenCalled();
    document.removeEventListener("pointercancel", cancelSpy);
  });

  it("组件作用域销毁时丢弃进行中的克隆体且不触发 onEnd", () => {
    const scope = effectScope();
    const onEnd = vi.fn();
    const options = scope.run(() => sortableOptions({ onEnd }))!;
    const { list, item } = mountDragItem();
    options.onStart?.(dragEvent(item));
    const ghost = attachFallbackGhost(list, item);

    scope.stop();

    expect(ghost.isConnected).toBe(false);
    expect(item.className).toBe("row");
    expect(item.style.willChange).toBe("");
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("重复清理保持幂等", () => {
    const { list, item } = mountDragItem();
    const onEnd = vi.fn();
    const options = sortableOptions({ onEnd });
    options.onStart?.(dragEvent(item));
    const ghost = attachFallbackGhost(list, item);
    discardSortableDragArtifacts();
    discardSortableDragArtifacts();
    window.dispatchEvent(new Event("blur"));
    expect(ghost.isConnected).toBe(false);
    expect(item.className).toBe("row");
    expect(onEnd).not.toHaveBeenCalled();
  });
});
