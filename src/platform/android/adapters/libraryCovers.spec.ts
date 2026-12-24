import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import { resolveTrackCover } from "@shared/utils/track";

const mocks = vi.hoisted(() => ({
  albumCover: vi.fn(),
  extractMetadata: vi.fn(),
}));

vi.mock("../plugins/library", () => ({
  libraryPlugin: { albumCover: mocks.albumCover },
  onScanProgress: vi.fn(),
}));

vi.mock("../plugins/player", () => ({
  playerPlugin: {
    extractMetadata: mocks.extractMetadata,
    getCoverRaw: vi.fn(),
    getCover: vi.fn(),
  },
}));

vi.mock("./dataStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./dataStore")>();
  return { ...actual, renderablePath: (path: string) => `local://${path}` };
});

import { withCovers } from "./libraryIndex";

/**
 * 创建本地曲目样本
 * @param id - 曲目标识
 * @param albumId - 专辑标识
 * @param cover - 已写入曲目自身的封面
 * @returns 测试用曲目
 */
const localTrack = (id: string, albumId: string, cover?: string): Track => ({
  id,
  source: "local",
  title: id,
  artists: [],
  album: { id: albumId, name: `album-${albumId}` },
  duration: 180000,
  path: `/music/${albumId}/${id}.flac`,
  cover,
});

describe("本地曲目各自解析封面", () => {
  beforeEach(() => {
    mocks.albumCover.mockReset();
    mocks.extractMetadata.mockReset();
  });

  it("有自身封面时保留，只有确实没有自身封面的曲目才回退专辑，两者都无则留空", async () => {
    mocks.albumCover.mockImplementation(async ({ albumId }: { albumId: string }) =>
      albumId === "album-with-art" ? { path: "/artwork/album.jpg" } : { path: "" },
    );
    mocks.extractMetadata.mockResolvedValue({});
    const own = localTrack("own", "album-with-art", "https://img.example.com/song.jpg");
    const fallback = localTrack("fallback", "album-with-art");
    const empty = localTrack("empty", "album-without-art");

    const [resolvedOwn, resolvedFallback, resolvedEmpty] = await withCovers([own, fallback, empty]);

    expect(resolvedOwn.cover).toBe("https://img.example.com/song.jpg");
    expect(resolvedOwn.album?.cover).toBe("local:///artwork/album.jpg");
    expect(resolvedFallback.cover).toBeUndefined();
    expect(resolvedFallback.album?.cover).toBe("local:///artwork/album.jpg");
    expect(resolveTrackCover(resolvedFallback)).toBe("local:///artwork/album.jpg");
    expect(resolvedEmpty.cover).toBeUndefined();
    expect(resolvedEmpty.album?.cover).toBeUndefined();
    expect(resolveTrackCover(resolvedEmpty)).toBeUndefined();
  });

  it("从文件解析到自身内嵌图后优先使用它，不被专辑图覆盖", async () => {
    mocks.albumCover.mockResolvedValue({ path: "/artwork/album-c.jpg" });
    mocks.extractMetadata.mockResolvedValue({ coverPath: "/embedded/single-c.jpg" });
    const track = localTrack("embedded", "album-c");

    const [resolved] = await withCovers([track]);

    expect(mocks.extractMetadata).toHaveBeenCalledWith({ url: track.path });
    expect(resolved.cover).toBe("local:///embedded/single-c.jpg");
    expect(resolved.coverOriginal).toBe("local:///embedded/single-c.jpg");
    expect(resolved.album?.cover).toBe("local:///artwork/album-c.jpg");
    expect(resolveTrackCover(resolved)).toBe("local:///embedded/single-c.jpg");
    expect(resolveTrackCover(resolved, "original")).toBe("local:///embedded/single-c.jpg");
  });

  it("大批量读取超过渲染缓存上限后，本批每首歌仍保留各自封面", async () => {
    mocks.albumCover.mockImplementation(async ({ albumId }: { albumId: string }) => ({
      path: `/artwork/${albumId}.jpg`,
    }));
    mocks.extractMetadata.mockImplementation(async ({ url }: { url: string }) => ({
      coverPath: `/embedded/${url.split("/").pop()}.jpg`,
    }));
    const list = Array.from({ length: 1100 }, (_, index) =>
      localTrack(`song-${index}`, `album-${index}`),
    );

    const resolved = await withCovers(list);

    expect(resolved).toHaveLength(1100);
    resolved.forEach((track, index) => {
      expect(track.cover).toBe(`local:///embedded/song-${index}.flac.jpg`);
      expect(track.album?.cover).toBe(`local:///artwork/album-${index}.jpg`);
    });
  });

  it("内嵌封面瞬时读取失败不写负缓存，下一次请求可以恢复", async () => {
    mocks.albumCover.mockResolvedValue({ path: "/artwork/album-retry.jpg" });
    mocks.extractMetadata.mockRejectedValueOnce(new Error("native busy"));
    const track = localTrack("retry", "album-retry");

    const [failed] = await withCovers([track]);
    expect(failed.cover).toBeUndefined();
    expect(resolveTrackCover(failed)).toBe("local:///artwork/album-retry.jpg");

    mocks.extractMetadata.mockResolvedValueOnce({ coverPath: "/embedded/retry.jpg" });
    const [recovered] = await withCovers([track]);
    expect(recovered.cover).toBe("local:///embedded/retry.jpg");
    expect(mocks.extractMetadata).toHaveBeenCalledTimes(2);
  });

  it("确认没有内嵌封面时保留负缓存，不因重启前反复重建而丢失专辑回退", async () => {
    mocks.albumCover.mockResolvedValue({ path: "/artwork/album-empty.jpg" });
    mocks.extractMetadata.mockResolvedValue({});
    const track = localTrack("empty-cached", "album-empty");

    const [first] = await withCovers([track]);
    const [second] = await withCovers([track]);

    expect(first.cover).toBeUndefined();
    expect(second.cover).toBeUndefined();
    expect(second.album?.cover).toBe("local:///artwork/album-empty.jpg");
    expect(mocks.extractMetadata).toHaveBeenCalledTimes(1);
  });
});
