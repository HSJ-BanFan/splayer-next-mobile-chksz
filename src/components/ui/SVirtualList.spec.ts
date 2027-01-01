import { mount } from "@vue/test-utils";
import { nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SVirtualList, { type SVirtualListExposed } from "@/components/ui/SVirtualList.vue";

vi.mock("@vueuse/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@vueuse/core")>()),
  useElementSize: () => ({ height: ref(100), width: ref(300) }),
}));

/** 浏览器尺寸通知替身，仅记录观察关系和投递测试指定的通知 */
class TestResizeObserver {
  static instances: TestResizeObserver[] = [];
  targets = new Set<Element>();
  disconnected = false;
  callback: ResizeObserverCallback;

  /**
   * 保存组件注册的尺寸通知回调
   * @param callback - 观察器回调
   */
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    TestResizeObserver.instances.push(this);
  }

  /**
   * 记录当前观察的节点
   * @param target - 行容器
   */
  observe(target: Element): void {
    this.targets.add(target);
  }

  /**
   * 移除节点的观察关系
   * @param target - 行容器
   */
  unobserve(target: Element): void {
    this.targets.delete(target);
  }

  /** 清空观察关系 */
  disconnect(): void {
    this.targets.clear();
    this.disconnected = true;
  }

  /**
   * 按浏览器结构投递尺寸通知，不推导列表布局
   * @param entries - 节点及新的边框盒高度
   */
  deliver(entries: [Element, number][]): void {
    this.callback(
      entries.map(([target, height]) => ({
        target,
        borderBoxSize: [{ blockSize: height, inlineSize: 300 }],
      })) as unknown as ResizeObserverEntry[],
      this as unknown as ResizeObserver,
    );
  }
}

/**
 * 给已观察的行发送尺寸变化，模拟图片加载或回复展开
 * @param entries - 行节点及高度
 */
const resizeRows = (entries: [Element, number][]): void => {
  for (const observer of TestResizeObserver.instances) {
    const observed = entries.filter(([target]) => observer.targets.has(target));
    if (observed.length) observer.deliver(observed);
  }
};

beforeEach(() => {
  vi.useFakeTimers();
  TestResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", TestResizeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    height: 50,
  } as DOMRect);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SVirtualList 分隔条", () => {
  const mountList = () =>
    mount(SVirtualList, {
      props: {
        items: Array.from({ length: 5 }, (_, index) => ({ id: String(index) })),
        itemHeight: 50,
        itemFixed: true,
        separatorIndex: 2,
        separatorHeight: 20,
      },
      slots: {
        default: "<div />",
        separator: '<div data-testid="separator" />',
      },
    });

  it("在指定曲目之前渲染分隔条并把后续曲目下移", () => {
    const wrapper = mountList();

    expect(wrapper.find('[data-testid="separator"]').exists()).toBe(true);
    expect(wrapper.vm.getItemTop(1)).toBe(50);
    expect(wrapper.vm.getItemTop(2)).toBe(120);
    expect(wrapper.vm.getItemTop(3)).toBe(170);
    expect(
      wrapper.find('[data-testid="separator"]').element.parentElement?.getAttribute("style"),
    ).toContain("translateY(100px)");

    wrapper.unmount();
  });

  it("拖拽落点落在分隔条上时归到分隔条后第一首的顶部", () => {
    const wrapper = mountList();

    expect(wrapper.vm.getDropInfoByOffset(105)).toEqual({ index: 2, position: "top" });

    wrapper.unmount();
  });

  it("视口起点落在较高分隔条内时，仍渲染下一个可见曲目", async () => {
    const wrapper = mountList();
    await wrapper.setProps({ bufferSize: 0, separatorHeight: 200 });
    const scroll = wrapper.find(".s-page-scroll");
    scroll.element.scrollTop = 290;
    await scroll.trigger("scroll");
    await vi.advanceTimersByTimeAsync(20);
    expect(wrapper.vm.actualStartIndex).toBe(2);
    expect(wrapper.find('[data-index="3"]').exists()).toBe(true);
    expect(wrapper.vm.getItemTop(2)).toBe(300);
    expect(wrapper.vm.contentRef?.parentElement?.style.height).toBe("450px");
    const scrollTo = vi.fn();
    wrapper.vm.scrollRef!.scrollTo = scrollTo;
    wrapper.vm.scrollToIndex(3);
    expect(scrollTo).toHaveBeenCalledWith({ top: 350, behavior: "auto" });
    await wrapper.setProps({ separatorIndex: -1 });
    expect(wrapper.vm.contentRef?.parentElement?.style.height).toBe("250px");
    expect(wrapper.find('[data-testid="separator"]').exists()).toBe(false);
    expect(wrapper.vm.actualStartIndex).toBe(4);
    wrapper.unmount();
  });
});

