import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import type { PluginRuntime } from "./runtime";

const mocks = vi.hoisted(() => ({
  callOn: vi.fn(),
  matchOnlineLyric: vi.fn(),
}));

vi.mock("./runtime", () => ({ callOn: mocks.callOn }));
vi.mock("../lyrics/online-fallback", () => ({ matchOnlineLyric: mocks.matchOnlineLyric }));

import { matchPluginCover, matchPluginLyric } from "./metadata";

/**
 * 构造测试用插件运行时
 * @param sources - 已登记的音源能力
 * @param id - 插件标识
 * @returns 插件运行时
 */
const runtimeOf = (
  sources: Record<string, { name: string; actions: string[] }> = {},
  id = "demo.plugin",
): PluginRuntime =>
  ({
    manifest: { id, name: "示例音源", version: "1.0.0", grant: [], apiLevel: 1, hash: "h" },
    status: { state: "ready", sources },
    sources,
  }) as unknown as PluginRuntime;

/**
 * 构造测试曲目
 * @param overrides - 覆盖字段
 * @returns 曲目
 */
const trackOf = (overrides: Partial<Track> = {}): Track => ({
  id: "song-mid",
  source: "qqmusic",
  title: "晴天",
  artists: [{ name: "周杰伦" }],
  album: { id: "album-1", name: "叶惠美" },
  duration: 269_000,
  ...overrides,
});

beforeEach(() => {
  mocks.callOn.mockReset();
  mocks.matchOnlineLyric.mockReset();
});

describe("matchPluginLyric", () => {
  it("用 { source, musicInfo } 包装调用 musicLyric，并接受只有 awlyric 的结果", async () => {
    mocks.callOn.mockResolvedValue({ awlyric: "[00:01.00]晴天" });
    const args = { pluginId: "demo.plugin", source: "tx", track: trackOf() };

    const result = await matchPluginLyric(
      args,
      runtimeOf({ tx: { name: "QQ", actions: ["musicLyric"] } }),
    );

    expect(mocks.callOn).toHaveBeenCalledWith(
      expect.anything(),
      "musicLyric",
      expect.objectContaining({
        source: "tx",
        musicInfo: expect.objectContaining({ songmid: "song-mid", name: "晴天" }),
      }),
    );
    expect(result).toEqual({
      ok: true,
      data: { lyric: "[00:01.00]晴天", awlyric: "[00:01.00]晴天" },
    });
    expect(mocks.matchOnlineLyric).not.toHaveBeenCalled();
  });

  it("插件曲目直接使用携带的 musicInfo", async () => {
    mocks.callOn.mockResolvedValue({ lyric: "[00:00.00]词" });
    const track = trackOf({
      id: "plugin:demo.plugin:tx:abc",
      source: "plugin",
      plugin: {
        pluginId: "demo.plugin",
        source: "tx",
        musicInfo: { id: "abc", name: "晴天", songmid: "abc" },
      },
    } as Partial<Track>);

    const result = await matchPluginLyric(
      { pluginId: "demo.plugin", source: "tx", track },
      runtimeOf({ tx: { name: "QQ", actions: ["musicLyric"] } }),
    );

    expect(result.ok).toBe(true);
    expect(mocks.callOn).toHaveBeenCalledWith(expect.anything(), "musicLyric", {
      source: "tx",
      musicInfo: { id: "abc", name: "晴天", songmid: "abc" },
    });
  });

  it("插件取词抛错时回退宿主在线歌词", async () => {
    mocks.callOn.mockRejectedValue(new Error("CHKSZ_METADATA_FAILED"));
    const fallback = { lyric: "[00:00.00]在线兜底", tlyric: "[00:00.00]fallback" };
    mocks.matchOnlineLyric.mockResolvedValue(fallback);
    const track = trackOf();

    const result = await matchPluginLyric(
      { pluginId: "demo.plugin", source: "tx", track },
      runtimeOf({ tx: { name: "QQ", actions: ["musicLyric"] } }),
    );

    expect(result).toEqual({ ok: true, data: fallback });
    expect(mocks.matchOnlineLyric).toHaveBeenCalledWith(track);
  });

  it("未声明 musicLyric 或插件没返回内容时回退在线歌词", async () => {
    mocks.matchOnlineLyric.mockResolvedValue({ lyric: "[00:00.00]兜底" });
    const args = { pluginId: "demo.plugin", source: "tx", track: trackOf() };

    const unsupported = await matchPluginLyric(args, runtimeOf());
    expect(unsupported.ok).toBe(true);
    expect(mocks.callOn).not.toHaveBeenCalled();

    mocks.callOn.mockResolvedValue({ lyric: "", awlyric: "" });
    const empty = await matchPluginLyric(
      args,
      runtimeOf({ tx: { name: "QQ", actions: ["musicLyric"] } }),
    );
    expect(empty).toEqual({ ok: true, data: { lyric: "[00:00.00]兜底" } });
  });

  it("在线兜底也无结果时返回 ok: false", async () => {
    mocks.matchOnlineLyric.mockResolvedValue(null);
    const result = await matchPluginLyric(
      { pluginId: "demo.plugin", source: "tx", track: trackOf() },
      runtimeOf(),
    );
    expect(result).toEqual({ ok: false, error: "no matching music info" });
  });
});

