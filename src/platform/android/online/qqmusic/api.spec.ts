/**
 * QQ 音乐搜索、取址与歌手的单元测试
 *
 * 响应样本取自真实接口结构（已删掉与映射无关的字段），
 * 原生 HTTP 插件被打桩，因此断言的是参数拼装、签名与字段映射本身
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));

vi.mock("../../plugins/http", () => ({ httpPlugin: { request: requestMock } }));

import { callQQMusic } from "./api";
import { qqAlbum } from "./endpoints/album";
import { qqArtist } from "./endpoints/artist";
import { qqSearch } from "./endpoints/search";
import { qqSongList } from "./endpoints/songList";
import { qqSongUrl } from "./endpoints/songUrl";

/**
 * 让下一次插件请求返回指定响应
 * @param body - 响应体
 */
const respond = (body: unknown): void => {
  requestMock.mockResolvedValue({ status: 200, body: JSON.stringify(body) });
};

/** 取最近一次请求的地址与请求体 */
const lastRequest = (): { url: string; body: Record<string, unknown> } => {
  const call = requestMock.mock.calls.at(-1)?.[0] as { url: string; body: string };
  return { url: call.url, body: JSON.parse(call.body) as Record<string, unknown> };
};

/** 四分类搜索共用的响应样本 */
const SEARCH_RESPONSE = {
  code: 0,
  request: {
    code: 0,
    data: {
      meta: { sum: 100 },
      body: {
        item_song: [
          { id: 1, mid: "song", title: "晴天", interval: 269, file: { media_mid: "songfile" } },
        ],
        item_album: [{ albummid: "album", name: "叶惠美" }],
        singer: [{ singerMID: "artist", singerName: "周杰伦" }],
        item_songlist: [{ dissid: "playlist", dissname: "<em>周杰伦</em>精选" }],
      },
    },
  },
};