describe("SVirtualList 动态行高", () => {
  /**
   * 挂载动态列表并等待初始渲染完成
   * @param length - 列表长度
   * @returns 可操作的组件包装器
   */
  const mountDynamic = async (length = 8) => {
    const wrapper = mount(SVirtualList, {
      props: {
        items: Array.from({ length }, (_, id) => ({ id })),
        itemHeight: 50,
        bufferSize: 0,
        getItemKey: (item) => (item as { id: number }).id,
      },
      slots: { default: '<div data-testid="row-content" />' },
    });
    await nextTick();
    return wrapper;
  };

  it("图片加载与回复展开/折叠后立即更新行位置，延后补齐可见范围", async () => {
    const wrapper = await mountDynamic();
    const rows = wrapper.findAll("[data-index]");
    resizeRows([
      [rows[0].element, 80],
      [rows[1].element, 120],
    ]);
    await nextTick();

    expect(wrapper.vm.getItemTop(1)).toBe(80);
    expect(wrapper.vm.getItemTop(2)).toBe(200);
    expect(rows[2].attributes("style")).toContain("translateY(200px)");
    expect(wrapper.findAll("[data-index]")).toHaveLength(3);
    expect(wrapper.vm.contentRef?.parentElement?.style.height).toBe("500px");
    expect(wrapper.vm.contentRef?.parentElement?.style.transition).toBe("");
    await vi.advanceTimersByTimeAsync(50);
    expect(wrapper.findAll("[data-index]")).toHaveLength(2);

    resizeRows([
      [rows[0].element, 30],
      [rows[1].element, 40],
    ]);
    await vi.advanceTimersByTimeAsync(50);
    expect(wrapper.vm.getItemTop(2)).toBe(70);
    expect(wrapper.find('[data-index="2"]').attributes("style")).toContain("translateY(70px)");
    wrapper.unmount();
  });

  it("滚动和批量通知从首个变化行更新后续位置，保持已测量的前缀", async () => {
    const wrapper = await mountDynamic();
    resizeRows([[wrapper.find('[data-index="0"]').element, 80]]);
    await vi.advanceTimersByTimeAsync(50);
    const scroll = wrapper.find(".s-page-scroll");
    scroll.element.scrollTop = 180;
    await scroll.trigger("scroll");
    await vi.advanceTimersByTimeAsync(20);
    resizeRows([
      [wrapper.find('[data-index="4"]').element, 90],
      [wrapper.find('[data-index="3"]').element, 60],
    ]);
    await nextTick();
    expect(wrapper.vm.getItemTop(3)).toBe(180);
    expect(wrapper.vm.getItemTop(4)).toBe(240);
    expect(wrapper.vm.getItemTop(5)).toBe(330);
    expect(scroll.element.scrollTop).toBe(180);
    wrapper.unmount();
  });

  it("同长度更换列表不沿用离开可见范围的旧行高", async () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (
      this: HTMLElement,
    ) {
      return { height: this.dataset.index === "0" ? 80 : 50 } as DOMRect;
    });
    const wrapper = await mountDynamic();
    resizeRows([[wrapper.find('[data-index="0"]').element, 80]]);
    await vi.advanceTimersByTimeAsync(50);
    const scroll = wrapper.find(".s-page-scroll");
    scroll.element.scrollTop = 230;
    await scroll.trigger("scroll");
    await vi.advanceTimersByTimeAsync(20);
    await wrapper.setProps({ items: Array.from({ length: 8 }, (_, id) => ({ id })) });
    expect(wrapper.vm.getItemTop(4)).toBe(200);
    expect(wrapper.vm.actualStartIndex).toBe(4);
    wrapper.unmount();
  });

  it("同一数组内替换数据项与修改精确行高都能更新布局", async () => {
    const items = ref(Array.from({ length: 8 }, (_, id) => ({ id })));
    const exact = ref<number[] | undefined>();
    const Host = {
      components: { SVirtualList },
      setup: () => ({ items, exact }),
      template:
        '<SVirtualList :items="items" :exact-item-heights="exact" :item-height="50" :buffer-size="0"><template #default><div /></template></SVirtualList>',
    };
    const host = mount(Host);
    await nextTick();
    const wrapper = host.findComponent(SVirtualList);
    const list = wrapper.vm as unknown as SVirtualListExposed;
    resizeRows([[wrapper.find('[data-index="0"]').element, 80]]);
    items.value[0] = { id: 0 };
    await nextTick();
    expect(list.getItemTop(1)).toBe(50);
    exact.value = Array(8).fill(50);
    await nextTick();
    exact.value[0] = 90;
    await nextTick();
    expect(list.getItemTop(1)).toBe(90);
    expect(wrapper.find('[data-index="1"]').attributes("style")).toContain("translateY(90px)");
    host.unmount();
  });

  it("预估行高变化重建未测量项并重新观察当前节点", async () => {
    const wrapper = await mountDynamic();
    const row = wrapper.find('[data-index="0"]').element;
    resizeRows([[row, 80]]);
    await wrapper.setProps({ itemHeight: 60 });
    expect(wrapper.vm.getItemTop(5)).toBe(300);
    resizeRows([[row, 80]]);
    await nextTick();
    expect(wrapper.vm.getItemTop(5)).toBe(320);
    wrapper.unmount();
  });

  it("数据缩短时保留滚动状态并把可见范围限位到最后一项", async () => {
    const wrapper = await mountDynamic();
    const scroll = wrapper.find(".s-page-scroll");
    scroll.element.scrollTop = 280;
    await scroll.trigger("scroll");
    await vi.advanceTimersByTimeAsync(20);
    await wrapper.setProps({ items: wrapper.props("items").slice(0, 2) });
    expect(wrapper.vm.actualStartIndex).toBe(1);
    expect(wrapper.findAll("[data-index]")).toHaveLength(1);
    expect(scroll.element.scrollTop).toBe(280);
    wrapper.unmount();
  });

  it("精确行高的定位、拖拽和加载过程中的滚动恢复使用累计偏移", async () => {
    const wrapper = await mountDynamic();
    await wrapper.setProps({ exactItemHeights: [80, 100, 60, 50, 50, 50, 50, 50], paddingTop: 20 });
    expect(wrapper.vm.getItemTop(2)).toBe(200);
    expect(wrapper.vm.getDropInfoByOffset(210)).toEqual({ index: 2, position: "top" });
    expect(wrapper.vm.getDropInfoByOffset(240)).toEqual({ index: 2, position: "bottom" });
    const scroll = wrapper.vm.scrollRef!;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 490 },
      clientHeight: { configurable: true, value: 100 },
    });
    scroll.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
      scroll.scrollTop = typeof options === "number" ? options : (options?.top ?? 0);
    });
    wrapper.vm.scrollToIndex(2);
    expect(scroll.scrollTo).toHaveBeenCalledWith({ top: 180, behavior: "auto" });
    scroll.scrollTop = 0;
    expect(await wrapper.vm.restoreScrollTop(500, false)).toBe(false);
    expect(await wrapper.vm.restoreScrollTop(180, false)).toBe(true);
    expect(wrapper.vm.getScrollTop()).toBe(180);
    wrapper.unmount();
  });

  it("已经离开渲染范围的行不会再写入高度缓存", async () => {
    const wrapper = await mountDynamic();
    const row = wrapper.find('[data-index="0"]').element;
    const observer = TestResizeObserver.instances.find((instance) => instance.targets.has(row))!;
    const scroll = wrapper.find(".s-page-scroll");
    scroll.element.scrollTop = 200;
    await scroll.trigger("scroll");
    await vi.advanceTimersByTimeAsync(20);
    expect(observer.targets.has(row)).toBe(false);
    observer.deliver([[row, 200]]);
    expect(wrapper.vm.getItemTop(4)).toBe(200);
    expect(observer.targets.size).toBe(wrapper.findAll("[data-index]").length);
    wrapper.unmount();
  });

  it("追加保留原行测量，删除与清空后不保留多余索引", async () => {
    const wrapper = await mountDynamic();
    resizeRows([[wrapper.find('[data-index="0"]').element, 80]]);
    await wrapper.setProps({ items: [...wrapper.props("items"), { id: 8 }] });
    expect(wrapper.vm.getItemTop(8)).toBe(430);
    await wrapper.setProps({ items: wrapper.props("items").slice(0, 2) });
    expect(wrapper.vm.contentRef?.parentElement?.style.height).toBe("130px");
    await wrapper.setProps({ items: [] });
    expect(wrapper.findAll("[data-index]")).toHaveLength(0);
    expect(TestResizeObserver.instances.every((observer) => observer.targets.size === 0)).toBe(
      true,
    );
    wrapper.unmount();
  });

  it("精确行高与固定模式切换时暂停测量，返回动态模式重新观察复用节点", async () => {
    const wrapper = await mountDynamic();
    const row = wrapper.find('[data-index="0"]').element;
    resizeRows([[row, 80]]);
    await wrapper.setProps({ exactItemHeights: [70, 90, 50, 50, 50, 50, 50, 50] });
    expect(wrapper.vm.getItemTop(2)).toBe(160);
    expect(TestResizeObserver.instances.every((observer) => observer.targets.size === 0)).toBe(
      true,
    );
    await wrapper.setProps({ exactItemHeights: [40, 60, 50, 50, 50, 50, 50, 50] });
    expect(wrapper.vm.getItemTop(2)).toBe(100);
    await wrapper.setProps({ itemFixed: true, exactItemHeights: undefined, itemHeight: 60 });
    expect(wrapper.vm.getItemTop(2)).toBe(120);
    await wrapper.setProps({ itemFixed: false });
    resizeRows([[row, 100]]);
    await nextTick();
    expect(wrapper.vm.getItemTop(1)).toBe(100);
    expect(wrapper.vm.getItemTop(2)).toBe(160);
    wrapper.unmount();
  });

  it("相同 key 的节点复用到新索引后再次测量", async () => {
    const wrapper = await mountDynamic();
    const first = wrapper.find('[data-index="0"]').element;
    const second = wrapper.find('[data-index="1"]').element;
    resizeRows([
      [first, 80],
      [second, 60],
    ]);
    await wrapper.setProps({
      items: [
        wrapper.props("items")[1],
        wrapper.props("items")[0],
        ...wrapper.props("items").slice(2),
      ],
    });
    expect(wrapper.find('[data-index="0"]').element).toBe(second);
    resizeRows([
      [second, 60],
      [first, 80],
    ]);
    await nextTick();
    expect(wrapper.vm.getItemTop(1)).toBe(60);
    expect(wrapper.vm.getItemTop(2)).toBe(140);
    wrapper.unmount();
  });

  it("卸载释放当前观察关系并取消尚未执行的范围更新", async () => {
    const wrapper = await mountDynamic();
    resizeRows([[wrapper.find('[data-index="0"]').element, 80]]);
    expect(TestResizeObserver.instances.some((observer) => observer.targets.size > 0)).toBe(true);
    wrapper.unmount();
    expect(TestResizeObserver.instances.every((observer) => observer.disconnected)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
