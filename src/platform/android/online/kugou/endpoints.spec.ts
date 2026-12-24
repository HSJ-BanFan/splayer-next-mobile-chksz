/**
 * 酷狗扩展官方接口的单元测试
 *
 * HTTP 与 cookie 读取均打桩，固定公开接口与网关的请求结构、归一化结果和失败语义
 */

import type { KGSong } from "@shared/types/platform/kugou";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callKugou } from "./api";
import { kgAlbum } from "./endpoints/album";
import { kgArtist } from "./endpoints/artist";
import { kgComment } from "./endpoints/comment";
import { kgLyric } from "./endpoints/lyric";
import { kgPlaylist } from "./endpoints/playlist";
import { kgRecommend } from "./endpoints/recommend";
import { kgSongInfo } from "./endpoints/songInfo";
import { kgUser } from "./endpoints/user";
import { KugouRecommendationError } from "./recommend/errors";

const { requestMock, getCookiesMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
  getCookiesMock: vi.fn(),
}));

vi.mock("../../plugins/http", () => ({
  httpPlugin: { request: requestMock, getPlatformCookies: getCookiesMock },
}));

/** 测试关心的原生请求字段 */
interface RequestLike {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

/** 路由处理函数返回的响应 */
type RouteHandler = (request: RequestLike, url: URL) => unknown;

/**
 * 按请求地址匹配响应，未命中时让测试显式失败
 * @param routes - 路径片段到响应工厂的映射
 */
const routeRequests = (routes: Record<string, unknown>): void => {
  requestMock.mockImplementation(async (request: RequestLike) => {
    const url = new URL(request.url);
    const key = Object.keys(routes).find(
      (candidate) => url.pathname === candidate || url.href.includes(candidate),
    );
    if (!key) throw new Error(`unexpected request: ${request.url}`);
    const route = routes[key];
    const payload = typeof route === "function" ? (route as RouteHandler)(request, url) : route;
    return { status: 200, body: JSON.stringify(payload) };
  });
};

/**
 * 取指定 URL 片段的原生请求
 * @param fragment - 请求 URL 或路径中的唯一片段
 * @returns 命中的请求参数
 */
const requestContaining = (fragment: string): RequestLike => {
  const matched = requestMock.mock.calls
    .map(([request]) => request as RequestLike)
    .find((request) => request.url.includes(fragment));
  if (!matched) throw new Error(`request not sent: ${fragment}`);
  return matched;
};

/**
 * 读取 JSON 请求体
 * @param request - 原生请求
 * @returns 解析后的对象
 */
const jsonBody = (request: RequestLike): Record<string, unknown> =>
  JSON.parse(request.body ?? "{}") as Record<string, unknown>;

/** KRC 密钥独立固定在测试代码中 */
const KRC_KEY = Uint8Array.from([
  0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
]);

/**
 * 生成与线上一致的 KRC 密文
 * @param text - 明文 KRC
 * @returns base64 密文
 */
const encodeKrc = async (text: string): Promise<string> => {
  const compressed = new Uint8Array(
    await new Response(
      new Blob([new TextEncoder().encode(text)])
        .stream()
        .pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer(),
  );
  const encrypted = new Uint8Array(4 + compressed.length);
  encrypted.set([1, 2, 3, 4]);
  for (let index = 0; index < compressed.length; index += 1) {
    encrypted[4 + index] = compressed[index] ^ KRC_KEY[index % KRC_KEY.length];
  }
  return btoa(String.fromCharCode(...encrypted));
};

beforeEach(() => {
  requestMock.mockReset();
  getCookiesMock.mockReset();
  getCookiesMock.mockResolvedValue({ cookie: "" });
});

describe("酷狗单曲详情", () => {
  it("移动公开详情只上报接口确认的身份、各档位与封面", async () => {
    routeRequests({
      "/getSongInfo.php": {
        status: 0,
        errcode: 0,
        songName: "晴天",
        audio_id: 100,
        album_audio_id: 200,
        albumid: 9,
        albumName: "叶惠美",
        author_name: "周杰伦",
        authors: [{ author_id: 5, author_name: "周杰伦" }],
        hash: "detail-hash",
        album_img: "http://cover.test/{size}.jpg",
        privilege: 8,
        pay_type: 3,
        extra: {
          "128hash": "detail-hash",
          "128filesize": 500,
          "128timelength": 269000,
          "320hash": "h320",
          "320filesize": 900,
          "320timelength": 269000,
          sqhash: "hflac",
          sqfilesize: 1800,
          sqtimelength: 269000,
          highhash: "",
          highfilesize: 0,
        },
      },
    });

    const result = await kgSongInfo({ hash: "detail-hash", albumId: 9, audioId: 200 });
    const song = result.body.song as KGSong;
    expect(result.body.code).toBe(200);
    expect(song).toMatchObject({
      id: "100",
      audioId: 100,
      albumAudioId: 200,
      hash: "detail-hash",
      name: "晴天",
      artist: "周杰伦",
      artists: [{ id: 5, name: "周杰伦" }],
      album: "叶惠美",
      albumId: "9",
      duration: 269000,
      interval: 269,
      cover: "https://cover.test/300.jpg",
      coverOriginal: "https://cover.test/480.jpg",
      pay: { payplay: 3, privilege: 8 },
    });
    expect(song.qualities).toEqual(["128k", "320k", "flac"]);
    expect(song.hashes).toEqual({ "128k": "detail-hash", "320k": "h320", flac: "hflac" });
    expect(song.sizes).toEqual({ "128k": 500, "320k": 900, flac: 1800 });

    const request = requestContaining("/getSongInfo.php");
    const url = new URL(request.url);
    expect(url.hostname).toBe("m.kugou.com");
    expect(url.pathname).toBe("/app/i/getSongInfo.php");
    expect(url.searchParams.get("cmd")).toBe("playInfo");
    expect(url.searchParams.get("hash")).toBe("detail-hash");
    expect(request.headers?.["User-Agent"]).toContain("DiscoveryDRADProtocol");
  });

  it("缺 hash 返回参数错误，上游无歌曲返回 404", async () => {
    await expect(kgSongInfo({})).resolves.toMatchObject({ body: { code: 400 } });
    expect(requestMock).not.toHaveBeenCalled();

    routeRequests({ "/getSongInfo.php": { status: 0, errcode: 0 } });
    await expect(kgSongInfo({ hash: "missing" })).resolves.toMatchObject({
      body: { code: 404 },
    });
  });
});

describe("酷狗专辑详情", () => {
  it("补全专辑信息并按碟片独立计算曲序", async () => {
    routeRequests({
      "/kmr/v2/albums": {
        status: 1,
        error_code: 0,
        data: [
          {
            album_id: "9",
            album_name: "专辑",
            publish_date: "2024-03-01",
            sizable_cover: "http://album.test/{size}.jpg",
            intro: "专辑介绍",
            author_name: "专辑歌手",
            authors: [{ author_id: 6, author_name: "专辑歌手" }],
          },
        ],
      },
      "/v1/album_audio/lite": {
        status: 1,
        error_code: 0,
        data: {
          total: 3,
          songs: [
            {
              base: { audio_id: 101, audio_name: "第一碟首曲", album_id: 9 },
              audio_info: { hash: "h101", filesize: 400, timelength: 200000 },
              authors: [{ author_id: 6, author_name: "专辑歌手" }],
              extend: { disc: 1 },
            },
            {
              base: { audio_id: 102, audio_name: "第二碟首曲", album_id: 9 },
              audio_info: { hash: "h102", filesize: 400, timelength: 210000 },
              authors: [{ author_id: 6, author_name: "专辑歌手" }],
              extend: { disc: 2 },
            },
            {
              base: { audio_id: 103, audio_name: "第一碟次曲", album_id: 9 },
              audio_info: { hash: "h103", filesize: 400, timelength: 220000 },
              authors: [{ author_id: 6, author_name: "专辑歌手" }],
            },
          ],
        },
      },
    });

    const result = await kgAlbum({ id: "9" });
    expect(result.body).toMatchObject({
      code: 200,
      id: "9",
      name: "专辑",
      cover: "https://album.test/300.jpg",
      coverOriginal: "https://album.test/480.jpg",
      artist: "专辑歌手",
      artists: [{ id: "6", name: "专辑歌手" }],
      publishTime: "2024-03-01",
      description: "专辑介绍",
      total: 3,
    });
    const songs = result.body.songs as KGSong[];
    expect(songs.map((song) => [song.audioId, song.disc, song.track])).toEqual([
      [101, 1, 1],
      [102, 2, 1],
      [103, undefined, 2],
    ]);
    for (const song of songs) {
      expect(song).toMatchObject({
        album: "专辑",
        albumId: "9",
        albumArtist: "专辑歌手",
        artist: "专辑歌手",
        year: 2024,
        cover: "https://album.test/300.jpg",
        qualities: ["128k"],
      });
    }

    const detailRequest = requestContaining("/kmr/v2/albums");
    expect(detailRequest.headers?.["x-router"]).toBe("openapi.kugou.com");
    expect(detailRequest.headers?.["kg-tid"]).toBe("255");
    expect(jsonBody(detailRequest)).toMatchObject({
      data: [{ album_id: "9" }],
      fields: expect.stringContaining("sizable_cover"),
    });
    const songsRequest = requestContaining("/v1/album_audio/lite");
    expect(jsonBody(songsRequest)).toEqual({ album_id: "9", is_buy: "", page: 1, pagesize: 50 });
  });

  it("名称先经官方搜索换成 ID，空专辑仍返回元数据", async () => {
    routeRequests({
      "/v1/search/album": {
        status: 1,
        error_code: 0,
        data: { lists: [{ albumid: 77 }] },
      },
      "/kmr/v2/albums": {
        status: 1,
        error_code: 0,
        data: [{ album_id: "77", album_name: "按名找到", author_name: "歌手" }],
      },
      "/v1/album_audio/lite": { status: 1, error_code: 0, data: [], total: 0 },
    });

    const result = await kgAlbum({ id: "按名找到" });
    expect(result.body).toMatchObject({ id: "77", name: "按名找到", songs: [], total: 0 });
    expect(result.body).not.toHaveProperty("year");
    expect(jsonBody(requestContaining("/kmr/v2/albums")).data).toEqual([{ album_id: "77" }]);
    const searchUrl = new URL(requestContaining("/v1/search/album").url);
    expect(searchUrl.searchParams.get("keyword")).toBe("按名找到");
    expect(searchUrl.searchParams.get("pagesize")).toBe("1");
    expect(requestContaining("/v1/search/album").headers?.["x-router"]).toBe(
      "complexsearch.kugou.com",
    );
  });

  it("缺 ID 时不发请求", async () => {
    await expect(kgAlbum({})).resolves.toMatchObject({ body: { code: 400 } });
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe("酷狗歌手详情", () => {
  it("按名称解析歌手并返回资料、归一化歌曲与完整专辑", async () => {
    routeRequests({
      "/v1/search/author": {
        status: 1,
        error_code: 0,
        data: { lists: [{ AuthorId: 7 }] },
      },
      "/kmr/v3/author": {
        status: 1,
        error_code: 0,
        data: {
          author_id: 7,
          author_name: "歌手&nbsp;甲",
          sizable_avatar: "http://artist.test/{size}.jpg",
          fansnums: 12,
          intro: "歌手简介",
        },
      },
      "/kmr/v1/audio_group/author": {
        status: 1,
        error_code: 0,
        total: 1,
        data: [
          {
            audio_id: 1001,
            album_audio_id: 2001,
            audio_name: "歌手歌曲",
            album_id: 9,
            album_name: "歌手专辑",
            author_name: "歌手 甲",
            hash: "artist-hash",
            filesize: 400,
            hash_320: "artist-hash-320",
            filesize_320: 900,
            timelength: 210000,
            trans_param: { union_cover: "http://cover.test/{size}.jpg" },
            pay_type: 1,
          },
        ],
      },
      "/kmr/v1/author/albums": {
        status: 1,
        error_code: 0,
        total: 1,
        data: [
          {
            album_id: 9,
            album_name: "歌手专辑",
            sizable_cover: "http://album.test/{size}.jpg",
            author_name: "歌手 甲",
            publish_date: "2023-01-01",
            song_count: 10,
          },
        ],
      },
    });

    const result = await kgArtist({ id: "歌手甲" });
    expect(result.body).toMatchObject({
      code: 200,
      artist: {
        id: "7",
        name: "歌手 甲",
        cover: "https://artist.test/300.jpg",
        avatar: "https://artist.test/300.jpg",
        songCount: 1,
        albumCount: 1,
        fansCount: 12,
        intro: "歌手简介",
      },
      albums: [
        {
          id: "9",
          name: "歌手专辑",
          cover: "https://album.test/300.jpg",
          artist: "歌手 甲",
          artistId: "7",
          trackCount: 10,
          publishTime: "2023-01-01",
        },
      ],
    });
    const songs = result.body.songs as KGSong[];
    expect(songs).toEqual([
      expect.objectContaining({
        id: "1001",
        albumAudioId: 2001,
        hash: "artist-hash",
        name: "歌手歌曲",
        artist: "歌手 甲",
        artists: [{ id: "7", name: "歌手 甲" }],
        album: "歌手专辑",
        albumId: "9",
        duration: 210000,
        cover: "https://cover.test/300.jpg",
        qualities: ["128k", "320k"],
        hashes: { "128k": "artist-hash", "320k": "artist-hash-320" },
        sizes: { "128k": 400, "320k": 900 },
        pay: { payplay: 1, privilege: undefined, pkg_price: undefined, price: undefined },
      }),
    ]);

    const search = new URL(requestContaining("/v1/search/author").url);
    expect(search.searchParams.get("keyword")).toBe("歌手甲");
    expect(search.searchParams.get("pagesize")).toBe("1");

    const detailRequest = requestContaining("/kmr/v3/author");
    expect(jsonBody(detailRequest)).toEqual({ author_id: "7" });
    expect(detailRequest.headers?.["kg-tid"]).toBe("36");

    const songsRequest = requestContaining("/kmr/v1/audio_group/author");
    expect(new URL(songsRequest.url).hostname).toBe("openapi.kugou.com");
    expect(songsRequest.headers?.["x-router"]).toBe("openapi.kugou.com");
    expect(songsRequest.headers?.["kg-tid"]).toBe("220");
    expect(jsonBody(songsRequest)).toMatchObject({
      author_id: "7",
      pagesize: 300,
      page: 1,
      sort: 1,
      area_code: "all",
    });
    expect(jsonBody(songsRequest).key).toMatch(/^[a-f0-9]{32}$/);
    expect(Number(jsonBody(songsRequest).clienttime)).toBeGreaterThan(0);

    const albumsRequest = requestContaining("/kmr/v1/author/albums");
    expect(new URL(albumsRequest.url).hostname).toBe("gateway.kugou.com");
    expect(albumsRequest.headers?.["x-router"]).toBe("openapi.kugou.com");
    expect(jsonBody(albumsRequest)).toEqual({
      author_id: "7",
      pagesize: 300,
      page: 1,
      sort: 3,
      category: 1,
      area_code: "all",
    });
  });

  it("缺 ID 时不发请求", async () => {
    await expect(kgArtist({})).resolves.toMatchObject({ body: { code: 400 } });
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe("酷狗公开歌单", () => {
  it("数字歌单先换全局 ID，再归一化歌曲音质与付费信息", async () => {
    routeRequests({
      "mobilecdn.kugou.com/api/v3/special/info": {
        status: 1,
        error_code: 0,
        data: { global_specialid: "col_123" },
      },
      "/pubsongs/v2/get_other_list_file_nofilt": {
        status: 1,
        error_code: 0,
        data: {
          count: 2,
          list_info: {
            name: "公开歌单",
            intro: "歌单介绍",
            pic: "http://playlist.test/{size}.jpg",
            list_create_username: "创建者",
          },
          songs: [
            {
              hash: "play-hash",
              audio_id: 10,
              mixsongid: 20,
              name: "歌手甲 - 歌名甲",
              albuminfo: { id: 9, name: "专辑甲" },
              singerinfo: [{ id: 7, name: "歌手甲" }],
              cover: "http://song.test/{size}.jpg",
              size: 400,
              timelen: 230000,
              feetype: 1,
              privilege: 8,
              download: [{ hash: "play-hash", pay_type: 2 }],
              relate_goods: [
                { level: 4, hash: "play-hash-320", size: 900 },
                { level: 5, hash: "play-hash-flac", size: 3000 },
                { level: 6, hash: "play-hash-high", size: 6000 },
              ],
            },
            { hash: "second-hash", name: "无分隔歌名" },
          ],
        },
      },
    });

    const result = await kgPlaylist({ id: "123" });
    expect(result.body).toMatchObject({
      code: 200,
      id: "col_123",
      name: "公开歌单",
      description: "歌单介绍",
      creator: "创建者",
      cover: "https://playlist.test/300.jpg",
      coverOriginal: "https://playlist.test/480.jpg",
      total: 2,
    });
    const songs = result.body.songs as KGSong[];
    expect(songs[0]).toMatchObject({
      id: "10",
      audioId: 10,
      albumAudioId: 20,
      hash: "play-hash",
      name: "歌名甲",
      artist: "歌手甲",
      artists: [{ id: 7, name: "歌手甲" }],
      artistId: 7,
      album: "专辑甲",
      albumId: "9",
      duration: 230000,
      cover: "https://song.test/300.jpg",
      qualities: ["128k", "320k", "flac", "flac24bit"],
      hashes: {
        "128k": "play-hash",
        "320k": "play-hash-320",
        flac: "play-hash-flac",
        flac24bit: "play-hash-high",
      },
      sizes: { "128k": 400, "320k": 900, flac: 3000, flac24bit: 6000 },
      pay: { payplay: 2, privilege: 8, feetype: 1 },
    });
    expect(songs[1]).toMatchObject({
      id: "second-hash",
      audioId: 0,
      hash: "second-hash",
      name: "无分隔歌名",
      artist: "",
      album: "",
      albumId: "",
      duration: 0,
      qualities: [],
      sizes: {},
    });

    const infoRequest = requestContaining("/api/v3/special/info");
    expect(new URL(infoRequest.url).searchParams.get("specialid")).toBe("123");
    const listRequest = requestContaining("/pubsongs/v2/get_other_list_file_nofilt");
    const listUrl = new URL(listRequest.url);
    expect(listUrl.hostname).toBe("gateway.kugou.com");
    expect(listUrl.searchParams.get("global_collection_id")).toBe("col_123");
    expect(listUrl.searchParams.get("begin_idx")).toBe("0");
    expect(listUrl.searchParams.get("pagesize")).toBe("300");
    expect(listUrl.searchParams.get("area_code")).toBe("1");
    expect(listUrl.searchParams.get("personal_switch")).toBe("1");
  });

  it("缺 ID 时不发请求", async () => {
    await expect(kgPlaylist({})).resolves.toMatchObject({ body: { code: 400 } });
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe("酷狗歌词", () => {
  const rawKrc = "[ti:测试]\n[00:01.00]<0,500,0>你<500,500,0>好";

  it("逐字候选下载 KRC 并解密为多种文本", async () => {
    const encrypted = await encodeKrc(rawKrc);
    routeRequests({
      "/search": {
        candidates: [{ id: "ly1", accesskey: "key1", krctype: 1, contenttype: 0 }],
        status: 200,
      },
      "/download": { status: 200, fmt: "krc", content: encrypted },
    });

    const result = await kgLyric({ hash: "song-hash", name: "晴天", duration: 240.9 });
    expect(result.body.code).toBe(200);
    expect(result.body.krc).toBe(rawKrc);
    expect(result.body.lrc).toContain("你");
    expect(result.body.lrc).toContain("好");
    expect(result.body.trans).toBeUndefined();
    expect(result.body.roma).toBeUndefined();

    const searchRequest = requestContaining("lyrics.kugou.com/search");
    const searchUrl = new URL(searchRequest.url);
    expect(searchUrl.searchParams.get("keyword")).toBe("晴天");
    expect(searchUrl.searchParams.get("hash")).toBe("song-hash");
    expect(searchUrl.searchParams.get("timelength")).toBe("240");
    expect(searchRequest.headers).toMatchObject({
      "KG-RC": "1",
      "KG-THash": "expand_search_manager.cpp:852736169:451",
      "User-Agent": "KuGou2012-9020-ExpandSearchManager",
    });

    const downloadUrl = new URL(requestContaining("lyrics.kugou.com/download").url);
    expect(downloadUrl.searchParams.get("id")).toBe("ly1");
    expect(downloadUrl.searchParams.get("accesskey")).toBe("key1");
    expect(downloadUrl.searchParams.get("fmt")).toBe("krc");
  });

  it("行级候选下载 base64 LRC 并支持分钟秒文本时长", async () => {
    const lyric = "[00:00.00]测试歌词";
    routeRequests({
      "/search": {
        candidates: [{ id: "ly2", accesskey: "key2", krctype: 0, contenttype: 0 }],
      },
      "/download": {
        status: 200,
        fmt: "lrc",
        content: btoa(String.fromCharCode(...new TextEncoder().encode(lyric))),
      },
    });

    const result = await kgLyric({ hash: "h", name: "歌", duration: "03:20" });
    expect(result.body).toEqual({ code: 200, lrc: lyric });
    expect(
      new URL(requestContaining("lyrics.kugou.com/search").url).searchParams.get("timelength"),
    ).toBe("200");
    expect(
      new URL(requestContaining("lyrics.kugou.com/download").url).searchParams.get("fmt"),
    ).toBe("lrc");
  });

  it("无候选返回 404，下载内容或格式错误转为业务错误", async () => {
    routeRequests({ "/search": { candidates: [] } });
    await expect(kgLyric({ hash: "none", name: "无", duration: 1 })).resolves.toMatchObject({
      body: { code: 404, message: "no lyric candidate" },
    });
    expect(requestMock).toHaveBeenCalledTimes(1);

    requestMock.mockReset();
    routeRequests({
      "/search": { candidates: [{ id: "ly3", accesskey: "key3", krctype: 1 }] },
      "/download": { fmt: "krc", content: "!!!invalid!!!" },
    });
    const broken = await kgLyric({ hash: "h", name: "歌", duration: 1 });
    expect(broken.body.code).toBe(500);
    expect(broken.body.message).toBeTruthy();

    requestMock.mockReset();
    routeRequests({
      "/search": { candidates: [{ id: "ly4", accesskey: "key4", krctype: 0 }] },
      "/download": { fmt: "xml", content: "abc" },
    });
    await expect(kgLyric({ hash: "h", name: "歌", duration: 1 })).resolves.toMatchObject({
      body: { code: 500, message: "unknown lyric fmt: xml" },
    });
  });

  it("缺 hash 不请求，上游请求失败转为 500 业务码", async () => {
    await expect(kgLyric({})).resolves.toMatchObject({ body: { code: 400 } });
    expect(requestMock).not.toHaveBeenCalled();

    routeRequests({ "/search": { error_code: 500, errmsg: "failed" } });
    const failed = await kgLyric({ hash: "h", name: "歌", duration: 1 });
    expect(failed.body.code).toBe(500);
    expect(String(failed.body.message)).toContain("500");
  });
});

describe("酷狗歌曲评论", () => {
  it("按 POST 网关参数获取精彩评论并原样返回", async () => {
    const body = {
      status: 1,
      error_code: 0,
      data: { count: 1, current_page: 1, list: [{ id: 1, content: "精彩" }] },
    };
    routeRequests({ "/mcomment/v1/cmtlist": body });

    const result = await kgComment({ id: 456, page: 2, limit: 50 });
    expect(result).toEqual({ status: 200, body });
    const request = requestContaining("/mcomment/v1/cmtlist");
    expect(request.method).toBe("POST");
    expect(new URL(request.url).hostname).toBe("gateway.kugou.com");
    const query = Object.fromEntries(new URL(request.url).searchParams);
    expect(query).toMatchObject({
      mixsongid: "456",
      need_show_image: "1",
      p: "2",
      pagesize: "50",
      show_classify: "0",
      show_hotword_list: "0",
      extdata: "0",
      code: "fc4be23b4e972707f36b8a828a93ba8a",
    });
    expect(request.headers?.["Content-Type"]).toBe("application/json");
    expect(request.body).toBe("");
  });
});

describe("酷狗当前用户资料", () => {
  it("未登录返回 loggedIn false 且不请求资料", async () => {
    await expect(kgUser({})).resolves.toEqual({
      status: 200,
      body: { code: 200, loggedIn: false },
    });
    expect(requestMock).not.toHaveBeenCalled();
    expect(getCookiesMock).toHaveBeenCalledWith({ platform: "kugou" });
  });

  it("从持久 cookie 读取会话并用 RSA 加密 token 后查资料", async () => {
    getCookiesMock.mockResolvedValue({ cookie: "token=top-secret-token; userid=123; vip_type=1" });
    routeRequests({
      "/v3/get_my_info": {
        status: 1,
        error_code: 0,
        data: { nickname: "听众", user_pic: "http://avatar.test/a.jpg", vip_type: 1 },
      },
    });

    const result = await kgUser({});
    expect(result).toEqual({
      status: 200,
      body: {
        code: 200,
        loggedIn: true,
        profile: {
          userId: "123",
          nickname: "听众",
          avatarUrl: "https://avatar.test/a.jpg",
          isVip: true,
          vipLevel: 1,
        },
      },
    });
    const request = requestContaining("/v3/get_my_info");
    expect(request.method).toBe("POST");
    expect(request.headers?.["x-router"]).toBe("usercenter.kugou.com");
    expect(new URL(request.url).searchParams.get("plat")).toBe("1");
    const body = jsonBody(request);
    expect(body).toMatchObject({ usertype: 1, userid: 123 });
    expect(Number(body.visit_time)).toBeGreaterThan(0);
    expect(String(body.p)).toMatch(/^[0-9A-F]+$/);
    expect(JSON.stringify({ url: request.url, body })).not.toContain("top-secret-token");
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it("标准会员缺失字段时回退会话缓存并查询联合会员", async () => {
    getCookiesMock.mockResolvedValue({
      cookie:
        "token=tok; userid=456; vip_type=0; nickname=缓存听众; avatar=http://avatar.test/cache.jpg",
    });
    routeRequests({
      "/v3/get_my_info": { status: 1, error_code: 0, data: {} },
      "/v1/get_union_vip": { status: 1, error_code: 0, data: { busi_vip: [{ is_vip: 1 }] } },
    });

    const result = await kgUser({});
    expect(result.body).toMatchObject({
      loggedIn: true,
      profile: {
        userId: "456",
        nickname: "缓存听众",
        avatarUrl: "https://avatar.test/cache.jpg",
        isVip: true,
        vipLevel: 0,
      },
    });
    const request = requestContaining("/v1/get_union_vip");
    const url = new URL(request.url);
    expect(url.hostname).toBe("kugouvip.kugou.com");
    expect(url.searchParams.get("busi_type")).toBe("concept");
    expect(requestMock).toHaveBeenCalledTimes(2);
  });
});

describe("酷狗接口注册与推荐入口", () => {
  it("渲染层接口名及别名均映射到对应实现", async () => {
    await expect(callKugou("song_info", {})).resolves.toMatchObject({ body: { code: 400 } });
    await expect(callKugou("song_detail", {})).resolves.toMatchObject({ body: { code: 400 } });
    await expect(callKugou("lyric", {})).resolves.toMatchObject({ body: { code: 400 } });
    await expect(callKugou("album", {})).resolves.toMatchObject({ body: { code: 400 } });
    await expect(callKugou("album_detail", {})).resolves.toMatchObject({ body: { code: 400 } });
    await expect(callKugou("artist", {})).resolves.toMatchObject({ body: { code: 400 } });
    await expect(callKugou("artist_detail", {})).resolves.toMatchObject({ body: { code: 400 } });
    await expect(callKugou("playlist", {})).resolves.toMatchObject({ body: { code: 400 } });
    await expect(callKugou("playlist_detail", {})).resolves.toMatchObject({ body: { code: 400 } });
    await expect(callKugou("user", {})).resolves.toMatchObject({ body: { loggedIn: false } });
    await expect(callKugou("user_detail", {})).resolves.toMatchObject({
      body: { loggedIn: false },
    });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("未接入的推荐场景显式拒绝且不请求网络", async () => {
    for (const scene of ["home", "heart", "listen", "unknown"]) {
      const error = await kgRecommend({ scene }).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(KugouRecommendationError);
      expect((error as KugouRecommendationError).kind).toBe("unsupported");
    }
    expect(requestMock).not.toHaveBeenCalled();
  });
});
