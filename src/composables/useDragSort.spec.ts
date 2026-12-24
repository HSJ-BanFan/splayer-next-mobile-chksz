import { computed, defineComponent, h, ref } from "vue";
import type { VueWrapper } from "@vue/test-utils";
import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SVirtualListExposed } from "@/components/ui/SVirtualList.vue";
import { useDragSort } from "@/composables/useDragSort";

interface DropInfo {
  index: number;
  position: "top" | "bottom";
}

interface HarnessOptions {
  triggerMode?: "handle" | "longpress";
  itemCount?: number;
}

const wrappers: VueWrapper[] = [];

/**
 * 挂载一个仅承载 composable 的宿主组件，让生命周期钩子真实执行
 * @param options - 触发模式与列表项数量
 * @returns composable 返回值、mock 与挂载包装器
 */
const mountDragSort = (options: HarnessOptions = {}) => {
  const rect = {
    top: 100,
    left: 0,
    right: 300,
    bottom: 500,
    width: 300,
    height: 400,
    x: 0,
    y: 100,
    toJSON: () => ({}),
  } as DOMRect;
  const wrapperEl = document.createElement("div");
  wrapperEl.getBoundingClientRect = () => rect;
  const virtualList = {
    wrapperRef: wrapperEl,
    getScrollTop: vi.fn(() => 0),
    scrollTo: vi.fn(),
    getDropInfoByOffset: vi.fn((_offset: number): DropInfo => ({ index: 0, position: "top" })),
  };
  const itemCount = ref(options.itemCount ?? 4);
  const onReorder = vi.fn();
  let drag!: ReturnType<typeof useDragSort>;
  const Host = defineComponent({
    setup() {
      drag = useDragSort({
        virtualListRef: ref<SVirtualListExposed | null>(
          virtualList as unknown as SVirtualListExposed,
        ),
        itemCount: computed(() => itemCount.value),
        onReorder,
        paddingTop: 32,
        triggerMode: options.triggerMode ?? "handle",
        longPressDelay: 300,
      });
      return () => h("div");
    },
  });
  const wrapper = mount(Host);
  wrappers.push(wrapper);
  /** 设置下一次目标命中结果 */
  const dropAt = (index: number, position: DropInfo["position"]) => {
    virtualList.getDropInfoByOffset.mockReturnValue({ index, position });
  };
  return { drag, onReorder, virtualList, dropAt, wrapper };
};

/**
 * 创建鼠标事件
 * @param type - 事件名
 * @param x - clientX
 * @param y - clientY
 * @param button - 鼠标按键
 * @returns 鼠标事件
 */
const mouse = (type: string, x: number, y: number, button = 0): MouseEvent =>
  new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button });

/**
 * 创建带 pointerType 的指针事件，happy-dom 的 PointerEvent 支持不完整时用 MouseEvent 承载
 * @param type - 事件名
 * @param x - clientX
 * @param y - clientY
 * @param pointerType - 指针来源
 * @returns 指针事件
 */
const pointer = (type: string, x: number, y: number, pointerType = "pen"): PointerEvent => {
  const event = mouse(type, x, y);
  Object.defineProperty(event, "pointerType", { value: pointerType });
  return event as unknown as PointerEvent;
};

/**
 * 创建带触点坐标的触摸事件
 * @param type - 事件名
 * @param x - 触点 clientX
 * @param y - 触点 clientY
 * @returns 触摸事件
 */
const touch = (type: string, x: number, y: number): TouchEvent => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const touches = type === "touchend" || type === "touchcancel" ? [] : [{ clientX: x, clientY: y }];
  Object.defineProperty(event, "touches", { value: touches });
  return event as unknown as TouchEvent;
};

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) {
    if (wrapper.exists()) wrapper.unmount();
  }
  vi.useRealTimers();
});

