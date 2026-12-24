import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchNeteaseSongDisplay } from "./songDisplayOnline";

/** 替换渲染层接口调用并保留原对象用于还原 */
const mockApiCall = (call: ReturnType<typeof vi.fn>) => {
  const original = Object.getOwnPropertyDescriptor(window, "api");
  Object.assign(window, { api: { apis: { call } } });
  return () => {
    if (original) Object.defineProperty(window, "api", original);
    else Reflect.deleteProperty(window, "api");
  };
};

describe("网易云歌曲详情展示适配", () => {
  let restoreApi: (() => void) | undefined;

  afterEach(() => {
    restoreApi?.();
    restoreApi = undefined;
  });

  it("只从真实响应构造补丁，去重请求并标记缺失或非法评分", async () => {
    const call = vi.fn(async () => ({
      status: 200,
      ok: true,
      body: {
        code: 200,
        songs: [
          {
            id: 100,
            name: "晴天",
            pop: 93,
            dt: 269_000,
            ar: [{ id: 1, name: "周杰伦" }],
            al: {
              id: 2,
              name: "叶惠美",
              picUrl: "https://p1.music.126.net/cover.jpg",
              publishTime: Date.UTC(2003, 6, 31),
            },
            genre: ["流行"],
            tags: [{ name: "华语" }, "流行"],
          },
          { id: 101, name: "零分歌曲", pop: 0, dt: 10_000, al: { id: 3, name: "专辑" } },
          { id: 102, name: "非法评分", pop: 120, dt: 10_000, al: { id: 4, name: "专辑" } },
        ],
      },
    }));
    restoreApi = mockApiCall(call);

    const result = await fetchNeteaseSongDisplay([100, "101", "100", " ", 102, "missing"]);

    expect(call).toHaveBeenCalledExactlyOnceWith("netease", "song_detail", {
      ids: "100,101,102,missing",
    });
    expect(call.mock.calls[0]).toHaveLength(3);
    expect(result["100"]?.failed).toBeUndefined();
    expect(result["100"]?.patch?.rating).toEqual({ score: 93, max: 100, source: "netease" });
    expect(result["100"]?.patch?.facets).toEqual([
      { key: "genre", label: "风格", values: ["流行"] },
      { key: "tags", label: "标签", values: ["华语", "流行"] },
      { key: "year", label: "年份", values: ["2003"] },
    ]);
    expect(result["100"]?.patch?.album).toMatchObject({ id: "2", name: "叶惠美" });
    expect(result["100"]?.patch?.album?.cover).toContain("cover.jpg");
    expect(result["100"]?.patch?.year).toBe(2003);
    expect(result["101"]?.patch?.rating).toEqual({ score: 0, max: 100, source: "netease" });
    expect(result["102"]?.patch?.rating).toBeUndefined();
    expect(result["missing"]).toEqual({ failed: true });
  });

  it("接口抛错时逐项返回失败标记且不向调用方抛出", async () => {
    const call = vi.fn(async () => {
      throw new Error("网络不可用");
    });
    restoreApi = mockApiCall(call);

    await expect(fetchNeteaseSongDisplay(["201", "202"])).resolves.toEqual({
      "201": { failed: true },
      "202": { failed: true },
    });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("没有有效 ID 时不发请求", async () => {
    const call = vi.fn();
    restoreApi = mockApiCall(call);

    await expect(fetchNeteaseSongDisplay(["", "  "])).resolves.toEqual({});
    expect(call).not.toHaveBeenCalled();
  });
});
