import { beforeEach, describe, expect, it, vi } from "vitest";

const httpRequest = vi.fn();
const removePath = vi.fn(async () => undefined);
const storeExists = vi.fn(async () => ({ exists: true }));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    convertFileSrc: (path: string) => `https://localhost/_capacitor_file_${path}`,
  },
  registerPlugin: vi.fn(),
}));

vi.mock("../plugins/http", () => ({
  httpPlugin: {
    request: httpRequest,
  },
}));

vi.mock("../plugins/store", () => ({
  storePlugin: {
    exists: storeExists,
  },
}));

vi.mock("./json-file", () => ({
  removePath,
}));

vi.mock("./paths", () => ({
  cachePath: vi.fn(async (sub: string) => `/cache/${sub}`),
}));

vi.mock("../adapters/streaming", () => ({
  resolveStreamingPlaybackSource: vi.fn(),
}));

describe("Android songCache HTTP 校验", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("非 2xx 响应不入缓存索引并清理临时落盘文件", async () => {
    httpRequest.mockResolvedValueOnce({
      status: 403,
      headers: { "Content-Type": "text/html" },
      body: "",
      savedPath: "/cache/songs/bad.mp3",
      finalUrl: "https://cdn.test/bad.mp3",
    });
    const { songCache } = await import("./song-cache");
    const result = await songCache.fetch("track-403", "netease", "https://cdn.test/bad.mp3");

    expect(result).toBeNull();
    expect(removePath).toHaveBeenCalledWith("/cache/songs/bad.mp3");
    expect(localStorage.getItem("splayer:song-cache")).toBeNull();
  });

  it("200 但响应头是 JSON/HTML 错误页时不入缓存并删除落盘文件", async () => {
    httpRequest.mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: "",
      savedPath: "/cache/songs/json-err.mp3",
      finalUrl: "https://cdn.test/json-err.mp3",
    });
    const { songCache } = await import("./song-cache");
    const result = await songCache.fetch("track-json", "netease", "https://cdn.test/json-err.mp3");

    expect(result).toBeNull();
    expect(removePath).toHaveBeenCalledWith("/cache/songs/json-err.mp3");
  });

  it("200 音频响应正常落盘并写入缓存索引", async () => {
    httpRequest.mockResolvedValueOnce({
      status: 200,
      headers: { "Content-Type": "audio/mpeg" },
      body: "",
      savedPath: "/cache/songs/good.mp3",
      savedBytes: 12_345,
      finalUrl: "https://cdn.test/good.mp3",
    });
    const { songCache } = await import("./song-cache");
    const result = await songCache.fetch("track-ok", "netease", "https://cdn.test/good.mp3");

    expect(result).toBe("https://localhost/_capacitor_file_/cache/songs/good.mp3");
    expect(removePath).not.toHaveBeenCalled();
    expect(await songCache.lookup("track-ok")).toBe(
      "https://localhost/_capacitor_file_/cache/songs/good.mp3",
    );
    expect(JSON.parse(localStorage.getItem("splayer:song-cache") ?? "{}")).toMatchObject({
      version: 2,
      entries: {
        "track-ok": { path: "/cache/songs/good.mp3", size: 12_345 },
      },
    });
  });

  it("旧版扁平索引迁移时删除未经校验的历史缓存文件", async () => {
    localStorage.setItem(
      "splayer:song-cache",
      JSON.stringify({
        "legacy-track": { path: "/cache/songs/legacy.mp3", size: 4096, at: 1 },
      }),
    );
    const { songCache } = await import("./song-cache");

    expect(await songCache.lookup("legacy-track")).toBeNull();
    expect(removePath).toHaveBeenCalledWith("/cache/songs/legacy.mp3");
    expect(storeExists).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("splayer:song-cache") ?? "{}")).toEqual({
      version: 2,
      entries: {},
    });
  });

  it("淘汰单条缓存后删除文件和索引，后续查询回到未命中", async () => {
    httpRequest.mockResolvedValueOnce({
      status: 200,
      headers: { "Content-Type": "audio/mpeg" },
      body: "",
      savedPath: "/cache/songs/corrupt.mp3",
      savedBytes: 2048,
      finalUrl: "https://cdn.test/corrupt.mp3",
    });
    const { songCache } = await import("./song-cache");
    await songCache.fetch("track-corrupt", "netease", "https://cdn.test/corrupt.mp3");

    await songCache.evict?.("track-corrupt");

    expect(removePath).toHaveBeenCalledWith("/cache/songs/corrupt.mp3");
    expect(await songCache.lookup("track-corrupt")).toBeNull();
    expect(JSON.parse(localStorage.getItem("splayer:song-cache") ?? "{}")).toEqual({
      version: 2,
      entries: {},
    });
  });
});