describe("matchPluginCover", () => {
  it("通过 musicSearch 匹配候选并过滤同名异歌手、时长差距过大与低相似度名称", async () => {
    const candidates = [
      { id: "wrong-artist", name: "不能说的秘密", singer: "林俊杰", durationMs: 269_000 },
      { id: "too-long", name: "不能说的秘密", singer: "周杰伦", durationMs: 320_000 },
      { id: "low-ratio", name: "不能", singer: "周杰伦", durationMs: 269_000 },
      {
        id: "correct",
        name: "不能说的秘密",
        singer: "周杰伦",
        album: "不能说的秘密",
        durationMs: 268_000,
      },
    ];
    const calls: { action: string; params: Record<string, unknown> }[] = [];
    mocks.callOn.mockImplementation(
      async (_runtime: unknown, action: string, params: Record<string, unknown>) => {
        calls.push({ action, params });
        if (action === "musicSearch") return { list: candidates };
        if (action === "musicPic") return { url: "https://img.example/cover.jpg" };
        return undefined;
      },
    );
    const track = trackOf({
      source: "kuwo",
      id: "kw-1",
      title: "不能说的秘密",
      artists: [{ name: "周杰伦" }],
      album: { id: "a", name: "不能说的秘密" },
      duration: 269_000,
    });

    const result = await matchPluginCover(
      { pluginId: "demo.plugin", source: "kw", track },
      runtimeOf({ kw: { name: "酷我", actions: ["musicPic"] } }),
    );

    expect(result).toEqual({ ok: true, data: { url: "https://img.example/cover.jpg" } });
    expect(calls[0]).toMatchObject({
      action: "musicSearch",
      params: { source: "kw", keyword: "不能说的秘密 周杰伦" },
    });
    expect(calls[1]).toMatchObject({
      action: "musicPic",
      params: {
        source: "kw",
        musicInfo: expect.objectContaining({ id: "correct", name: "不能说的秘密" }),
      },
    });
  });

  it("官方平台同名曲目直接构造 musicInfo，不再额外搜索", async () => {
    mocks.callOn.mockResolvedValue({ url: "https://img.example/q.jpg" });
    const result = await matchPluginCover(
      { pluginId: "demo.plugin", source: "tx", track: trackOf() },
      runtimeOf({ tx: { name: "QQ", actions: ["musicPic"] } }),
    );

    expect(result.ok).toBe(true);
    expect(mocks.callOn).toHaveBeenCalledTimes(1);
    expect(mocks.callOn).toHaveBeenCalledWith(expect.anything(), "musicPic", {
      source: "tx",
      musicInfo: expect.objectContaining({ songmid: "song-mid", id: "song-mid" }),
    });
  });

  it("插件曲目与调用音源不匹配时不请求插件", async () => {
    const track = trackOf({
      id: "plugin:other:tx:1",
      source: "plugin",
      plugin: {
        pluginId: "other",
        source: "tx",
        musicInfo: { id: "1", name: "晴天" },
      },
    } as Partial<Track>);

    const result = await matchPluginCover(
      { pluginId: "demo.plugin", source: "tx", track },
      runtimeOf({ tx: { name: "QQ", actions: ["musicPic"] } }),
    );

    expect(result).toEqual({ ok: false, error: "no matching music info" });
    expect(mocks.callOn).not.toHaveBeenCalled();
  });

  it("musicSearch 没有匹配候选时不调用 musicPic", async () => {
    mocks.callOn.mockResolvedValue({ list: [] });
    const track = trackOf({ source: "kuwo", id: "kw-1" });

    const result = await matchPluginCover(
      { pluginId: "demo.plugin", source: "kw", track },
      runtimeOf({ kw: { name: "酷我", actions: ["musicPic"] } }),
    );

    expect(result).toEqual({ ok: false, error: "no matching music info" });
    expect(mocks.callOn).toHaveBeenCalledTimes(1);
    expect(mocks.callOn.mock.calls[0]?.[1]).toBe("musicSearch");
  });
});
