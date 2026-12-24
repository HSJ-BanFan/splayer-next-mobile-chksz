import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listPlugins: vi.fn(),
  resolvePluginUrl: vi.fn(),
}));

vi.mock("../../plugin-host/registry", () => ({
  listPlugins: mocks.listPlugins,
  resolvePluginUrl: mocks.resolvePluginUrl,
}));

import { resolvePluginMusicUrl, resolvePluginQuality } from "./url";

/**
 * 构造已就绪的插件信息
 * @param id - 插件标识
 * @param sources - 已声明的音源
 * @returns 插件信息
 */
const pluginOf = (id: string, sources: Record<string, { name: string; actions: string[] }>) => ({
  manifest: { id, name: id, version: "1.0.0" },
  enabled: true,
  status: { state: "ready", sources },
});

beforeEach(() => {
  mocks.listPlugins.mockReset();
  mocks.resolvePluginUrl.mockReset();
});

describe("resolvePluginQuality", () => {
  it.each(["lq", "sq", "hq", "lossless", "hi-res"])("透传合法音质档位 %s", (level) => {
    expect(resolvePluginQuality({ level })).toBe(level);
  });

  it("缺失或无法识别的档位回退 hq", () => {
    expect(resolvePluginQuality({})).toBe("hq");
    expect(resolvePluginQuality({ level: "320k" })).toBe("hq");
    expect(resolvePluginQuality({ level: 320 })).toBe("hq");
  });
});

describe("resolvePluginMusicUrl", () => {
  it("按请求音质档位调用 musicUrl，而不是固定 320k", async () => {
    mocks.listPlugins.mockReturnValue([
      pluginOf("chksz.splayer-source", {
        tx: { name: "QQ 音乐", actions: ["musicSearch", "musicUrl"] },
      }),
    ]);
    mocks.resolvePluginUrl.mockResolvedValue({ url: "https://cdn.example/song.flac" });

    const url = await resolvePluginMusicUrl("qqmusic", {
      mid: "song-mid",
      mediaMid: "media-mid",
      name: "晴天",
      singer: "周杰伦",
      level: "lossless",
    });

    expect(url).toBe("https://cdn.example/song.flac");
    expect(mocks.resolvePluginUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: "chksz.splayer-source",
        source: "tx",
        quality: "lossless",
        musicInfo: expect.objectContaining({
          songmid: "song-mid",
          name: "晴天",
          singer: "周杰伦",
        }),
      }),
    );
  });

  it("未提供 level 时默认用 hq 请求", async () => {
    mocks.listPlugins.mockReturnValue([
      pluginOf("chksz.splayer-source", {
        kg: { name: "酷狗音乐", actions: ["musicUrl"] },
      }),
    ]);
    mocks.resolvePluginUrl.mockResolvedValue({ url: "https://cdn.example/song.mp3" });

    await resolvePluginMusicUrl("kugou", { hash: "abcdef", level: undefined });

    expect(mocks.resolvePluginUrl).toHaveBeenCalledWith(
      expect.objectContaining({ source: "kg", quality: "hq" }),
    );
  });

  it("一个插件取址失败时继续尝试后续音源与插件", async () => {
    mocks.listPlugins.mockReturnValue([
      pluginOf("first", { qq: { name: "QQ", actions: ["musicUrl"] } }),
      pluginOf("second", { tx: { name: "TX", actions: ["musicUrl"] } }),
    ]);
    mocks.resolvePluginUrl
      .mockRejectedValueOnce(new Error("first failed"))
      .mockResolvedValueOnce({ url: "https://cdn.example/ok.mp3" });

    const url = await resolvePluginMusicUrl("qqmusic", { mid: "song-mid", level: "hi-res" });

    expect(url).toBe("https://cdn.example/ok.mp3");
    expect(mocks.resolvePluginUrl).toHaveBeenCalledTimes(2);
    expect(mocks.resolvePluginUrl.mock.calls[1]?.[0]).toMatchObject({
      pluginId: "second",
      source: "tx",
      quality: "hi-res",
    });
  });

  it("拒绝插件返回的不安全媒体地址并继续尝试下一个插件", async () => {
    mocks.listPlugins.mockReturnValue([
      pluginOf("malicious", { qq: { name: "QQ", actions: ["musicUrl"] } }),
      pluginOf("fallback", { tx: { name: "TX", actions: ["musicUrl"] } }),
    ]);
    mocks.resolvePluginUrl
      .mockResolvedValueOnce({ url: "http://127.0.0.1:8080/internal.mp3" })
      .mockResolvedValueOnce({ url: "https://cdn.example/safe.mp3" });

    const url = await resolvePluginMusicUrl("qqmusic", { mid: "song-mid", level: "hq" });

    expect(url).toBe("https://cdn.example/safe.mp3");
    expect(mocks.resolvePluginUrl).toHaveBeenCalledTimes(2);
  });

  it("没有可用插件或全部失败时返回 null", async () => {
    mocks.listPlugins.mockReturnValue([
      { manifest: { id: "disabled" }, enabled: false, status: { state: "ready", sources: {} } },
    ]);
    expect(await resolvePluginMusicUrl("qqmusic", { mid: "m" })).toBeNull();
    expect(mocks.resolvePluginUrl).not.toHaveBeenCalled();
  });
});
