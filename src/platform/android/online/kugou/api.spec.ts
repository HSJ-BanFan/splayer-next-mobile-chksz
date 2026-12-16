/**
 * 酷狗搜索、取址与歌手的单元测试
 *
 * 响应样本取自真实接口结构（已删掉与映射无关的字段），
 * 原生 HTTP 插件被打桩，断言签名参数、路由头与字段映射本身
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));

vi.mock("../../plugins/http", () => ({ httpPlugin: { request: requestMock } }));

import { callKugou } from "./api";
import { signParamsKey } from "./crypto";
import { kgArtist } from "./endpoints/artist";
import { kgSearch } from "./endpoints/search";
import { kgSongUrl } from "./endpoints/songUrl";

/**
 * 让下一次插件请求返回指定响应
 * @param body - 响应体
 */
const respond = (body: unknown): void => {
  requestMock.mockResolvedValue({ status: 200, body: JSON.stringify(body) });
};

/** 取最近一次请求的参数 */
const lastRequest = (): {
  url: URL;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
} => {
  const call = requestMock.mock.calls.at(-1)?.[0] as {
    url: string;
    headers: Record<string, string>;
    body?: string;
  };
  return {
    url: new URL(call.url),
    headers: call.headers,
    body: call.body ? (JSON.parse(call.body) as Record<string, unknown>) : undefined,
  };
};

/** mobilecdn 单曲样本 */
const MOBILE_RESPONSE = {
  status: 1,
  error_code: 0,
  data: {
    total: 1,
    info: [
      {
        hash: "abc",
        audio_id: 123,
        album_audio_id: 456,
        songname: "晴天",
        singername: "周杰伦、方文山",
        album_id: "789",
        album_name: "叶惠美",
        duration: 269,
        filesize: 4300000,
        "320hash": "hash320",
        "320filesize": 10000000,
        sqhash: "hashsq",
        sqfilesize: 30000000,
        pay_type: 3,
        privilege: 10,
        feetype: 1,
        trans_param: {
          union_cover: "http://imge.kugou.com/soft/collection/{size}/1.jpg",
          songname_suffix: "",
        },
        group: [{ hash: "abc", audio_id: 123, songname: "晴天", duration: 269 }],
      },
    ],
  },
};