describe("QQ 音乐搜索", () => {
  beforeEach(() => requestMock.mockReset());

  it("单曲搜索走签名入口并映射基础字段", async () => {
    respond(SEARCH_RESPONSE);
    const result = await qqSearch({ keywords: "周杰伦", type: 0, page: 2, limit: 50 });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ code: 200, total: 100 });
    expect(result.body.songs).toEqual([
      expect.objectContaining({ id: "1", mid: "song", name: "晴天", duration: 269000 }),
    ]);

    const { url, body } = lastRequest();
    expect(new URL(url).pathname).toBe("/cgi-bin/musics.fcg");
    expect(new URL(url).searchParams.get("sign")).toMatch(/^zzc[a-z0-9]+$/);
    expect(body).toMatchObject({
      comm: { tmeAppID: "qqmusiclight", cv: "1003006", v: "1003006" },
      request: {
        module: "music.search.SearchCgiService",
        method: "DoSearchForQQMusicLite",
        param: { query: "周杰伦", search_type: 0, page_num: 2, num_per_page: 50 },
      },
    });
  });

  it.each([
    [8, 2, "albums", { id: "album", name: "叶惠美" }],
    [9, 1, "artists", { id: "artist", name: "周杰伦" }],
    [2, 3, "playlists", { id: "playlist", name: "周杰伦精选" }],
  ] as const)("分类 %i 映射到 search_type %i 的 %s 字段", async (type, searchType, field, item) => {
    respond(SEARCH_RESPONSE);
    const result = await qqSearch({ keywords: "周杰伦", type, page: 1, limit: 30 });
    expect(result.body[field]).toEqual([expect.objectContaining(item)]);
    const { body } = lastRequest();
    expect((body.request as { param: { search_type: number } }).param.search_type).toBe(searchType);
  });

  it("缺少关键词不发请求", async () => {
    const result = await qqSearch({ keywords: "" });
    expect(result.body).toMatchObject({ code: 400 });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("不支持的搜索类型返回 400", async () => {
    const result = await qqSearch({ keywords: "周杰伦", type: 5 });
    expect(result.body).toMatchObject({ code: 400 });
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe("QQ 音乐取址", () => {
  beforeEach(() => requestMock.mockReset());

  it("高音质落空时顺位降档并标记回落", async () => {
    respond({
      code: 0,
      req_0: {
        code: 0,
        data: {
          sip: ["http://dl.stream.qqmusic.qq.com/"],
          midurlinfo: [
            { filename: "F000songfilesongfile.flac", purl: "" },
            { filename: "M800songfilesongfile.mp3", purl: "/M800songfilesongfile.mp3?vkey=1" },
          ],
        },
      },
    });

    const result = await qqSongUrl({ mid: "songfile", level: "lossless" });
    expect(result.body).toMatchObject({ code: 200 });
    expect(result.body.data).toEqual([
      {
        id: "songfile",
        url: "https://dl.stream.qqmusic.qq.com/M800songfilesongfile.mp3?vkey=1",
        level: "hq",
        format: "mp3",
        isFallback: true,
      },
    ]);

    const { body } = lastRequest();
    expect((body.req_0 as { param: { filename: string[] } }).param.filename).toEqual([
      "F000songfilesongfile.flac",
      "M800songfilesongfile.mp3",
      "M500songfilesongfile.mp3",
      "C400songfilesongfile.m4a",
    ]);
    expect((body.comm as { g_tk: number }).g_tk).toBe(5381);
  });

  it("全部档位没有直链时返回 403 并说明原因", async () => {
    respond({ code: 0, req_0: { code: 0, data: { midurlinfo: [{ filename: "x", purl: "" }] } } });
    const result = await qqSongUrl({ mid: "songfile", level: "hq" });
    expect(result.body).toMatchObject({ code: 403 });
    expect((result.body.data as Array<{ url: string }>)[0].url).toBe("");
  });

  it("取址接口异常时返回 502 而不是抛出", async () => {
    requestMock.mockResolvedValue({ status: 502, body: "" });
    const result = await qqSongUrl({ mid: "songfile", level: "hq" });
    expect(result.body).toMatchObject({ code: 502 });
  });

  it("缺少 mid 直接返回 400", async () => {
    const result = await qqSongUrl({ mid: "" });
    expect(result.body).toMatchObject({ code: 400 });
    expect(requestMock).not.toHaveBeenCalled();
  });
});

/** 歌手接口的响应样本，按 module 分发 */
const ARTIST_RESPONSES: Record<string, unknown> = {
  "musichall.song_list_server": {
    singerMid: "artistmid",
    totalNum: 120,
    songList: [
      {
        songInfo: {
          id: 1,
          mid: "songmid",
          title: "晴天",
          interval: 269,
          singer: [{ mid: "artistmid", name: "周杰伦" }],
          album: { mid: "albummid", name: "叶惠美" },
          file: { media_mid: "media" },
        },
      },
    ],
  },
  "music.web_singer_info_svr": {
    total: 1,
    list: [
      {
        album_mid: "albummid",
        album_name: "叶惠美",
        singer_name: "周杰伦",
        pub_time: "2003-07-31",
        latest_song: { song_count: 11 },
      },
    ],
  },
};

/**
 * 让 fcg 请求按业务 module 返回歌手接口样本
 */
const respondArtist = (): void => {
  requestMock.mockImplementation(async (call: { body: string }) => {
    const payload = JSON.parse(call.body) as {
      request?: { module?: string; method?: string; param?: Record<string, unknown> };
    };
    const data = ARTIST_RESPONSES[payload.request?.module ?? ""];
    return {
      status: 200,
      body: JSON.stringify({
        code: 0,
        request: { code: data ? 0 : -1, data },
      }),
    };
  });
};

/** 取全部已发出的请求体 */
const sentRequests = (): Array<{ url: string; body: Record<string, unknown> }> =>
  requestMock.mock.calls.map(([call]) => {
    const request = call as { url: string; body: string };
    return { url: request.url, body: JSON.parse(request.body) as Record<string, unknown> };
  });

describe("QQ 音乐歌手", () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  it("拉取歌手歌曲分页并映射资料与专辑", async () => {
    respondArtist();
    const result = await qqArtist({ mid: "artistmid", offset: 50, limit: 20 });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      code: 200,
      artist: { mid: "artistmid", name: "周杰伦", songCount: 120, albumCount: 1 },
      songs: [
        expect.objectContaining({
          id: "1",
          mid: "songmid",
          name: "晴天",
          artist: "周杰伦",
          album: "叶惠美",
          albumMid: "albummid",
          mediaMid: "media",
          duration: 269000,
        }),
      ],
      albums: [
        expect.objectContaining({
          id: "albummid",
          name: "叶惠美",
          artist: "周杰伦",
          trackCount: 11,
          publishTime: "2003-07-31",
        }),
      ],
    });

    const requests = sentRequests();
    expect(requests).toHaveLength(2);
    for (const request of requests)
      expect(new URL(request.url).pathname).toBe("/cgi-bin/musicu.fcg");
    const songsRequest = requests.find(
      (request) =>
        (request.body.request as { module?: string }).module === "musichall.song_list_server",
    );
    expect(songsRequest?.body.request).toMatchObject({
      method: "GetSingerSongList",
      param: { singerMid: "artistmid", order: 1, begin: 50, num: 20 },
    });
    const albumsRequest = requests.find(
      (request) =>
        (request.body.request as { module?: string }).module === "music.web_singer_info_svr",
    );
    expect(albumsRequest?.body.request).toMatchObject({
      method: "get_singer_album",
      param: { singermid: "artistmid", order: "time", begin: 0, num: 200, exstatus: 1 },
    });
  });

  it("includeAlbums 为 false 时只拉歌曲", async () => {
    respondArtist();
    const result = await qqArtist({
      mid: "artistmid",
      offset: 50,
      limit: 20,
      includeAlbums: false,
    });

    expect(result.body).toMatchObject({
      code: 200,
      artist: { mid: "artistmid", name: "周杰伦", songCount: 120, albumCount: 0 },
      albums: [],
    });
    expect(sentRequests()).toHaveLength(1);
  });

  it("缺少 mid 直接返回 400", async () => {
    const result = await callQQMusic("artist", { mid: "" });
    expect(result.body).toMatchObject({ code: 400 });
    expect(requestMock).not.toHaveBeenCalled();
  });
});

/** 专辑接口响应样本 */
const ALBUM_DATA = {
  albumMid: "albummid",
  totalNum: 1,
  songList: [
    {
      songInfo: {
        id: 1,
        mid: "songmid",
        title: "晴天",
        interval: 269,
        singer: [{ mid: "artistmid", name: "周杰伦" }],
        album: { mid: "albummid", name: "叶惠美" },
        file: { media_mid: "media" },
      },
    },
  ],
};

describe("QQ 音乐专辑", () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  it("拉取专辑曲目并归一化歌曲字段", async () => {
    requestMock.mockImplementation(async () => ({
      status: 200,
      body: JSON.stringify({ code: 0, request: { code: 0, data: ALBUM_DATA } }),
    }));
    const result = await qqAlbum({ mid: "albummid" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      code: 200,
      mid: "albummid",
      total: 1,
      songs: [
        expect.objectContaining({
          id: "1",
          mid: "songmid",
          name: "晴天",
          artist: "周杰伦",
          album: "叶惠美",
          albumMid: "albummid",
          mediaMid: "media",
          duration: 269000,
          cover: "https://y.gtimg.cn/music/photo_new/T002R300x300M000albummid.jpg",
        }),
      ],
    });

    const [request] = sentRequests();
    expect(new URL(request.url).pathname).toBe("/cgi-bin/musicu.fcg");
    expect(request.body.request).toMatchObject({
      module: "music.musichallAlbum.AlbumSongList",
      method: "GetAlbumSongList",
      param: { albumMid: "albummid", albumID: 0, begin: 0, num: 999, order: 2 },
    });
  });

  it("缺少 mid 直接返回 400", async () => {
    const result = await callQQMusic("album", { mid: "" });
    expect(result.body).toMatchObject({ code: 400 });
    expect(requestMock).not.toHaveBeenCalled();
  });
});

