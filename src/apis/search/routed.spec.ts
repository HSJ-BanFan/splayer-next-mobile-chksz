import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  songs: vi.fn(),
  albums: vi.fn(),
  artists: vi.fn(),
  playlists: vi.fn(),
}));
vi.mock("@/apis/search", () => ({
  searchSongs: mocks.songs,
  searchAlbums: mocks.albums,
  searchArtists: mocks.artists,
  searchPlaylists: mocks.playlists,
}));
import { searchWithRouting } from "./routed";

const qqFallback = {
  platform: "qqmusic" as const,
  preferences: { preferredPlatform: "qqmusic" as const, fallbackToNetease: true },
  providers: [],
};
const result = { items: [{ id: "1", title: "晴天" }], total: 1, hasMore: false };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("搜索路由", () => {
  it("主平台成功时保留请求平台和提供方解析结论", async () => {
    mocks.songs.mockResolvedValueOnce(result);
    await expect(searchWithRouting("songs", "晴天", 0, 30, qqFallback)).resolves.toEqual({
      ...result,
      resolution: {
        feature: "search",
        access: "available",
        platform: "qqmusic",
        providerId: "official:qqmusic",
        fallback: false,
      },
    });
  });

  it("主平台失败时保留错误，即使开启偏好也不改成网易云来源", async () => {
    mocks.albums.mockRejectedValueOnce(new Error("primary failed"));
    await expect(searchWithRouting("albums", "七里香", 0, 30, qqFallback)).rejects.toThrow(
      "primary failed",
    );
    expect(mocks.albums).toHaveBeenCalledExactlyOnceWith("qqmusic", "七里香", 0, 30);
  });

  it("关闭兜底时主平台失败直接抛原错误", async () => {
    mocks.artists.mockRejectedValueOnce(new Error("primary failed"));
    await expect(
      searchWithRouting("artists", "周杰伦", 0, 30, {
        ...qqFallback,
        preferences: { preferredPlatform: "qqmusic", fallbackToNetease: false },
      }),
    ).rejects.toThrow("primary failed");
    expect(mocks.artists).toHaveBeenCalledTimes(1);
  });

  it("列表搜索失败时不尝试其它平台并保留原错误", async () => {
    mocks.playlists.mockRejectedValueOnce(new Error("primary failed"));
    await expect(searchWithRouting("playlists", "华语", 0, 30, qqFallback)).rejects.toThrow(
      "primary failed",
    );
    expect(mocks.playlists).toHaveBeenCalledExactlyOnceWith("qqmusic", "华语", 0, 30);
  });
});