describe("useDragSort 手柄模式", () => {
  it("鼠标按下立即激活，移动后松手提交一次重排并清空全部状态", () => {
    const { drag, onReorder, dropAt } = mountDragSort({ triggerMode: "handle" });

    drag.handlePointerDown(mouse("mousedown", 100, 250), 0, "第一首");
    expect(drag.isDragging.value).toBe(true);
    expect(drag.draggedIndex.value).toBe(0);
    expect(drag.dragLabelData.value).toEqual({ name: "第一首" });
    expect({ ...drag.dragLabelPosition }).toEqual({ top: 250, left: 100 });
    expect(drag.dropIndicator).toEqual({ index: -1, position: "none" });

    dropAt(2, "bottom");
    window.dispatchEvent(mouse("mousemove", 110, 260));
    expect({ ...drag.dragLabelPosition }).toEqual({ top: 260, left: 110 });
    expect({ ...drag.dropIndicator }).toEqual({ index: 3, position: "top" });

    window.dispatchEvent(mouse("mouseup", 110, 260));
    expect(onReorder).toHaveBeenCalledTimes(1);
    expect(onReorder).toHaveBeenCalledWith(0, 2);
    expect(drag.isDragging.value).toBe(false);
    expect(drag.draggedIndex.value).toBe(-1);
    expect(drag.dragLabelData.value).toBeNull();
    expect(drag.dropIndicator).toEqual({ index: -1, position: "none" });

    window.dispatchEvent(mouse("mousemove", 110, 260));
    window.dispatchEvent(mouse("mouseup", 110, 260));
    expect(onReorder).toHaveBeenCalledTimes(1);
  });

  it("未移动就释放不会提交重排", () => {
    const { drag, onReorder } = mountDragSort({ triggerMode: "handle" });
    drag.handlePointerDown(mouse("mousedown", 100, 250), 1, "第二首");
    window.dispatchEvent(mouse("mouseup", 100, 250));
    expect(onReorder).not.toHaveBeenCalled();
    expect(drag.isDragging.value).toBe(false);
  });

  it("向后拖与向前拖都换算成移除后的目标索引", () => {
    const { drag, onReorder, dropAt } = mountDragSort({ triggerMode: "handle" });
    drag.handlePointerDown(mouse("mousedown", 100, 250), 0, "第一首");
    dropAt(2, "top");
    window.dispatchEvent(mouse("mousemove", 100, 260));
    expect({ ...drag.dropIndicator }).toEqual({ index: 2, position: "top" });
    window.dispatchEvent(mouse("mouseup", 100, 260));
    expect(onReorder).toHaveBeenLastCalledWith(0, 1);

    drag.handlePointerDown(mouse("mousedown", 100, 250), 3, "第四首");
    dropAt(1, "top");
    window.dispatchEvent(mouse("mousemove", 100, 260));
    expect({ ...drag.dropIndicator }).toEqual({ index: 1, position: "top" });
    window.dispatchEvent(mouse("mouseup", 100, 260));
    expect(onReorder).toHaveBeenLastCalledWith(3, 1);
  });

  it("触控笔 pointerdown 立即拖拽，pointerup 提交，系统补发的兼容鼠标事件被忽略", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const { drag, onReorder, dropAt } = mountDragSort({ triggerMode: "handle" });

    drag.handlePointerDown(pointer("pointerdown", 100, 250, "touch"), 0, "第一首");
    drag.handlePointerDown(pointer("pointerdown", 100, 250, "mouse"), 0, "第一首");
    expect(drag.isDragging.value).toBe(false);

    drag.handlePointerDown(pointer("pointerdown", 100, 250, "pen"), 0, "第一首");
    expect(drag.isDragging.value).toBe(true);
    expect(drag.draggedIndex.value).toBe(0);

    // 同一时刻的兼容 mousedown 既不能重复激活，也不能取消正在进行的笔拖拽
    drag.handlePointerDown(mouse("mousedown", 100, 250), 0, "第一首");
    expect(drag.isDragging.value).toBe(true);

    dropAt(1, "bottom");
    window.dispatchEvent(pointer("pointermove", 100, 260));
    expect({ ...drag.dropIndicator }).toEqual({ index: 2, position: "top" });
    window.dispatchEvent(pointer("pointerup", 100, 260));
    expect(onReorder).toHaveBeenCalledTimes(1);
    expect(onReorder).toHaveBeenCalledWith(0, 1);
    expect(drag.isDragging.value).toBe(false);

    // 抬笔后短时间内补发的 mousedown 被忽略，不会误触发排序
    drag.handlePointerDown(mouse("mousedown", 100, 250), 2, "第三首");
    expect(drag.isDragging.value).toBe(false);
    expect(onReorder).toHaveBeenCalledTimes(1);

    now.mockReturnValue(2000);
    drag.handlePointerDown(mouse("mousedown", 100, 250), 2, "第三首");
    expect(drag.isDragging.value).toBe(true);
    window.dispatchEvent(mouse("mouseup", 100, 250));
    expect(onReorder).toHaveBeenCalledTimes(1);
  });

  it("非主键 mousedown 不启动拖拽", () => {
    const { drag } = mountDragSort({ triggerMode: "handle" });
    drag.handlePointerDown(mouse("mousedown", 100, 250, 2), 0, "第一首");
    expect(drag.isDragging.value).toBe(false);
  });
});

