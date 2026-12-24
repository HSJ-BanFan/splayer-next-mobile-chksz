import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPluginSongDisplay } from "./songDisplayOnline";

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
}));

vi.mock("@/platform/android/online/plugin/provider", () => ({
  callPluginPlatform: mocks.call,
}));

describe("非网易云展示补全", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each([
    ["qqmusic", "song_info", { mid: "song-id" }],
    ["kugou", "song_detail", { hash: "song-id" }],
    ["kuwo", "song_detail", { rid: "song-id" }],
    ["migu", "song_detail", { songId: "song-id" }],
  ] as const)("%s 经声明能力派发并映射实际参数", async (source, name, params) => {
    mocks.call.mockResolvedValue({
      status: 404,
      body: { code: 404, message: "需要声明详情能力的插件" },
    });
    await expect(fetchPluginSongDisplay(source, "song-id")).resolves.toEqual({ failed: true });
    expect(mocks.call).toHaveBeenCalledExactlyOnceWith(source, name, params);
  });

  it("插件返回官方结构时复用展示转换，不触发旧官方接口", async () => {
    mocks.call.mockResolvedValue({
      status: 200,
      body: {
        code: 200,
        song: {
          id: "song-1",
          mid: "mid-1",
          name: "歌曲",
          artist: "歌手",
          album: "专辑",
          albumMid: "album-1",
          cover: "https://plugin.example/cover.jpg",
          duration: 180_000,
        },
      },
    });
    const result = await fetchPluginSongDisplay("qqmusic", "mid-1");
    expect(result.failed).toBeUndefined();
    expect(result.patch?.album).toMatchObject({ id: "album-1", name: "专辑" });
    expect(mocks.call).toHaveBeenCalledOnce();
  });

  it("插件异常或业务码失败时返回补全失败，不抛出异常", async () => {
    mocks.call.mockResolvedValueOnce({ status: 200, body: { code: 500 } });
    await expect(fetchPluginSongDisplay("kugou", "hash")).resolves.toEqual({ failed: true });
    mocks.call.mockRejectedValueOnce(new Error("network down"));
    await expect(fetchPluginSongDisplay("migu", "id")).resolves.toEqual({ failed: true });
    mocks.call.mockResolvedValueOnce({ status: 502, body: { code: 502 } });
    await expect(fetchPluginSongDisplay("kuwo", "rid")).resolves.toEqual({ failed: true });
  });
});
