import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("../plugins/http", () => ({ httpPlugin: { request: mocks.request } }));

import { isRegistryUrl, mergeMarketIndexes, parseMarketIndex } from "@shared/utils/market";
import type { MarketPlugin } from "@shared/types/plugin";
import { fetchMarket } from "./net";

/** 造一条市场条目，默认字段齐全 */
const plugin = (id: string, extra: Partial<MarketPlugin> = {}): MarketPlugin => ({
  id,
  name: id,
  author: "author",
  version: "1.0.0",
  description: "",
  homepage: "",
  updateUrl: `https://example.com/${id}.js`,
  ...extra,
});

/** 构造一次成功的 http 响应 */
const ok = (body: string) => ({ status: 200, headers: {}, body });

/** 构造一次失败的 http 响应 */
const fail = () => ({ status: 500, headers: {}, body: "" });

beforeEach(() => {
  mocks.request.mockReset();
});

describe("isRegistryUrl", () => {
  it("接受 https 且以 registry.json 结尾的地址", () => {
    expect(
      isRegistryUrl(
        "https://raw.githubusercontent.com/LiuyeStudio/SPlayer-Plugins/registry/registry.json",
      ),
    ).toBe(true);
  });

  it("拒绝非 registry.json 结尾的地址", () => {
    expect(isRegistryUrl("https://example.com/plugins/foo.js")).toBe(false);
  });

  it("拒绝明文 http，但放行 loopback", () => {
    expect(isRegistryUrl("http://example.com/registry.json")).toBe(false);
    expect(isRegistryUrl("http://127.0.0.1:8080/registry.json")).toBe(true);
    expect(isRegistryUrl("http://localhost/registry.json")).toBe(true);
  });

  it("拒绝无法解析的地址", () => {
    expect(isRegistryUrl("not a url")).toBe(false);
  });
});

describe("parseMarketIndex", () => {
  it("丢弃缺少 id 或 updateUrl 的条目", () => {
    const body = JSON.stringify({
      plugins: [
        plugin("keep"),
        { ...plugin("no-url"), updateUrl: "" },
        { ...plugin("no-id"), id: "" },
      ],
    });
    expect(parseMarketIndex(body).map((item) => item.id)).toEqual(["keep"]);
  });

  it("只透传已知的 kind 取值", () => {
    const body = JSON.stringify({
      plugins: [plugin("a", { kind: "source" }), plugin("b", { kind: "weird" as never })],
    });
    const [first, second] = parseMarketIndex(body);
    expect(first.kind).toBe("source");
    expect(second.kind).toBeUndefined();
  });

  it("plugins 不是数组时返回空列表", () => {
    expect(parseMarketIndex(JSON.stringify({ plugins: null }))).toEqual([]);
  });

  it("id 统一小写并去空白，与安装时的规范化一致", () => {
    const body = JSON.stringify({ plugins: [plugin(" zxaBinbina.sptl ")] });
    expect(parseMarketIndex(body)[0].id).toBe("zxabinbina.sptl");
  });
});

describe("mergeMarketIndexes", () => {
  it("同一 id 保留靠前索引里的条目", () => {
    const merged = mergeMarketIndexes([
      [plugin("a", { version: "2.0.0" })],
      [plugin("a", { version: "1.0.0" }), plugin("b")],
    ]);
    expect(merged.map((item) => `${item.id}@${item.version}`)).toEqual(["a@2.0.0", "b@1.0.0"]);
  });

  it("id 只有大小写不同的条目视为同一插件", () => {
    const merged = mergeMarketIndexes([
      [plugin("zxaBinbina.sptl", { version: "2.0.0" })],
      [plugin("zxabinbina.sptl", { version: "1.0.0" })],
    ]);
    expect(merged.map((item) => item.version)).toEqual(["2.0.0"]);
  });
});

describe("fetchMarket", () => {
  it("合并多个索引，单个索引失败只记录错误", async () => {
    mocks.request.mockImplementation(({ url }: { url: string }) => {
      if (url.includes("broken")) return Promise.resolve(fail());
      return Promise.resolve(ok(JSON.stringify({ plugins: [plugin("a"), plugin("b")] })));
    });

    const result = await fetchMarket([
      "https://one.example.com/registry.json",
      "https://broken.example.com/registry.json",
    ]);

    expect(result.plugins.map((item) => item.id)).toEqual(["a", "b"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].url).toBe("https://broken.example.com/registry.json");
    expect(result.errors[0].message).toContain("500");
  });

  it("索引内容不是合法 JSON 时记为错误", async () => {
    mocks.request.mockResolvedValue(ok("<html>not json</html>"));
    const result = await fetchMarket(["https://one.example.com/registry.json"]);
    expect(result.plugins).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toContain("invalid market index");
  });

  it("并发拉取全部索引", async () => {
    mocks.request.mockResolvedValue(ok(JSON.stringify({ plugins: [plugin("a")] })));
    await fetchMarket([
      "https://one.example.com/registry.json",
      "https://two.example.com/registry.json",
      "https://three.example.com/registry.json",
    ]);
    expect(mocks.request).toHaveBeenCalledTimes(3);
  });
});