/** 歌单 JSONP 响应样本 */
const PLAYLIST_JSONP = `jsonCallback(${JSON.stringify({
  code: 0,
  cdlist: [
    {
      disstid: "playlist123",
      dissname: "周杰伦精选",
      desc: "简介",
      nickname: "某人",
      logo: "https://img/cover.jpg",
      visitnum: 1000,
      songnum: 1,
      songlist: [
        {
          songid: 1,
          songmid: "songmid",
          songname: "晴天",
          interval: 269,
          singer: [{ name: "周杰伦", mid: "artistmid" }],
          albumname: "叶惠美",
          albummid: "albummid",
          strMediaMid: "media",
          pay: { payalbum: 0, payplay: 0 },
          size128: 100,
          size320: 200,
          sizeape: 0,
          sizeflac: 300,
          sizeogg: 0,
        },
      ],
    },
  ],
})});`;

describe("QQ 音乐歌单", () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  it("解析 JSONP 歌单并映射曲目", async () => {
    requestMock.mockResolvedValue({ status: 200, body: PLAYLIST_JSONP });
    const result = await qqSongList({ id: "playlist123" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      code: 200,
      id: "playlist123",
      name: "周杰伦精选",
      description: "简介",
      creator: "某人",
      cover: "https://img/cover.jpg",
      playCount: 1000,
      total: 1,
      songs: [
        expect.objectContaining({
          id: "1",
          mid: "songmid",
          name: "晴天",
          artist: "周杰伦",
          artists: [{ name: "周杰伦", mid: "artistmid" }],
          album: "叶惠美",
          albumMid: "albummid",
          duration: 269000,
          mediaMid: "media",
          size128: 100,
          size320: 200,
          sizeFlac: 300,
        }),
      ],
    });

    const call = requestMock.mock.calls[0]?.[0] as {
      url: string;
      headers: Record<string, string>;
    };
    const url = new URL(call.url);
    expect(url.host).toBe("c.y.qq.com");
    expect(url.pathname).toBe("/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg");
    expect(url.searchParams.get("disstid")).toBe("playlist123");
    expect(call.headers.Referer).toBe("https://y.qq.com/");
    expect(call.headers["User-Agent"]).toBe("QQMusic 14090008(android 15)");
  });

  it("歌单不存在时返回 404", async () => {
    requestMock.mockResolvedValue({
      status: 200,
      body: `jsonCallback(${JSON.stringify({ code: 0, cdlist: [] })})`,
    });
    const result = await qqSongList({ id: "missing" });
    expect(result.body).toMatchObject({ code: 404 });
  });

  it("缺少 id 直接返回 400", async () => {
    const result = await callQQMusic("song_list", { id: "" });
    expect(result.body).toMatchObject({ code: 400 });
    expect(requestMock).not.toHaveBeenCalled();
  });
});
