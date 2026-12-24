import { nextTick } from "vue";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import type { SongDisplay } from "@shared/types/songDisplay";
import SongDisplayMeta from "@/components/song/SongDisplayMeta.vue";

enableAutoUnmount(afterEach);

/** 构造带基础专辑封面的曲目，只触发歌曲详情补全 */
const makeTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
  id,
  title: `歌曲 ${id}`,
  source: "netease",
  artists: [],
  duration: 200_000,
  album: { id: `album-${id}`, name: "基础专辑", cover: "base-cover.jpg" },
  ...overrides,
});

/** 构造网易云原始歌曲响应 */
const rawSong = (id: number, pop: number, genre: string): Record<string, unknown> => ({
  id,
  name: `歌曲 ${id}`,
  pop,
  dt: 200_000,
  ar: [{ id: 1, name: "测试歌手", picUrl: "avatar.jpg" }],
  al: { id: `album-${id}`, name: "云端专辑", picUrl: `https://cdn.test/${id}.jpg` },
  genre: [genre],
});

/** 构造成功响应 */
const okResponse = (songs: Array<Record<string, unknown>>) => ({
  status: 200,
  ok: true,
  body: { code: 200, songs },
});

/** 替换接口调用并保留原对象用于还原 */
const mockApiCall = (call: ReturnType<typeof vi.fn>) => {
  const original = Object.getOwnPropertyDescriptor(window, "api");
  Object.assign(window, { api: { apis: { call } } });
  return () => {
    if (original) Object.defineProperty(window, "api", original);
    else Reflect.deleteProperty(window, "api");
  };
};

/** 等待请求、响应式更新与模板重渲染完成 */
const settle = async (): Promise<void> => {
  await flushPromises();
  await nextTick();
};

/** 读取指定字段的展示值 */
const fieldValue = (wrapper: ReturnType<typeof mount>, field: "rating" | "facets"): string =>
  wrapper.get(`[data-field="${field}"] .song-display-meta__value`).text();

let restoreApi: (() => void) | undefined;

afterEach(() => {
  restoreApi?.();
  restoreApi = undefined;
  vi.restoreAllMocks();
});

describe("SongDisplayMeta 独立元信息展示", () => {
  it("补全中保留信息区并使用占位，完成后显示真实评分和分面", async () => {
    let finish!: (value: unknown) => void;
    const call = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    restoreApi = mockApiCall(call);
    const wrapper = mount(SongDisplayMeta, {
      props: { track: makeTrack("91001"), dense: true },
    });
    await settle();

    expect(call).toHaveBeenCalledTimes(1);
    expect(wrapper.classes()).toContain("mt-0.5");
    expect(wrapper.get('[data-field="rating"]').text()).toContain("评分");
    expect(wrapper.get('[data-field="facets"]').text()).toContain("分面");
    expect(fieldValue(wrapper, "rating")).toBe("…");
    expect(fieldValue(wrapper, "facets")).toBe("…");
    expect(wrapper.find(".song-display-meta__retry").exists()).toBe(false);

    finish(okResponse([rawSong(91001, 88, "流行")]));
    await settle();

    expect(fieldValue(wrapper, "rating")).toBe("88%");
    expect(fieldValue(wrapper, "facets")).toBe("风格：流行");
    expect(wrapper.get('[data-field="facets"] .song-display-meta__value').attributes("title")).toBe(
      "风格：流行",
    );
    expect(wrapper.find(".song-display-meta__retry").exists()).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("失败后显示暂无与重试入口，点击可立即重新补全", async () => {
    let offline = true;
    const call = vi.fn(async () => {
      if (offline) throw new Error("网络不可用");
      return okResponse([rawSong(91002, 60, "摇滚")]);
    });
    restoreApi = mockApiCall(call);
    const wrapper = mount(SongDisplayMeta, {
      props: { track: makeTrack("91002") },
    });
    await settle();

    expect(fieldValue(wrapper, "rating")).toBe("暂无");
    expect(fieldValue(wrapper, "facets")).toBe("暂无");
    const retry = wrapper.get(".song-display-meta__retry");
    expect(retry.element.tagName).toBe("BUTTON");
    expect(retry.attributes("type")).toBe("button");
    expect(retry.attributes("aria-label")).toBe("重试补全评分与分面");
    expect(retry.text()).toBe("重试");

    offline = false;
    await retry.trigger("click");
    await settle();

    expect(call).toHaveBeenCalledTimes(2);
    expect(fieldValue(wrapper, "rating")).toBe("60%");
    expect(fieldValue(wrapper, "facets")).toBe("风格：摇滚");
    expect(wrapper.find(".song-display-meta__retry").exists()).toBe(false);
  });

  it("关闭自动补全时仍显示占位，全屏 original 变体优先原始封面", async () => {
    const call = vi.fn();
    restoreApi = mockApiCall(call);
    const track = makeTrack("91003", {
      cover: "song-thumb.jpg",
      coverOriginal: "song-original.jpg",
      album: { id: "album-91003", name: "专辑", cover: "album-thumb.jpg" },
    });
    const wrapper = mount(SongDisplayMeta, {
      props: { track, variant: "original", autoFetch: false },
    });
    await settle();

    expect(call).not.toHaveBeenCalled();
    expect(fieldValue(wrapper, "rating")).toBe("暂无");
    expect(fieldValue(wrapper, "facets")).toBe("暂无");
    expect(wrapper.find(".song-display-meta__retry").exists()).toBe(false);
    const exposed = wrapper.vm as unknown as { display: SongDisplay };
    expect(exposed.display.coverCandidates[0]).toBe("song-original.jpg");
    expect(exposed.display.coverCandidates.indexOf("song-thumb.jpg")).toBeGreaterThan(0);
  });

  it("同一组件切换到另一首歌后按新身份展示，旧请求迟到也不串数据", async () => {
    const pending = new Map<string, (value: unknown) => void>();
    const call = vi.fn(
      (_platform: unknown, _action: unknown, params: { ids: string }) =>
        new Promise((resolve) => {
          pending.set(params.ids, resolve);
        }),
    );
    restoreApi = mockApiCall(call);
    const trackA = makeTrack("91004");
    const trackB = makeTrack("91005");
    const wrapper = mount(SongDisplayMeta, {
      props: { track: trackA },
    });
    await settle();
    expect(pending.has("91004")).toBe(true);

    await wrapper.setProps({ track: trackB });
    await settle();
    expect(pending.has("91005")).toBe(true);
    pending.get("91005")!(okResponse([rawSong(91005, 72, "电子")]));
    await settle();
    expect(fieldValue(wrapper, "rating")).toBe("72%");
    expect(fieldValue(wrapper, "facets")).toBe("风格：电子");

    pending.get("91004")!(okResponse([rawSong(91004, 11, "古典")]));
    await settle();
    expect(fieldValue(wrapper, "rating")).toBe("72%");
    expect(fieldValue(wrapper, "facets")).toBe("风格：电子");

    await wrapper.setProps({ track: trackA });
    await settle();
    expect(fieldValue(wrapper, "rating")).toBe("11%");
    expect(fieldValue(wrapper, "facets")).toBe("风格：古典");
    expect(call).toHaveBeenCalledTimes(2);
  });
});
