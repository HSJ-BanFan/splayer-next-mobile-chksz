import { beforeEach, describe, expect, it, vi } from "vitest";

/** 原生目录里的封面文件信息 */
interface CoverDirectoryEntry {
  path: string;
  name: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: number;
}

const mocks = vi.hoisted(() => ({
  convertFileSrc: vi.fn((path: string) => `http://_capacitor_file_${path}`),
  request: vi.fn(),
  remove: vi.fn<(options: { path: string }) => Promise<void>>(async () => undefined),
  getPaths: vi.fn(async () => ({
    data: "/data",
    cache: "/cache",
    logs: "/logs",
    database: "/database",
  })),
  list: vi.fn<() => Promise<{ entries: CoverDirectoryEntry[] }>>(async () => ({ entries: [] })),
}));

vi.mock("@capacitor/core", () => ({ Capacitor: { convertFileSrc: mocks.convertFileSrc } }));
vi.mock("../../plugins/http", () => ({ httpPlugin: { request: mocks.request } }));
vi.mock("../../plugins/store", () => ({
  storePlugin: {
    getPaths: mocks.getPaths,
    list: mocks.list,
    remove: mocks.remove,
  },
}));

/** 重新加载封面模块，模拟应用重启后的空内存缓存 */
const loadCovers = async () => {
  vi.resetModules();
  return import("./covers");
};

/** 取得当前下载调用对应的封面文件路径 */
const downloadedCoverPaths = (): string[] =>
  mocks.request.mock.calls.map((call) => {
    const options = call[0] as { saveTo: { filename: string } };
    return `/cache/${options.saveTo.filename}.jpg`;
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.list.mockResolvedValue({ entries: [] });
  mocks.request.mockImplementation(async (options: { saveTo: { filename: string } }) => ({
    savedPath: `/cache/${options.saveTo.filename}.jpg`,
  }));
});