describe("useDragSort 长按模式", () => {
  it("未满 300ms 不激活，到时才进入拖拽并可正常提交", () => {
    vi.useFakeTimers();
    const { drag, onReorder, dropAt } = mountDragSort({ triggerMode: "longpress" });

    drag.handlePointerDown(mouse("mousedown", 100, 250), 2, "第三首");
    expect(drag.isDragging.value).toBe(false);
    vi.advanceTimersByTime(299);
    expect(drag.isDragging.value).toBe(false);

    vi.advanceTimersByTime(1);
    expect(drag.isDragging.value).toBe(true);
    expect(drag.draggedIndex.value).toBe(2);
    expect(drag.dragLabelData.value).toEqual({ name: "第三首" });

    dropAt(0, "top");
    window.dispatchEvent(mouse("mousemove", 100, 260));
    expect({ ...drag.dropIndicator }).toEqual({ index: 0, position: "top" });
    window.dispatchEvent(mouse("mouseup", 100, 260));
    expect(onReorder).toHaveBeenCalledTimes(1);
    expect(onReorder).toHaveBeenCalledWith(2, 0);
    expect(drag.isDragging.value).toBe(false);
  });

  it("等待期间移动超过阈值或提前松手都会取消长按", () => {
    vi.useFakeTimers();
    const { drag, onReorder } = mountDragSort({ triggerMode: "longpress" });

    drag.handlePointerDown(mouse("mousedown", 100, 250), 0, "第一首");
    window.dispatchEvent(mouse("mousemove", 106, 250));
    vi.advanceTimersByTime(500);
    expect(drag.isDragging.value).toBe(false);
    window.dispatchEvent(mouse("mouseup", 106, 250));

    drag.handlePointerDown(mouse("mousedown", 100, 250), 1, "第二首");
    window.dispatchEvent(mouse("mousemove", 103, 252));
    vi.advanceTimersByTime(200);
    window.dispatchEvent(mouse("mouseup", 103, 252));
    vi.advanceTimersByTime(500);
    expect(drag.isDragging.value).toBe(false);
    expect(onReorder).not.toHaveBeenCalled();
  });

  it("触摸拖拽到时激活，touchmove 阻止页面滚动并提交重排", () => {
    vi.useFakeTimers();
    const { drag, onReorder, dropAt } = mountDragSort({ triggerMode: "longpress" });

    drag.handlePointerDown(touch("touchstart", 100, 250), 1, "第二首");
    vi.advanceTimersByTime(300);
    expect(drag.isDragging.value).toBe(true);
    expect(drag.draggedIndex.value).toBe(1);

    dropAt(3, "top");
    const move = touch("touchmove", 100, 260);
    window.dispatchEvent(move);
    expect(move.defaultPrevented).toBe(true);
    expect({ ...drag.dropIndicator }).toEqual({ index: 3, position: "top" });

    window.dispatchEvent(touch("touchend", 100, 260));
    expect(onReorder).toHaveBeenCalledTimes(1);
    expect(onReorder).toHaveBeenCalledWith(1, 2);
    expect(drag.isDragging.value).toBe(false);
  });

  it("触控笔长按同样按指针输入计时激活", () => {
    vi.useFakeTimers();
    const { drag, dropAt, onReorder } = mountDragSort({ triggerMode: "longpress" });
    drag.handlePointerDown(pointer("pointerdown", 100, 250, "pen"), 0, "第一首");
    vi.advanceTimersByTime(299);
    expect(drag.isDragging.value).toBe(false);
    vi.advanceTimersByTime(1);
    expect(drag.isDragging.value).toBe(true);
    dropAt(2, "top");
    window.dispatchEvent(pointer("pointermove", 100, 260));
    window.dispatchEvent(pointer("pointerup", 100, 260));
    expect(onReorder).toHaveBeenCalledWith(0, 1);
  });
});

