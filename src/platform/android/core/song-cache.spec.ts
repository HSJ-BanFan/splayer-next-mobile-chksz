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
      finalUrl: "https://cdn.test/good.mp3",
    });
    const { songCache } = await import("./song-cache");
    const result = await songCache.fetch("track-ok", "netease", "https://cdn.test/good.mp3");

    expect(result).toBe("https://localhost/_capacitor_file_/cache/songs/good.mp3");
    expect(removePath).not.toHaveBeenCalled();
    expect(await songCache.lookup("track-ok")).toBe(
      "https://localhost/_capacitor_file_/cache/songs/good.mp3",
    );
  });
});
