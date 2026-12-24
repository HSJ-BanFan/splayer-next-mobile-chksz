import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import SImg from "./SImg.vue";

enableAutoUnmount(afterEach);

/** 为模拟的已加载图片补上原生尺寸字段 */
const markImageReady = (image: HTMLImageElement, width = 300): void => {
  Object.defineProperty(image, "complete", { configurable: true, value: true });
  Object.defineProperty(image, "naturalWidth", { configurable: true, value: width });
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SImg 异步封面", () => {
  it("load 早于像素解码完成时继续显示占位图", async () => {
    let finishDecode: (() => void) | undefined;
    const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishDecode = resolve;
        }),
    );
    const wrapper = mount(SImg, { props: { src: "https://cdn.test/cover.jpg", alt: "封面" } });
    const cover = wrapper.get("[data-cover-image]");
    markImageReady(cover.element as HTMLImageElement);

    await cover.trigger("load");
    await flushPromises();

    expect(decode).toHaveBeenCalledOnce();
    expect(cover.classes()).toContain("opacity-0");
    expect(wrapper.findAll("img")).toHaveLength(2);
    expect(wrapper.emitted("load")).toBeUndefined();

    finishDecode?.();
    await flushPromises();

    expect(cover.classes()).toContain("opacity-100");
    expect(wrapper.emitted("load")).toHaveLength(1);
    expect(wrapper.emitted("load")?.[0]?.[0]).toBe(cover.element);
  });

  it("解码失败时保留占位图且不发送 load", async () => {
    vi.spyOn(HTMLImageElement.prototype, "decode").mockRejectedValue(
      new DOMException("decode failed", "EncodingError"),
    );
    const wrapper = mount(SImg, { props: { src: "https://cdn.test/broken.jpg" } });
    const cover = wrapper.get("[data-cover-image]");
    markImageReady(cover.element as HTMLImageElement);

    await cover.trigger("load");
    await flushPromises();

    expect(cover.classes()).toContain("opacity-0");
    expect(wrapper.findAll("img")).toHaveLength(2);
    expect(wrapper.emitted("load")).toBeUndefined();
  });

  it("解码器短暂失败后由共享重试恢复，成功前不展示封面", async () => {
    const decode = vi
      .spyOn(HTMLImageElement.prototype, "decode")
      .mockRejectedValueOnce(new DOMException("decoder busy", "EncodingError"))
      .mockResolvedValueOnce(undefined);
    const wrapper = mount(SImg, { props: { src: "https://cdn.test/retry.jpg" } });
    const cover = wrapper.get("[data-cover-image]");
    markImageReady(cover.element as HTMLImageElement);

    await cover.trigger("load");
    await flushPromises();
    expect(cover.classes()).toContain("opacity-0");
    expect(wrapper.emitted("load")).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 180));
    await flushPromises();

    expect(decode).toHaveBeenCalledTimes(2);
    expect(cover.classes()).toContain("opacity-100");
    expect(wrapper.emitted("load")).toHaveLength(1);
  });

  it("切换地址后忽略上一张图片迟到的解码结果", async () => {
    let finishOldDecode: (() => void) | undefined;
    vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishOldDecode = resolve;
        }),
    );
    const wrapper = mount(SImg, { props: { src: "https://cdn.test/old.jpg" } });
    const oldCover = wrapper.get("[data-cover-image]");
    markImageReady(oldCover.element as HTMLImageElement);
    await oldCover.trigger("load");

    await wrapper.setProps({ src: "https://cdn.test/new.jpg" });
    const newCover = wrapper.get("[data-cover-image]");
    expect(newCover.element).not.toBe(oldCover.element);

    finishOldDecode?.();
    await flushPromises();

    expect(newCover.classes()).toContain("opacity-0");
    expect(wrapper.emitted("load")).toBeUndefined();
  });

  it("解码连续失败时停止重试并保持占位图", async () => {
    vi.useFakeTimers();
    const decode = vi
      .spyOn(HTMLImageElement.prototype, "decode")
      .mockRejectedValue(new DOMException("decoder unavailable", "EncodingError"));
    const wrapper = mount(SImg, { props: { src: "https://cdn.test/corrupt.jpg" } });
    const cover = wrapper.get("[data-cover-image]");
    markImageReady(cover.element as HTMLImageElement);

    await cover.trigger("load");
    await flushPromises();
    expect(decode).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(120);
    await flushPromises();
    expect(decode).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(1200);
    expect(decode).toHaveBeenCalledTimes(2);
    expect(cover.classes()).toContain("opacity-0");
    expect(wrapper.findAll("img")).toHaveLength(2);
  });

  it("网络持续失败只重新挂载两次，不形成循环", async () => {
    vi.useFakeTimers();
    const src = "https://cdn.test/missing.jpg";
    const wrapper = mount(SImg, { props: { src } });
    const cover = wrapper.get("[data-cover-image]");
    const setAttribute = vi.spyOn(HTMLImageElement.prototype, "setAttribute");
    const reloadCount = (): number =>
      setAttribute.mock.calls.filter(([name, value]) => name === "src" && value === src).length;

    await cover.trigger("error");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(120);
    expect(reloadCount()).toBe(1);

    await cover.trigger("error");
    await vi.advanceTimersByTimeAsync(120);
    expect(reloadCount()).toBe(2);
    expect(vi.getTimerCount()).toBe(0);

    await cover.trigger("error");
    await vi.advanceTimersByTimeAsync(1200);
    expect(reloadCount()).toBe(2);
    expect(cover.classes()).toContain("opacity-0");
    expect(wrapper.emitted("load")).toBeUndefined();
  });
});
