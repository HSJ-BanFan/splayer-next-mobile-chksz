import { describe, expect, it, vi } from "vitest";
import { fetchAllPages } from "./pagination";

describe("酷狗分页硬边界", () => {
  it("缺失 total 时按满页继续，遇到短页结束并返回已取条目", async () => {
    const requestPage = vi.fn(async (page: number) => ({
      items: page < 3 ? ["a", "b"] : ["c"],
    }));
    await expect(fetchAllPages(requestPage, 2)).resolves.toEqual({
      items: ["a", "b", "a", "b", "c"],
      total: 5,
    });
    expect(requestPage).toHaveBeenCalledTimes(3);
  });

  it("异常 total 在请求前即拒绝，包括负数、非整数、空串、空值和超上限值", async () => {
    for (const total of [-1, 1.5, NaN, Infinity, "abc", "", "   ", null, {}, 20_001, "1e9"]) {
      const requestPage = vi.fn(async () => ({ items: ["a"], total: total as number }));
      await expect(fetchAllPages(requestPage, 1), String(total)).rejects.toThrow(
        /KG 列表(总数异常|超过 20000 条上限)/,
      );
      expect(requestPage).toHaveBeenCalledTimes(1);
    }
  });

  it("total 小于首页实际条数时拒绝，不用截断掩盖异常", async () => {
    const requestPage = vi.fn(async () => ({ items: ["a", "b"], total: 1 }));
    await expect(fetchAllPages(requestPage, 2)).rejects.toThrow("KG 列表总数异常");
  });

  it("已知 total 时按并发上限批量取页、校验缺页并在最后裁剪", async () => {
    let active = 0;
    let peak = 0;
    const requestPage = vi.fn(async (page: number) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { items: [`${page}-1`, `${page}-2`], total: 7 };
    });

    const result = await fetchAllPages(requestPage, 2);
    expect(peak).toBe(3);
    expect(result.total).toBe(7);
    expect(result.items).toHaveLength(7);
    expect(requestPage.mock.calls.map(([page]) => page)).toEqual([1, 2, 3, 4]);
  });

  it("已知 total 但任一分页缺条目时提示重试，不返回残缺列表", async () => {
    const requestPage = vi.fn(async (page: number) => ({
      items: page === 2 ? [] : ["a", "b"],
      total: 6,
    }));
    await expect(fetchAllPages(requestPage, 2)).rejects.toThrow("KG 列表数据不完整");
  });

  it("已知 total 声明的页数超过上限时拒绝", async () => {
    const requestPage = vi.fn(async () => ({ items: ["a"], total: 10_001 }));
    await expect(fetchAllPages(requestPage, 100)).rejects.toThrow("KG 列表超过 100 页上限");
  });

  it("缺失 total 且始终返回满页时在 100 页停止", async () => {
    const requestPage = vi.fn(async (page: number) => ({ items: [page] }));
    await expect(fetchAllPages(requestPage, 1)).rejects.toThrow("KG 列表超过 100 页上限");
    expect(requestPage).toHaveBeenCalledTimes(100);
  });

  it("拒绝异常单页条数、非数组条目、超页大小条目和非法 pageSize", async () => {
    await expect(
      fetchAllPages(
        vi.fn(async () => ({ items: ["a", "b"], total: 2 })),
        1,
      ),
    ).rejects.toThrow("KG 列表分页数据异常");
    await expect(
      fetchAllPages(
        vi.fn(async () => ({ items: "bad" as unknown as string[] })),
        2,
      ),
    ).rejects.toThrow("KG 列表分页数据异常");
    await expect(fetchAllPages(vi.fn(), 0)).rejects.toThrow("KG 列表单页条数异常");
    await expect(fetchAllPages(vi.fn(), 1.5)).rejects.toThrow("KG 列表单页条数异常");
  });

  it("total 为零直接返回空列表", async () => {
    await expect(
      fetchAllPages(
        vi.fn(async () => ({ items: [], total: 0 })),
        50,
      ),
    ).resolves.toEqual({
      items: [],
      total: 0,
    });
  });
});