describe("Android 流媒体封面缓存", () => {
  it("启动时连续补齐多个列表后，返回的本地封面仍未被淘汰", async () => {
    const { hydrateStreamingCovers, resolveStreamingCover } = await loadCovers();
    const makeItems = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        cover: `https://music.test/${prefix}/${index}.jpg`,
      }));
    const resolve = (source: string) =>
      resolveStreamingCover(source, async () => `https://music.test/remote?${source}`);

    const songs = await hydrateStreamingCovers(makeItems("song", 300), resolve);
    const albums = await hydrateStreamingCovers(makeItems("album", 300), resolve);
    const playlists = await hydrateStreamingCovers(makeItems("playlist", 300), resolve);
    const artists = await hydrateStreamingCovers(makeItems("artist", 60), resolve, 60);

    expect(songs.every((item) => item.cover?.startsWith("http://_capacitor_file_"))).toBe(true);
    expect(albums.every((item) => item.cover?.startsWith("http://_capacitor_file_"))).toBe(true);
    expect(playlists.every((item) => item.cover?.startsWith("http://_capacitor_file_"))).toBe(true);
    expect(artists.every((item) => item.cover?.startsWith("http://_capacitor_file_"))).toBe(true);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("重启后直接复用磁盘上已有的同源封面", async () => {
    const source = "streaming-cover://image?serverId=s1&coverId=c1&size=300&tag=v1";
    let covers = await loadCovers();
    await covers.resolveStreamingCover(source, async () => "https://music.test/cover.jpg");
    const savedPath = `/cache/${mocks.request.mock.calls[0][0].saveTo.filename}.jpg`;
    expect(mocks.request).toHaveBeenCalledOnce();

    mocks.request.mockClear();
    mocks.list.mockResolvedValue({
      entries: [
        { path: savedPath, name: "cover.jpg", isDirectory: false, size: 100, modifiedAt: 1 },
      ],
    });
    covers = await loadCovers();
    const loadRemote = vi.fn(async () => "https://music.test/fresh.jpg");

    await expect(covers.resolveStreamingCover(source, loadRemote)).resolves.toBe(
      `http://_capacitor_file_${savedPath}`,
    );
    expect(loadRemote).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("历史遗留封面超过上限时先淘汰最旧文件，新下载后仍守住上限", async () => {
    const entries = Array.from({ length: 2050 }, (_, index) => ({
      path: `/cache/streaming-covers/old-${index}.jpg`,
      name: `old-${index}.jpg`,
      isDirectory: false,
      size: 100,
      modifiedAt: index,
    }));
    mocks.list.mockResolvedValue({ entries });
    const covers = await loadCovers();

    await covers.resolveStreamingCover(
      "streaming-cover://image?serverId=s1&coverId=new&size=300&tag=v2",
      async () => "https://music.test/new.jpg",
    );

    expect(mocks.remove.mock.calls.map(([options]) => options.path)).toEqual([
      "/cache/streaming-covers/old-0.jpg",
      "/cache/streaming-covers/old-1.jpg",
      "/cache/streaming-covers/old-2.jpg",
    ]);
  });

  it("首次解析缓存路径失败后，后续调用会重新扫描并复用磁盘封面", async () => {
    const sources = [
      "streaming-cover://image?serverId=s1&coverId=c1&size=300&tag=v1",
      "streaming-cover://image?serverId=s1&coverId=c2&size=300&tag=v1",
    ];
    const warm = await loadCovers();
    for (const source of sources)
      await warm.resolveStreamingCover(source, async () => "https://music.test/warm.jpg");
    const savedPaths = downloadedCoverPaths();
    mocks.request.mockClear();
    mocks.getPaths.mockClear();
    mocks.list.mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.getPaths.mockRejectedValueOnce(new Error("存储尚未就绪"));
    mocks.list.mockResolvedValue({
      entries: savedPaths.map((path, index) => ({
        path,
        name: `cover-${index}.jpg`,
        isDirectory: false,
        size: 100,
        modifiedAt: index,
      })),
    });
    const covers = await loadCovers();

    await expect(
      covers.resolveStreamingCover(sources[0], async () => "https://music.test/first.jpg"),
    ).resolves.toBe(`http://_capacitor_file_${savedPaths[0]}`);
    expect(mocks.getPaths).toHaveBeenCalledOnce();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.request).toHaveBeenCalledOnce();

    const loadRemote = vi.fn(async () => "https://music.test/fresh.jpg");
    await expect(covers.resolveStreamingCover(sources[1], loadRemote)).resolves.toBe(
      `http://_capacitor_file_${savedPaths[1]}`,
    );
    expect(mocks.getPaths).toHaveBeenCalledTimes(2);
    expect(mocks.list).toHaveBeenCalledOnce();
    expect(mocks.request).toHaveBeenCalledOnce();
    expect(loadRemote).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("目录扫描瞬态失败时并发调用只初始化一次，后续调用成功重试", async () => {
    const sources = ["a", "b", "c"].map(
      (coverId) => `streaming-cover://image?serverId=s1&coverId=${coverId}&size=300&tag=v1`,
    );
    const warm = await loadCovers();
    for (const source of sources)
      await warm.resolveStreamingCover(source, async () => "https://music.test/warm.jpg");
    const savedPaths = downloadedCoverPaths();
    mocks.request.mockClear();
    mocks.getPaths.mockClear();
    mocks.list.mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const entries = savedPaths.map((path, index) => ({
      path,
      name: `cover-${index}.jpg`,
      isDirectory: false,
      size: 100,
      modifiedAt: index,
    }));
    mocks.list.mockRejectedValueOnce(new Error("目录暂时不可读")).mockResolvedValue({ entries });
    const covers = await loadCovers();
    const loadRemote = vi.fn(async () => "https://music.test/fresh.jpg");

    const [first, second] = await Promise.all([
      covers.resolveStreamingCover(sources[0], loadRemote),
      covers.resolveStreamingCover(sources[1], loadRemote),
    ]);

    expect(first).toBe(`http://_capacitor_file_${savedPaths[0]}`);
    expect(second).toBe(`http://_capacitor_file_${savedPaths[1]}`);
    expect(mocks.getPaths).toHaveBeenCalledOnce();
    expect(mocks.list).toHaveBeenCalledOnce();
    expect(mocks.request).toHaveBeenCalledTimes(2);

    await expect(covers.resolveStreamingCover(sources[2], loadRemote)).resolves.toBe(
      `http://_capacitor_file_${savedPaths[2]}`,
    );
    expect(mocks.getPaths).toHaveBeenCalledTimes(2);
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.request).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