describe("useDragSort 异常收尾", () => {
  it("窗口失焦时放弃拖拽，之后移动或松手不再重排", () => {
    vi.useFakeTimers();
    const { drag, onReorder, dropAt } = mountDragSort({ triggerMode: "longpress" });
    drag.handlePointerDown(mouse("mousedown", 100, 250), 0, "第一首");
    vi.advanceTimersByTime(300);
    dropAt(3, "top");
    window.dispatchEvent(mouse("mousemove", 100, 260));
    expect({ ...drag.dropIndicator }).toEqual({ index: 3, position: "top" });

    window.dispatchEvent(new Event("blur"));
    expect(drag.isDragging.value).toBe(false);
    expect(drag.draggedIndex.value).toBe(-1);
    expect(drag.dropIndicator).toEqual({ index: -1, position: "none" });
    window.dispatchEvent(mouse("mousemove", 100, 270));
    window.dispatchEvent(mouse("mouseup", 100, 270));
    expect(onReorder).not.toHaveBeenCalled();
  });

  it("Esc 放弃当前拖拽，其他按键不受影响", () => {
    const { drag, onReorder, dropAt } = mountDragSort({ triggerMode: "handle" });
    drag.handlePointerDown(mouse("mousedown", 100, 250), 0, "第一首");
    dropAt(3, "top");
    window.dispatchEvent(mouse("mousemove", 100, 260));

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(drag.isDragging.value).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(drag.isDragging.value).toBe(false);
    window.dispatchEvent(mouse("mouseup", 100, 260));
    expect(onReorder).not.toHaveBeenCalled();
  });

  it("触摸与触控笔被系统取消时放弃拖拽", () => {
    vi.useFakeTimers();
    const touchHarness = mountDragSort({ triggerMode: "longpress" });
    touchHarness.drag.handlePointerDown(touch("touchstart", 100, 250), 0, "第一首");
    vi.advanceTimersByTime(300);
    touchHarness.dropAt(3, "top");
    window.dispatchEvent(touch("touchmove", 100, 260));
    window.dispatchEvent(touch("touchcancel", 100, 260));
    expect(touchHarness.drag.isDragging.value).toBe(false);
    expect(touchHarness.drag.dropIndicator).toEqual({ index: -1, position: "none" });
    expect(touchHarness.onReorder).not.toHaveBeenCalled();

    const penHarness = mountDragSort({ triggerMode: "longpress" });
    penHarness.drag.handlePointerDown(pointer("pointerdown", 100, 250), 1, "第二首");
    window.dispatchEvent(pointer("pointercancel", 100, 250));
    expect(penHarness.drag.isDragging.value).toBe(false);
    vi.advanceTimersByTime(500);
    expect(penHarness.drag.isDragging.value).toBe(false);
    expect(penHarness.onReorder).not.toHaveBeenCalled();
  });

  it("组件卸载后拖拽状态复位，迟到的指针事件不会提交重排", () => {
    const { drag, onReorder, virtualList, wrapper } = mountDragSort({ triggerMode: "handle" });
    drag.handlePointerDown(mouse("mousedown", 100, 250), 0, "第一首");
    expect(drag.isDragging.value).toBe(true);
    wrapper.unmount();

    expect(drag.isDragging.value).toBe(false);
    expect(drag.draggedIndex.value).toBe(-1);
    virtualList.getDropInfoByOffset.mockReturnValue({ index: 3, position: "top" });
    window.dispatchEvent(mouse("mousemove", 100, 260));
    window.dispatchEvent(mouse("mouseup", 100, 260));
    expect(onReorder).not.toHaveBeenCalled();
  });
});
