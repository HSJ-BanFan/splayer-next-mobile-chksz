/**
 * QQ 音乐扩展适配器测试，仅打桩原生传输
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestMock, getCookiesMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
  getCookiesMock: vi.fn(),
}));

vi.mock("../../plugins/http", () => ({
  httpPlugin: { request: requestMock, getPlatformCookies: getCookiesMock },
}));

import { callQQMusic } from "./api";
import { PlatformRequestError } from "../http";
import { qmRequest } from "./request";

const DEFLATE_LRC_HEX =
  "af52cccedf3e0e06d78bbf0df18cd524251f909c53decdc1917e34c03ff736bafe25b6e8a821606bc509800a1d2fbede";
const DEFLATE_QRC_HEX =
  "bb1db48dc814ca52762919d1df4c8ebff5495688ecfdb4baf7632516776c7350a381e37364bedbf22d0df88f66535600";
const GZIP_TEXT_HEX =
  "f4c29a6eb0afc6f64c1c1cfcc8c9de26a1fa76e2122339de9ebee3cc90e01237a27b02aa779bf226";
const RAW_TEXT_HEX = "19d550474831b0e85d869b8a0ef588db";
const SONG = {
  id: 97773,
  mid: "0039MnYb0qxYhV",
  title: "晴天",
  interval: 269,
  singer: [{ mid: "artist", name: "周杰伦" }],
  album: { mid: "album-mid", name: "叶惠美", time_public: "2003-07-31" },
  file: { media_mid: "media-mid", size_128mp3: 128, size_flac: 999 },
  pay: { pay_month: 0, pay_play: 1, price_album: 30 },
};

/** 让下一次原生 HTTP 请求返回 JSON */
const respondJson = (payload: unknown, status = 200): void => {
  requestMock.mockResolvedValue({ status, body: JSON.stringify(payload) });
};

/** 让下一次 fcg 请求返回业务数据 */
const respondData = (data: unknown, outer = 0, inner = 0): void => {
  respondJson({ code: outer, request: { code: inner, data } });
};

/** 读取最近一次 JSON POST 的请求体 */
const lastBody = (): Record<string, unknown> => {
  const request = requestMock.mock.calls.at(-1)?.[0] as { body: string };
  return JSON.parse(request.body) as Record<string, unknown>;
};

/** 记录原生请求 */
const requested = (index = 0): Record<string, unknown> =>
  requestMock.mock.calls[index]?.[0] as Record<string, unknown>;

