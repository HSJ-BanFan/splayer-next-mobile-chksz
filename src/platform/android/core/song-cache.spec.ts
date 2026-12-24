import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  resolve: vi.fn(),
  exists: vi.fn(),
  removePath: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    convertFileSrc: (path: string) => `https://localhost/_capacitor_file_${path}`,
  },
  registerPlugin: vi.fn(),
}));

vi.mock("../adapters/streaming", () => ({
  resolveStreamingPlaybackSource: state.resolve,
}));

vi.mock("../plugins/http", () => ({
  httpPlugin: { request: state.request },
}));

vi.mock("../plugins/store", () => ({
  storePlugin: { exists: state.exists },
}));

vi.mock("./json-file", () => ({
  removePath: state.removePath,
}));

vi.mock("./paths", () => ({
  cachePath: async (...segments: string[]) => `/cache/${segments.join("/")}`,
}));

import { songCache } from "./song-cache";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const audioResponse = (savedPath: string, savedBytes = 12_345) => ({
  status: 200,
  headers: { "Content-Type": "audio/mpeg" },
  body: "",
  savedPath,
  savedBytes,
  finalUrl: "https://cdn.test/good.mp3",
});

describe("Android 歌曲缓存 HTTP 校验与并发隔离", () => {
  beforeEach(() => {
    localStorage.clear();
    state.request.mockReset();
    state.resolve.mockReset();
    state.exists.mockReset().mockResolvedValue({ exists: true });
    state.removePath.mockReset().mockResolvedValue(undefined);
  });

  it("非 2xx 响应不入缓存索引并清理临时落盘文件", async () => {
    state.request.mockResolvedValueOnce({
      status: 403,
      headers: { "Content-Type": "text/html" },
      body: "",
      savedPath: "/cache/songs/bad.mp3",
      finalUrl: "https://cdn.test/bad.mp3",
    });

    const result = await songCache.fetch("track-403", "netease", "https://cdn.test/bad.mp3");

    expect(result).toBeNull();
    expect(state.removePath).toHaveBeenCalledWith("/cache/songs/bad.mp3");
    expect(localStorage.getItem("splayer:song-cache")).toBeNull();
  });

  it("200 但响应头是 JSON/HTML 错误页时不入缓存并删除落盘文件", async () => {
    state.request.mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: "",
      savedPath: "/cache/songs/json-err.mp3",
      finalUrl: "https://cdn.test/json-err.mp3",
    });

    const result = await songCache.fetch("track-json", "netease", "https://cdn.test/json-err.mp3");

    expect(result).toBeNull();
    expect(state.removePath).toHaveBeenCalledWith("/cache/songs/json-err.mp3");
  });

  it("200 音频响应正常落盘并写入缓存索引", async () => {
    state.request.mockResolvedValueOnce(audioResponse("/cache/songs/good.mp3"));

    const result = await songCache.fetch("track-ok", "netease", "https://cdn.test/good.mp3");

    expect(result).toBe("https://localhost/_capacitor_file_/cache/songs/good.mp3");
    expect(state.removePath).not.toHaveBeenCalled();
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

    expect(await songCache.lookup("legacy-track")).toBeNull();
    expect(state.removePath).toHaveBeenCalledWith("/cache/songs/legacy.mp3");
    expect(state.exists).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("splayer:song-cache") ?? "{}")).toEqual({
      version: 2,
      entries: {},
    });
  });

  it("淘汰单条缓存后删除文件和索引，后续查询回到未命中", async () => {
    state.request.mockResolvedValueOnce(audioResponse("/cache/songs/corrupt.mp3", 2048));
    await songCache.fetch("track-corrupt", "netease", "https://cdn.test/corrupt.mp3");

    await songCache.evict?.("track-corrupt");

    expect(state.removePath).toHaveBeenCalledWith("/cache/songs/corrupt.mp3");
    expect(await songCache.lookup("track-corrupt")).toBeNull();
    expect(JSON.parse(localStorage.getItem("splayer:song-cache") ?? "{}")).toEqual({
      version: 2,
      entries: {},
    });
  });

  it("同一 cacheKey 并发拉取共享一个请求，完成后复用缓存索引", async () => {
    const gate = deferred<ReturnType<typeof audioResponse>>();
    state.request.mockReturnValueOnce(gate.promise);

    const first = songCache.fetch("key-a", "local", "https://example.com/a.mp3");
    const second = songCache.fetch("key-a", "local", "https://example.com/a.mp3");
    await vi.waitFor(() => expect(state.request).toHaveBeenCalledTimes(1));
    expect(state.request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://example.com/a.mp3",
        saveTo: expect.objectContaining({ suffix: ".mp3" }),
      }),
    );

    gate.resolve(audioResponse("/cache/songs/a.mp3"));
    await expect(Promise.all([first, second])).resolves.toEqual([
      "https://localhost/_capacitor_file_/cache/songs/a.mp3",
      "https://localhost/_capacitor_file_/cache/songs/a.mp3",
    ]);
    expect(state.removePath).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("splayer:song-cache")!)).toMatchObject({
      version: 2,
      entries: {
        "key-a": { path: "/cache/songs/a.mp3" },
      },
    });

    await expect(songCache.fetch("key-a", "local", "https://example.com/a.mp3")).resolves.toBe(
      "https://localhost/_capacitor_file_/cache/songs/a.mp3",
    );
    expect(state.request).toHaveBeenCalledTimes(1);
  });

  it("取消后重启同名下载时旧任务只清理自身文件且不删除新请求", async () => {
    const firstGate = deferred<ReturnType<typeof audioResponse>>();
    const secondGate = deferred<ReturnType<typeof audioResponse>>();
    state.request.mockReturnValueOnce(firstGate.promise).mockReturnValueOnce(secondGate.promise);

    const first = songCache.fetch("key-b", "local", "https://example.com/b.mp3");
    await vi.waitFor(() => expect(state.request).toHaveBeenCalledTimes(1));
    const firstFilename = (state.request.mock.calls[0][0] as { saveTo: { filename: string } })
      .saveTo.filename;

    await songCache.cancel("key-b");
    const second = songCache.fetch("key-b", "local", "https://example.com/b.mp3");
    await vi.waitFor(() => expect(state.request).toHaveBeenCalledTimes(2));
    const secondFilename = (state.request.mock.calls[1][0] as { saveTo: { filename: string } })
      .saveTo.filename;
    expect(secondFilename).not.toBe(firstFilename);

    firstGate.resolve(audioResponse("/cache/songs/b-old.mp3"));
    await expect(first).resolves.toBeNull();
    expect(state.removePath).toHaveBeenCalledTimes(1);
    expect(state.removePath).toHaveBeenCalledWith("/cache/songs/b-old.mp3");

    const third = songCache.fetch("key-b", "local", "https://example.com/b.mp3");
    await Promise.resolve();
    expect(state.request).toHaveBeenCalledTimes(2);

    secondGate.resolve(audioResponse("/cache/songs/b-new.mp3"));
    await expect(Promise.all([second, third])).resolves.toEqual([
      "https://localhost/_capacitor_file_/cache/songs/b-new.mp3",
      "https://localhost/_capacitor_file_/cache/songs/b-new.mp3",
    ]);
    expect(JSON.parse(localStorage.getItem("splayer:song-cache")!)).toMatchObject({
      version: 2,
      entries: {
        "key-b": { path: "/cache/songs/b-new.mp3" },
      },
    });
    expect(state.removePath).toHaveBeenCalledTimes(1);
  });

  it("取消后重试遇到 403 时只清理自身文件，不影响新下载写入索引", async () => {
    const firstGate = deferred<ReturnType<typeof audioResponse>>();
    const secondGate = deferred<ReturnType<typeof audioResponse>>();
    state.request.mockReturnValueOnce(firstGate.promise).mockReturnValueOnce(secondGate.promise);

    const first = songCache.fetch("key-d", "local", "https://example.com/d.mp3");
    await vi.waitFor(() => expect(state.request).toHaveBeenCalledTimes(1));
    await songCache.cancel("key-d");
    const second = songCache.fetch("key-d", "local", "https://example.com/d.mp3");
    await vi.waitFor(() => expect(state.request).toHaveBeenCalledTimes(2));

    secondGate.resolve(audioResponse("/cache/songs/d-new.mp3"));
    await expect(second).resolves.toBe("https://localhost/_capacitor_file_/cache/songs/d-new.mp3");

    firstGate.resolve({
      status: 403,
      headers: { "Content-Type": "text/html" },
      body: "",
      savedPath: "/cache/songs/d-old.mp3",
      savedBytes: 0,
      finalUrl: "https://example.com/d.mp3",
    });
    await expect(first).resolves.toBeNull();

    expect(state.removePath).toHaveBeenCalledTimes(1);
    expect(state.removePath).toHaveBeenCalledWith("/cache/songs/d-old.mp3");
    expect(JSON.parse(localStorage.getItem("splayer:song-cache")!)).toMatchObject({
      version: 2,
      entries: {
        "key-d": { path: "/cache/songs/d-new.mp3" },
      },
    });
  });

  it("流媒体地址解析期间取消后不再发起下载", async () => {
    const resolveGate = deferred<{ url: string; headers: Record<string, string> }>();
    state.resolve.mockReturnValueOnce(resolveGate.promise);

    const pending = songCache.fetch("key-c", "streaming", "streaming://server/song");
    await vi.waitFor(() => expect(state.resolve).toHaveBeenCalledTimes(1));
    await songCache.cancel("key-c");
    resolveGate.resolve({ url: "https://example.com/c.mp3", headers: { Authorization: "token" } });

    await expect(pending).resolves.toBeNull();
    expect(state.request).not.toHaveBeenCalled();
    expect(state.removePath).not.toHaveBeenCalled();
  });

  it("取消只影响指定 cacheKey 的请求", async () => {
    const gateA = deferred<ReturnType<typeof audioResponse>>();
    const gateB = deferred<ReturnType<typeof audioResponse>>();
    state.request.mockImplementation((options: { url: string }) =>
      options.url.endsWith("a.mp3") ? gateA.promise : gateB.promise,
    );

    const first = songCache.fetch("key-a2", "local", "https://example.com/a.mp3");
    const second = songCache.fetch("key-b2", "local", "https://example.com/b.mp3");
    await vi.waitFor(() => expect(state.request).toHaveBeenCalledTimes(2));

    await songCache.cancel("key-a2");
    gateB.resolve(audioResponse("/cache/songs/b2.mp3"));
    await expect(second).resolves.toBe("https://localhost/_capacitor_file_/cache/songs/b2.mp3");

    gateA.resolve(audioResponse("/cache/songs/a2.mp3"));
    await expect(first).resolves.toBeNull();
    expect(state.removePath).toHaveBeenCalledTimes(1);
    expect(state.removePath).toHaveBeenCalledWith("/cache/songs/a2.mp3");
  });
});