describe("酷狗搜索", () => {
  beforeEach(() => requestMock.mockReset());

  it("单曲搜索映射音质分级、歌手与封面", async () => {
    respond(MOBILE_RESPONSE);
    const result = await kgSearch({ keywords: "周杰伦", type: 0, page: 1, limit: 20 });

    expect(result.body).toMatchObject({ code: 200, total: 1 });
    expect(result.body.songs).toEqual([
      expect.objectContaining({
        hash: "abc",
        audioId: 123,
        albumAudioId: 456,
        name: "晴天",
        artist: "周杰伦 / 方文山",
        album: "叶惠美",
        duration: 269000,
        qualities: ["128k", "320k", "flac"],
        sizes: { "128k": 4300000, "320k": 10000000, flac: 30000000 },
        hashes: { "128k": "abc", "320k": "hash320", flac: "hashsq" },
        cover: "https://imge.kugou.com/soft/collection/300/1.jpg",
        coverOriginal: "https://imge.kugou.com/soft/collection/480/1.jpg",
      }),
    ]);

    const { url } = lastRequest();
    expect(url.host).toBe("mobilecdn.kugou.com");
    expect(url.searchParams.get("pagesize")).toBe("20");
  });

  it("mobilecdn 失败时改用 songsearch 兜底", async () => {
    requestMock.mockResolvedValueOnce({ status: 200, body: "not json" }).mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({
        data: {
          total: 1,
          lists: [
            {
              Audioid: 1,
              SongName: "夜的第七章",
              Singers: [{ id: 1, name: "周杰伦" }],
              AlbumName: "依然范特西",
              AlbumID: 2,
              Duration: 273,
              FileHash: "legacyhash",
              FileSize: 4000000,
              HQFileHash: "legacyhq",
              HQFileSize: 9000000,
              PayType: 0,
              Privilege: 8,
            },
          ],
        },
      }),
    });

    const result = await kgSearch({ keywords: "周杰伦", type: 0 });
    expect(result.body.songs).toEqual([
      expect.objectContaining({
        hash: "legacyhash",
        name: "夜的第七章",
        artist: "周杰伦",
        album: "依然范特西",
        duration: 273000,
        qualities: ["128k", "320k"],
      }),
    ]);
    const { url } = lastRequest();
    expect(url.host).toBe("songsearch.kugou.com");
  });

  it("专辑搜索带上路由头与签名", async () => {
    respond({
      status: 1,
      error_code: 0,
      data: {
        total: 1,
        lists: [
          {
            albumid: 1,
            albumname: "叶惠美",
            singer: "周杰伦",
            img: "http://x/{size}.jpg",
            songcount: 11,
          },
        ],
      },
    });

    const result = await kgSearch({ keywords: "周杰伦", type: 8 });
    expect(result.body.albums).toEqual([
      expect.objectContaining({
        id: "1",
        name: "叶惠美",
        artist: "周杰伦",
        trackCount: 11,
        cover: "https://x/300.jpg",
      }),
    ]);

    const { url, headers } = lastRequest();
    expect(url.pathname).toBe("/v1/search/album");
    expect(url.searchParams.get("platform")).toBe("AndroidFilter");
    expect(url.searchParams.get("appid")).toBe("1005");
    expect(url.searchParams.get("dfid")).toBe("-");
    expect(url.searchParams.get("signature")).toMatch(/^[0-9a-f]{32}$/);
    expect(headers["x-router"]).toBe("complexsearch.kugou.com");
  });

  it("歌手搜索映射", async () => {
    respond({
      status: 1,
      error_code: 0,
      data: {
        total: 1,
        lists: [
          { AuthorId: 1, AuthorName: "周杰伦", Avatar: "http://x/{size}.jpg", AudioCount: 300 },
        ],
      },
    });
    const artists = await kgSearch({ keywords: "周杰伦", type: 9 });
    expect(artists.body.artists).toEqual([
      expect.objectContaining({ id: "1", name: "周杰伦", songCount: 300 }),
    ]);
    expect(lastRequest().url.pathname).toBe("/v1/search/author");
  });

  it("歌单搜索映射", async () => {
    respond({
      status: 1,
      error_code: 0,
      data: {
        total: 1,
        lists: [{ gid: "g1", specialname: "周杰伦精选", nickname: "某人", song_count: 20 }],
      },
    });
    const playlists = await kgSearch({ keywords: "周杰伦", type: 2 });
    expect(playlists.body.playlists).toEqual([
      expect.objectContaining({ id: "g1", name: "周杰伦精选", creator: "某人", trackCount: 20 }),
    ]);
    expect(lastRequest().url.pathname).toBe("/v1/search/special");
  });

  it("缺少关键词不发请求", async () => {
    const result = await kgSearch({ keywords: "" });
    expect(result.body).toMatchObject({ code: 400 });
    expect(requestMock).not.toHaveBeenCalled();
  });
});