describe("QQ 音乐扩展适配器", () => {
  beforeEach(() => {
    requestMock.mockReset();
    getCookiesMock.mockReset();
    getCookiesMock.mockResolvedValue({ cookie: "" });
  });

  it("映射歌曲详情并补齐官方专辑封面", async () => {
    respondData({ track_info: SONG });
    const result = await callQQMusic("songDetail", { mid: SONG.mid });
    expect(result).toMatchObject({
      status: 200,
      body: {
        code: 200,
        song: {
          id: "97773",
          mid: SONG.mid,
          name: "晴天",
          artist: "周杰伦",
          duration: 269000,
          year: 2003,
          mediaMid: "media-mid",
          cover: "https://y.gtimg.cn/music/photo_new/T002R300x300M000album-mid.jpg",
          coverOriginal: "https://y.gtimg.cn/music/photo_new/T002R800x800M000album-mid.jpg",
        },
      },
    });
    expect(lastBody()).toMatchObject({
      request: { module: "music.pf_song_detail_svr", method: "get_song_detail_yqq" },
    });
    expect((await callQQMusic("song_info", {})).body.code).toBe(400);
  });

  it("映射专辑并拒绝缺失歌曲列表的成功响应", async () => {
    respondData({
      albumMid: "album-mid",
      totalNum: 1,
      songList: [{ songInfo: SONG }],
    });
    const result = await callQQMusic("album", { mid: "album-mid" });
    expect(result.body).toMatchObject({
      code: 200,
      mid: "album-mid",
      total: 1,
      songs: [{ mid: SONG.mid, album: "叶惠美", cover: expect.stringContaining("album-mid") }],
    });
    expect(lastBody()).toMatchObject({
      request: { module: "music.musichallAlbum.AlbumSongList", method: "GetAlbumSongList" },
    });
    respondData({ albumMid: "album-mid" });
    await expect(callQQMusic("album", { mid: "album-mid" })).rejects.toMatchObject({
      status: 502,
      message: "QQ 音乐专辑响应缺少歌曲列表",
    });
  });

  it("并行映射歌手歌曲与专辑，并支持只翻页歌曲", async () => {
    requestMock.mockImplementation(async (options: { body: string }) => {
      const { module } = (JSON.parse(options.body) as { request: { module: string } }).request;
      const data =
        module === "musichall.song_list_server"
          ? { singerMid: "artist", totalNum: 42, songList: [{ songInfo: SONG }] }
          : {
              total: 2,
              list: [
                {
                  album_mid: "album-1",
                  album_name: "叶惠美",
                  singer_name: "周杰伦",
                  latest_song: { song_count: 11 },
                  pub_time: "2003-07-31",
                },
                { album_mid: "album-2", album_name: "七里香" },
              ],
            };
      return { status: 200, body: JSON.stringify({ code: 0, request: { code: 0, data } }) };
    });
    const result = await callQQMusic("artist", { mid: "artist", offset: "50", limit: "20" });
    expect(result.body).toMatchObject({
      code: 200,
      artist: {
        mid: "artist",
        name: "周杰伦",
        songCount: 42,
        albumCount: 2,
        cover: "https://y.gtimg.cn/music/photo_new/T001R300x300M000artist.jpg",
      },
      songs: [{ mid: SONG.mid }],
      albums: [
        { id: "album-1", name: "叶惠美", artist: "周杰伦", trackCount: 11 },
        { id: "album-2", name: "七里香", trackCount: 0 },
      ],
    });
    expect(requestMock).toHaveBeenCalledTimes(2);
    const songBody = JSON.parse(requested(0).body as string) as {
      request: { param: { begin: number; num: number } };
    };
    expect(songBody.request.param).toMatchObject({ begin: 50, num: 20 });
    requestMock.mockClear();
    await callQQMusic("artist", { mid: "artist", includeAlbums: false });
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it("映射嵌套榜单响应、分页和元数据", async () => {
    respondData({
      data: {
        title: "热歌榜",
        titleDetail: "每日更新",
        updateTime: "2026-12-19",
        headPicUrl: "http://y.qq.com/cover.jpg",
      },
      songInfoList: [SONG],
    });
    const result = await callQQMusic("leaderboard", { topid: "26", page: 2, limit: 10 });
    expect(result.body).toMatchObject({
      code: 200,
      title: "热歌榜",
      subTitle: "每日更新",
      updateTime: "2026-12-19",
      cover: "https://y.qq.com/cover.jpg",
      songs: [{ mid: SONG.mid }],
    });
    const body = lastBody() as { request: { param: Record<string, unknown> } };
    expect(body.request.param).toMatchObject({ topid: 26, num: 10, offset: 10, period: "" });
    expect((await callQQMusic("leaderboard", {})).body.code).toBe(400);
    expect((await callQQMusic("leaderboard", { topid: "top" })).body.code).toBe(400);
  });

  it("映射新旧评论、游标及原生登录态参数", async () => {
    getCookiesMock.mockResolvedValue({
      cookie: "uin=o12345; qm_keyst=fixture-session-token; tmeLoginType=2",
    });
    respondData({
      CommentList: {
        Comments: [
          { SeqNo: "first", content: "甲" },
          { SeqNo: "second", content: "乙" },
        ],
        Total: 30,
        HasMore: 1,
      },
    });
    const result = await callQQMusic("comment", {
      id: 97773,
      type: "new",
      page: 2,
      limit: 2,
      cursor: "before",
    });
    expect(result.body).toMatchObject({
      code: 200,
      comments: [{ SeqNo: "first" }, { SeqNo: "second" }],
      total: 30,
      hasMore: true,
      nextCursor: "second",
    });
    const body = lastBody() as {
      comm: Record<string, unknown>;
      request: { param: Record<string, unknown> };
    };
    expect(body.request.param).toMatchObject({
      BizId: "97773",
      LastCommentSeqNo: "before",
      PageSize: 2,
      PageNum: 1,
      SelfSeeEnable: 1,
    });
    expect(body.comm).toMatchObject({
      uin: "12345",
      qq: "12345",
      authst: "fixture-session-token",
      tmeLoginType: 2,
    });
    expect(requested(0).headers).not.toHaveProperty("Cookie");
    expect((await callQQMusic("comment", {})).body).toMatchObject({ code: 400 });
  });

  it("缺失外层数据、无效 JSON 与业务码均显式失败", async () => {
    requestMock.mockResolvedValueOnce({ status: 200, body: "not-json" });
    await expect(qmRequest("any", "any", {})).rejects.toMatchObject({
      name: "PlatformRequestError",
      body: { text: "not-json" },
    });
    respondJson({ code: 0, request: { code: 0 } });
    await expect(qmRequest("any", "any", {})).rejects.toMatchObject({
      status: 502,
      message: "QQ 音乐接口响应缺少业务数据",
    });
    respondJson({ code: 0, request: { code: 10006, data: {} } });
    await expect(qmRequest("any", "any", {})).rejects.toEqual(
      expect.objectContaining({
        name: "PlatformRequestError",
        status: 200,
        message: "QQ 音乐接口错误：outer=0 inner=10006",
        body: { code: 10006 },
      }),
    );
    respondJson({ error: "busy" }, 503);
    await expect(qmRequest("any", "any", {})).rejects.toMatchObject({
      status: 503,
      message: "QQ 音乐接口返回 503",
    });
  });

  it("解密 QRC 与 LRC，解密翻译音译并显式拒绝损坏字段", async () => {
    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          code: 0,
          request: {
            code: 0,
            data: {
              lyric: DEFLATE_QRC_HEX,
              qrc_t: 123,
              trans: GZIP_TEXT_HEX,
              roma: RAW_TEXT_HEX,
            },
          },
        }),
      })
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          code: 0,
          request: { code: 0, data: { lyric: DEFLATE_LRC_HEX, qrc_t: 0 } },
        }),
      });
    const result = await callQQMusic("lyric", {
      id: 97773,
      name: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      duration: 269000,
    });
    expect(result.body).toEqual({
      code: 200,
      lrc: "[ti:测试]\n[00:00.00]验证歌词\n",
      qrc: "[0,1000](0,100,0)验(100,100,0)证(200,100,0)歌(300,100,0)词\n",
      trans: "[00:01.00]gzip",
      roma: "[00:02.00]raw",
    });
    expect(lastBody()).toMatchObject({
      request: {
        module: "music.musichallSong.PlayLyricInfo",
        method: "GetPlayLyricInfo",
        param: { crypt: 1, qrc: 0, qrc_t: 0, songID: 97773, interval: 269000 },
      },
    });
    respondData({ lyric: "zz", qrc_t: 0 });
    await expect(callQQMusic("lyric", { id: "97773" })).rejects.toMatchObject({
      status: 502,
      body: { field: "lrc" },
    });
    respondData({ lyric: "", qrc_t: 0 });
    expect((await callQQMusic("lyric", { id: "97773" })).body.code).toBe(404);
    expect((await callQQMusic("lyric", { id: "not-number" })).body.code).toBe(400);
  });

  it("匹配首条歌曲并组合歌词", async () => {
    requestMock.mockImplementation(async (options: { url: string; body: string }) => {
      if (options.url.includes("musics.fcg")) {
        return {
          status: 200,
          body: JSON.stringify({
            code: 0,
            request: {
              code: 0,
              data: {
                meta: { sum: 1 },
                body: { item_song: [{ id: 97773, mid: SONG.mid, title: "晴天", interval: 269 }] },
              },
            },
          }),
        };
      }
      return {
        status: 200,
        body: JSON.stringify({
          code: 0,
          request: { code: 0, data: { lyric: DEFLATE_LRC_HEX, qrc_t: 0 } },
        }),
      };
    });
    const result = await callQQMusic("match", { keyword: "晴天 周杰伦" });
    expect(result.body).toMatchObject({
      code: 200,
      song: { id: "97773", mid: SONG.mid },
      lrc: "[ti:测试]\n[00:00.00]验证歌词\n",
    });
    expect((await callQQMusic("match", {})).body.code).toBe(400);
  });

  it("解析 JSONP 歌单并映射付费、音质及封面字段", async () => {
    const payload = {
      code: 0,
      cdlist: [
        {
          disstid: "7039749142",
          dissname: "<em>周杰伦</em>精选",
          desc: "官方歌单",
          nickname: "创建者",
          logo: "http://y.qq.com/playlist.jpg",
          visitnum: 99,
          songnum: 100,
          songlist: [
            {
              songid: 97773,
              songmid: SONG.mid,
              songname: "晴天",
              interval: 269,
              singer: [{ name: "周杰伦" }],
              albumname: "叶惠美",
              albummid: "album-mid",
              strMediaMid: "media-mid",
              pay: { payalbum: 1, payplay: 1, payalbumprice: 30 },
              size128: 128,
              sizeflac: 999,
            },
            {
              songid: 97774,
              songmid: "002Second",
              songname: "免费歌曲",
              interval: 180,
              singer: [{ name: "歌手" }],
              albumname: "专辑",
              albummid: "second-album",
              strMediaMid: "second-media",
              pay: { payalbum: 0, payplay: 1, payalbumprice: 0 },
              size128: 256,
            },
          ],
        },
      ],
    };
    requestMock.mockResolvedValue({
      status: 200,
      body: `jsonCallback(${JSON.stringify(payload)});`,
    });
    const result = await callQQMusic("playlist", { id: "7039749142" });
    expect(result.body).toMatchObject({
      code: 200,
      id: "7039749142",
      name: "周杰伦精选",
      description: "官方歌单",
      creator: "创建者",
      cover: "https://y.qq.com/playlist.jpg",
      total: 100,
      songs: [
        {
          mid: SONG.mid,
          artist: "周杰伦",
          albumMid: "album-mid",
          size128: 128,
          sizeFlac: 999,
          pay: { payalbum: 1, payplay: 1 },
        },
        {
          mid: "002Second",
          pay: { payalbum: 0, payplay: 1 },
        },
      ],
    });
    expect(requested(0)).toMatchObject({
      method: "GET",
      url: expect.stringContaining("disstid=7039749142"),
    });
    requestMock.mockResolvedValue({ status: 200, body: "jsonCallback({broken)" });
    await expect(callQQMusic("song_list", { id: "1" })).rejects.toMatchObject({
      status: 200,
      message: "QQ 音乐歌单接口响应不是有效 JSONP",
    });
    requestMock.mockResolvedValue({ status: 200, body: '{"code":500,"cdlist":[]}' });
    await expect(callQQMusic("song_list", { id: "1" })).rejects.toMatchObject({
      body: { code: 500 },
    });
    requestMock.mockResolvedValue({ status: 503, body: "" });
    await expect(callQQMusic("song_list", { id: "1" })).rejects.toMatchObject({ status: 503 });
  });

  it("用户资料仅从原生 cookie 罐鉴权并显式报告未登录与接口失败", async () => {
    const profile = { info: { nick: "测试用户", logo: "http://y.qq.com/avatar.jpg" } };
    const vip = { identity: { vip: 1, level: 7 }, userinfo: { music_level: 3 } };
    requestMock.mockImplementation(async (options: { body: string }) => {
      const { module } = (JSON.parse(options.body) as { request: { module: string } }).request;
      return {
        status: 200,
        body: JSON.stringify({
          code: 0,
          request: { code: 0, data: module.includes("VipLogin") ? vip : profile },
        }),
      };
    });
    getCookiesMock.mockResolvedValue({
      cookie: "uin=o12345; qm_keyst=fixture-session-token; tmeLoginType=1",
    });
    const result = await callQQMusic("user", {});
    expect(result.body).toEqual({
      code: 200,
      loggedIn: true,
      profile: {
        userId: "12345",
        nickname: "测试用户",
        avatarUrl: "https://y.qq.com/avatar.jpg",
        isVip: true,
        vipLevel: 7,
      },
    });
    const body = lastBody() as { comm: Record<string, unknown> };
    expect(body.comm).toMatchObject({
      uin: "12345",
      authst: "fixture-session-token",
      tmeLoginType: 1,
    });
    getCookiesMock.mockResolvedValue({ cookie: "uin=o12345" });
    requestMock.mockClear();
    expect((await callQQMusic("userDetail", {})).body).toMatchObject({
      code: 301,
      loggedIn: false,
    });
    expect(requestMock).not.toHaveBeenCalled();
    getCookiesMock.mockResolvedValue({ cookie: "uin=o12345; qm_keyst=fixture-session-token" });
    const failure = new PlatformRequestError("会员接口不可用", 503);
    requestMock.mockReset();
    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({ code: 0, request: { code: 0, data: profile } }),
      })
      .mockRejectedValueOnce(failure);
    await expect(callQQMusic("user_detail", {})).rejects.toBe(failure);
  });

  it("从真实 MID 派生封面，拒绝缺参且不发网络请求", async () => {
    const album = await callQQMusic("cover", { albumMid: "album-mid" });
    expect(album.body).toEqual({
      code: 200,
      type: "album",
      mid: "album-mid",
      cover: "https://y.gtimg.cn/music/photo_new/T002R300x300M000album-mid.jpg",
      coverOriginal: "https://y.gtimg.cn/music/photo_new/T002R800x800M000album-mid.jpg",
    });
    const artist = await callQQMusic("cover", { type: "artist", artistMid: "artist" });
    expect(artist.body).toMatchObject({
      code: 200,
      type: "artist",
      cover: "https://y.gtimg.cn/music/photo_new/T001R300x300M000artist.jpg",
    });
    expect((await callQQMusic("cover", {})).body.code).toBe(400);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("推荐保持显式 unsupported，所有场景均不静默回退", async () => {
    for (const scene of ["home", "daily", "personalFm", "heart", "listen"]) {
      await expect(callQQMusic("recommend", { scene })).rejects.toMatchObject({
        status: 501,
        body: {
          unsupported: true,
          scene,
          knownScenes: ["home", "daily", "personalFm", "heart", "listen"],
        },
      });
    }
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("支持渲染端骆驼别名与未注册接口错误", async () => {
    expect((await callQQMusic("songUrl", {})).body.code).toBe(400);
    expect((await callQQMusic("songList", {})).body.code).toBe(400);
    expect((await callQQMusic("user", {})).body.code).toBe(301);
    await expect(callQQMusic("not_registered", {})).rejects.toThrow("Android 暂不支持该接口");
  });
});
