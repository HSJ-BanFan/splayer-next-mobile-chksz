import type Sortable from "sortablejs";
import { describe, expect, it, vi } from "vitest";
import { sortableOptions } from "@/utils/sortable";

/** 取出配置里的克隆体元素，模拟 sortablejs 写入的横向位移 */
const mountGhost = (): HTMLElement => {
  const ghost = document.createElement("div");
  ghost.className = "row sortable-drag";
  document.body.append(ghost);
  return ghost;
};

/** 模拟 sortablejs 在指针移动后写入带横向分量的 transform */
const movePointer = (ghost: HTMLElement, x: number, y: number): void => {
  ghost.style.transform = `matrix(1,0,0,1,${x},${y})`;
  window.dispatchEvent(new Event("pointermove"));
};

describe("sortableOptions", () => {
  it("给出统一的拖拽参数", () => {
    const options = sortableOptions();
    expect(options.animation).toBe(150);
    expect(options.forceFallback).toBe(true);
    expect(options.fallbackOnBody).toBe(false);
    expect(options.fallbackTolerance).toBe(4);
    expect(options.ghostClass).toBe("sortable-placeholder");
    expect(options.chosenClass).toBe("sortable-chosen");
    expect(options.dragClass).toBe("sortable-drag");
  });

  it("保留调用点自己的 handle 与 onEnd", () => {
    const onEnd = vi.fn();
    const options = sortableOptions({ handle: ".item-handle", onEnd });
    expect(options.handle).toBe(".item-handle");
    options.onEnd?.(undefined as unknown as Sortable.SortableEvent);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("拖拽中把克隆体的横向位移清零，只保留竖直位移", () => {
    const ghost = mountGhost();
    const options = sortableOptions();
    options.onStart?.(undefined as unknown as Sortable.SortableEvent);
    movePointer(ghost, 60, 140);
    expect(ghost.style.transform).toBe("matrix(1,0,0,1,0,140)");
    movePointer(ghost, 80, 200);
    expect(ghost.style.transform).toBe("matrix(1,0,0,1,0,200)");
    options.onEnd?.(undefined as unknown as Sortable.SortableEvent);
    ghost.remove();
  });

  it("拖拽结束后不再改写克隆体", () => {
    const ghost = mountGhost();
    const options = sortableOptions();
    options.onStart?.(undefined as unknown as Sortable.SortableEvent);
    options.onEnd?.(undefined as unknown as Sortable.SortableEvent);
    movePointer(ghost, 60, 140);
    expect(ghost.style.transform).toBe("matrix(1,0,0,1,60,140)");
    ghost.remove();
  });
});