describe("酷狗取址", () => {
  beforeEach(() => requestMock.mockReset());

  it("按档位从高到低降级，取到直链即返回", async () => {
    requestMock
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({ status: 1, errcode: 0, url: [] }),
      })
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({ status: 1, errcode: 0, url: [] }),
      })
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          status: 1,
          errcode: 0,
          url: ["https://trackercdn.kugou.com/128.mp3"],
          extName: "mp3",
        }),
      });

    const result = await kgSongUrl({ hash: "ABC", albumId: 1, audioId: 2, level: "lossless" });
    expect(result.body).toMatchObject({
      code: 200,
      data: { url: "https://trackercdn.kugou.com/128.mp3" },
    });
    expect((result.body.data as { quality: string }).quality).toBe("128");
    expect(requestMock).toHaveBeenCalledTimes(3);

    const { url, headers } = lastRequest();
    expect(url.searchParams.get("hash")).toBe("abc");
    expect(url.searchParams.get("quality")).toBe("128");
    expect(url.searchParams.get("album_audio_id")).toBe("2");
    expect(url.searchParams.get("key")).toMatch(/^[0-9a-f]{32}$/);
    expect(headers["x-router"]).toBe("trackercdn.kugou.com");
  });

  it("mp4 直链不算音频，继续降档直到全部落空", async () => {
    requestMock.mockResolvedValue({
      status: 200,
      body: JSON.stringify({
        status: 1,
        errcode: 0,
        url: ["https://trackercdn.kugou.com/video.mp4"],
        extName: "mp4",
      }),
    });

    const result = await kgSongUrl({ hash: "abc", level: "lq" });
    expect(result.body.code).not.toBe(200);
    expect((result.body.message as string).length).toBeGreaterThan(0);
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it("上游错误码以异常抛出，交给调用方降级", async () => {
    requestMock.mockResolvedValue({
      status: 200,
      body: JSON.stringify({ status: 0, errcode: 20010, error: "歌曲已下架", url: [] }),
    });
    await expect(kgSongUrl({ hash: "abc", level: "sq" })).rejects.toThrow(/20010/);
  });

  it("缺少 hash 直接返回 400", async () => {
    const result = await kgSongUrl({ hash: "" });
    expect(result.body).toMatchObject({ code: 400 });
    expect(requestMock).not.toHaveBeenCalled();
  });
});

/** 歌手接口的响应样本，按路径分发 */
const ARTIST_RESPONSES: Record<string, unknown> = {
  "/v1/search/author": { status: 1, error_code: 0, data: { lists: [{ AuthorId: 12345 }] } },
  "/kmr/v3/author": {
    data: {
      author_id: 12345,
      author_name: "周杰伦",
      sizable_avatar: "http://avatar/{size}.jpg",
      fansnums: 1000,
      intro: "华语流行歌手",
    },
  },
  "/kmr/v1/audio_group/author": {
    total: 1,
    data: [
      {
        audio_id: 101,
        album_audio_id: 202,
        audio_name: "晴天",
        album_id: 303,
        album_name: "叶惠美",
        author_name: "周杰伦",
        authors: [{ author_id: 88, author_name: "周杰伦" }],
        hash: "hash128",
        filesize: 4300000,
        timelength: 269000,
        hash_320: "hash320",
        filesize_320: 10000000,
        trans_param: { union_cover: "http://imge/{size}.jpg" },
        pay_type: 3,
      },
    ],
  },
  "/kmr/v1/author/albums": {
    total: 1,
    data: [
      {
        album_id: 303,
        album_name: "叶惠美",
        sizable_cover: "http://img/{size}.jpg",
        author_name: "周杰伦",
        song_count: 11,
        publish_date: "2003-07-31",
      },
    ],
  },
};

/**
 * 让网关请求按路径返回歌手接口样本
 */
const respondArtist = (): void => {
  requestMock.mockImplementation(async (call: { url: string }) => {
    const path = new URL(call.url).pathname;
    return { status: 200, body: JSON.stringify(ARTIST_RESPONSES[path] ?? {}) };
  });
};

/** 按路径取已发出的请求 */
const requestsByPath = (path: string) =>
  requestMock.mock.calls
    .map(([call]) => {
      const request = call as { url: string; headers: Record<string, string>; body?: string };
      return {
        url: new URL(request.url),
        headers: request.headers,
        body: request.body ? (JSON.parse(request.body) as Record<string, unknown>) : undefined,
      };
    })
    .filter((request) => request.url.pathname === path);

