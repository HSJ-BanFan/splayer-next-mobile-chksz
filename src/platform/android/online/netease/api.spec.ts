import { beforeEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("./transport", () => transport);

import { callNetease } from "./api";

describe("Android 网易云接口分发", () => {
  beforeEach(() => {
    transport.request.mockReset();
    transport.request.mockResolvedValue({ status: 200, body: { code: 200, data: [] } });
  });

  it("song_url 直接调用官方取址接口，不经过音源插件", async () => {
    await callNetease("song_url", { id: "123456", level: "exhigh" });

    expect(transport.request).toHaveBeenCalledExactlyOnceWith(
      "/api/song/enhance/player/url/v1",
      { ids: "[123456]", level: "exhigh", encodeType: "flac" },
      { crypto: "eapi" },
    );
  });

  it("song_url_v1 与 song_url 走同一实现", async () => {
    await callNetease("song_url_v1", { id: "123456", level: "lossless" });

    expect(transport.request).toHaveBeenCalledExactlyOnceWith(
      "/api/song/enhance/player/url/v1",
      { ids: "[123456]", level: "lossless", encodeType: "flac" },
      { crypto: "eapi" },
    );
  });

  it("支持 /api/ 开头的原始路径", async () => {
    await callNetease("/api/song/enhance/player/url/v1", { ids: "[1]", level: "standard" });

    expect(transport.request).toHaveBeenCalledExactlyOnceWith("/api/song/enhance/player/url/v1", {
      ids: "[1]",
      level: "standard",
    });
  });

  it("playmode_intelligence 透传心动模式入口类型与歌单参数", async () => {
    await callNetease("playmode_intelligence", {
      id: "100",
      pid: "200",
      type: "fromPlayAll",
      sid: "300",
      count: 12,
    });

    expect(transport.request).toHaveBeenCalledExactlyOnceWith(
      "/api/playmode/intelligence/list",
      {
        songId: "100",
        type: "fromPlayAll",
        playlistId: "200",
        startMusicId: "300",
        count: 12,
      },
      { crypto: "weapi" },
    );
  });

  it("playmode_intelligence 缺省按单曲种子请求", async () => {
    await callNetease("playmode_intelligence", { id: "100", pid: "200" });

    expect(transport.request).toHaveBeenCalledExactlyOnceWith(
      "/api/playmode/intelligence/list",
      {
        songId: "100",
        type: "fromPlayOne",
        playlistId: "200",
        startMusicId: "100",
        count: 1,
      },
      { crypto: "weapi" },
    );
  });

  it("homepage_more_rcmd_song 请求更多推荐并保留数组参数", async () => {
    await callNetease("homepage_more_rcmd_song", {
      songIds: ["1", "2"],
      currentPlaySongId: "2",
    });

    expect(transport.request).toHaveBeenCalledExactlyOnceWith(
      "/api/homepage/more/rcmd/song",
      { songIds: ["1", "2"], currentPlaySongId: "2", source: "curlist_more_rcmd" },
      { crypto: "weapi" },
    );
  });

  it("song_like 携带推荐算法时透传 alg", async () => {
    await callNetease("song_like", { id: "42", uid: "7", like: true, alg: "alg_rcmd" });

    expect(transport.request).toHaveBeenCalledExactlyOnceWith(
      "/api/song/like",
      { trackId: "42", userid: "7", like: "true", alg: "alg_rcmd" },
      { crypto: "weapi", retry: false },
    );
  });

  it("未注册的接口名直接报错", async () => {
    await expect(callNetease("not_registered")).rejects.toThrow(
      "Android 暂不支持该接口：not_registered",
    );
    expect(transport.request).not.toHaveBeenCalled();
  });
});