describe("酷狗歌手", () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  it("歌手名解析为 ID 并映射资料、歌曲与专辑", async () => {
    respondArtist();
    const result = await kgArtist({ id: "周杰伦" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      code: 200,
      artist: {
        id: "12345",
        name: "周杰伦",
        cover: "https://avatar/300.jpg",
        avatar: "https://avatar/300.jpg",
        songCount: 1,
        albumCount: 1,
        fansCount: 1000,
        intro: "华语流行歌手",
      },
      songs: [
        expect.objectContaining({
          id: "101",
          audioId: 101,
          albumAudioId: 202,
          hash: "hash128",
          name: "晴天",
          artist: "周杰伦",
          album: "叶惠美",
          albumId: "303",
          duration: 269000,
          interval: 269,
          qualities: ["128k", "320k"],
          hashes: { "128k": "hash128", "320k": "hash320" },
          sizes: { "128k": 4300000, "320k": 10000000 },
          cover: "https://imge/300.jpg",
          pay: expect.objectContaining({ payplay: 3 }),
        }),
      ],
      albums: [
        expect.objectContaining({
          id: "303",
          name: "叶惠美",
          cover: "https://img/300.jpg",
          artist: "周杰伦",
          artistId: "12345",
          trackCount: 11,
          publishTime: "2003-07-31",
        }),
      ],
    });

    const [search] = requestsByPath("/v1/search/author");
    expect(search.url.searchParams.get("keyword")).toBe("周杰伦");
    expect(search.url.searchParams.get("pagesize")).toBe("1");

    const [detail] = requestsByPath("/kmr/v3/author");
    expect(detail.url.host).toBe("gateway.kugou.com");
    expect(detail.url.searchParams.get("appid")).toBe("1005");
    expect(detail.url.searchParams.get("signature")).toMatch(/^[0-9a-f]{32}$/);
    expect(detail.headers["x-router"]).toBe("openapi.kugou.com");
    expect(detail.headers["kg-tid"]).toBe("36");
    expect(detail.body).toEqual({ author_id: "12345" });
  });

  it("歌手歌曲走 openapi 域名并携带参数密钥", async () => {
    respondArtist();
    await kgArtist({ id: "周杰伦" });

    const [songs] = requestsByPath("/kmr/v1/audio_group/author");
    expect(songs.url.host).toBe("openapi.kugou.com");
    expect(songs.headers["x-router"]).toBe("openapi.kugou.com");
    expect(songs.headers["kg-tid"]).toBe("220");
    expect(songs.body).toMatchObject({
      author_id: "12345",
      pagesize: 300,
      page: 1,
      sort: 1,
      area_code: "all",
    });
    expect(typeof songs.body?.clienttime).toBe("number");
    expect(songs.body?.key).toBe(signParamsKey(songs.body?.clienttime as number));

    const [albums] = requestsByPath("/kmr/v1/author/albums");
    expect(albums.url.host).toBe("gateway.kugou.com");
    expect(albums.headers["kg-tid"]).toBe("36");
    expect(albums.body).toEqual({
      author_id: "12345",
      pagesize: 300,
      page: 1,
      sort: 3,
      category: 1,
      area_code: "all",
    });
  });

  it("数字 ID 直接使用，不再搜索歌手", async () => {
    respondArtist();
    const result = await kgArtist({ id: "12345" });

    expect(result.body).toMatchObject({ code: 200 });
    expect(requestsByPath("/v1/search/author")).toHaveLength(0);
    expect(requestsByPath("/kmr/v3/author")).toHaveLength(1);
  });

  it("参数密钥签名与桌面版公式一致", () => {
    expect(signParamsKey(1797437001)).toBe("9766593078f71b9150d0bd3ffad8c899");
  });

  it("缺少 id 直接返回 400", async () => {
    const result = await callKugou("artist", { id: "" });
    expect(result.body).toMatchObject({ code: 400 });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("歌手名不存在时报错", async () => {
    requestMock.mockResolvedValue({
      status: 200,
      body: JSON.stringify({ status: 1, error_code: 0, data: { lists: [] } }),
    });
    await expect(kgArtist({ id: "不存在的歌手" })).rejects.toThrow(/不存在/);
  });
});
