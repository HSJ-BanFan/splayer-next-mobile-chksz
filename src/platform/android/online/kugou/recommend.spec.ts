/**
 * 酷狗个性化推荐数据层的单元测试
 *
 * 原生 HTTP 插件与 cookie 罐被打桩，不访问网络也不使用真实账号；
 * u_info 的期望密文由 node:crypto 独立加密生成，响应样本只用于验证结构发现与归一化
 */

import { createCipheriv } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestMock, getCookiesMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
  getCookiesMock: vi.fn(),
}));

vi.mock("../../plugins/http", () => ({
  httpPlugin: { request: requestMock, getPlatformCookies: getCookiesMock },
}));

import { PlatformRequestError } from "../http";
import { callKugou } from "./api";
import { getDeviceMid, signParamsKey } from "./crypto";
import { classifyKugouRecommendError, KugouRecommendationError } from "./recommend/errors";
import { normalizeKugouRecommendedSongs } from "./recommend/normalize";
import {
  buildKugouEverydayQuery,
  buildKugouPersonalFmBody,
  buildKugouPersonalFmQuery,
  encryptKugouUInfo,
} from "./recommend/request";
import { parseKugouPersonalSession, readKugouPersonalSession } from "./recommend/session";
import type { KugouPersonalSession } from "./recommend/session";

/** 参考实现的 u_info 密钥，测试中作为独立证据固定下来 */
const U_INFO_KEY = "269b560a2955ee7c8aeeeefaafe136da";

/** 参考实现的 u_info 初始向量 */
const U_INFO_IV = "6a74a4b145d6a017";

/** 固定的毫秒时间戳，避免签名与 clienttime 漂移 */
const NOW = 1766123456789;

/** 测试用登录会话 */
const SESSION: KugouPersonalSession = {
  userId: "123456",
  token: "token-value",
  vipType: "1",
};

/**
 * 用 node:crypto 独立加密 u_info 明文
 * @param token - 登录 token
 * @returns 小写十六进制密文
 */
const encryptUInfoIndependently = (token: string): string => {
  const cipher = createCipheriv(
    "aes-256-cbc",
    Buffer.from(U_INFO_KEY, "utf8"),
    Buffer.from(U_INFO_IV, "utf8"),
  );
  return Buffer.concat([cipher.update(JSON.stringify({ token }), "utf8"), cipher.final()]).toString(
    "hex",
  );
};

/** 最近一次插件请求的解析结果 */
interface ParsedRequest {
  url: URL;
  method?: string;
  headers: Record<string, string>;
  rawBody?: string;
  body?: Record<string, unknown>;
}

/**
 * 取最近一次插件请求并解析查询串与 JSON 体
 * @returns 解析后的请求
 */
const lastRequest = (): ParsedRequest => {
  const call = requestMock.mock.calls.at(-1)?.[0] as {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  };
  return {
    url: new URL(call.url),
    method: call.method,
    headers: call.headers ?? {},
    rawBody: call.body,
    body: call.body ? (JSON.parse(call.body) as Record<string, unknown>) : undefined,
  };
};

/**
 * 让下一次插件请求返回指定 JSON 响应
 * @param body - 响应体
 * @param status - HTTP 状态码
 */
const respond = (body: unknown, status = 200): void => {
  requestMock.mockResolvedValue({ status, body: JSON.stringify(body) });
};

describe("酷狗推荐会话", () => {
  beforeEach(() => {
    requestMock.mockReset();
    getCookiesMock.mockReset();
  });

  it("从 cookie 文本解析 token、userid 与可选的 vip_type", () => {
    expect(
      parseKugouPersonalSession("Cookie: foo=bar; token=abc; userid=123456; vip_type=1"),
    ).toEqual({ userId: "123456", token: "abc", vipType: "1" });
    expect(parseKugouPersonalSession("KuGouToken=tok; userId=42")).toEqual({
      userId: "42",
      token: "tok",
    });
    expect(parseKugouPersonalSession("t=tok; uid=7")).toEqual({ userId: "7", token: "tok" });
  });

  it("缺少 token 或 userid 非法时视为未登录", () => {
    expect(parseKugouPersonalSession("")).toBeNull();
    expect(parseKugouPersonalSession("userid=123")).toBeNull();
    expect(parseKugouPersonalSession("token=abc")).toBeNull();
    expect(parseKugouPersonalSession("token=abc; userid=abc")).toBeNull();
    expect(parseKugouPersonalSession("token=abc; userid=0")).toBeNull();
  });

  it("从持久 cookie 罐读取酷狗会话", async () => {
    getCookiesMock.mockResolvedValue({ cookie: "token=abc; userid=42" });
    await expect(readKugouPersonalSession()).resolves.toEqual({ userId: "42", token: "abc" });
    expect(getCookiesMock).toHaveBeenCalledWith({ platform: "kugou" });

    getCookiesMock.mockResolvedValue({ canceled: true });
    await expect(readKugouPersonalSession()).resolves.toBeNull();
  });
});

describe("酷狗推荐请求构造", () => {
  beforeEach(() => {
    requestMock.mockReset();
    getCookiesMock.mockReset();
  });

  it("查询参数只保留平台，登录凭据不进入查询串", () => {
    expect(buildKugouEverydayQuery()).toEqual({
      platform: "android",
    });
    expect(buildKugouPersonalFmQuery()).toEqual({});
  });

  it("u_info 是 JSON token 的 AES-256-CBC 十六进制密文", async () => {
    expect(await encryptKugouUInfo("token-value")).toBe(encryptUInfoIndependently("token-value"));
    expect(await encryptKugouUInfo("")).toBe("");
  });

  it("私人 FM 默认 action 为 play 并只带基础字段", async () => {
    const body = await buildKugouPersonalFmBody(SESSION, { now: NOW });
    expect(body).toMatchObject({
      appid: 1005,
      clienttime: NOW,
      mid: getDeviceMid(),
      action: "play",
      recommend_source_locked: 0,
      song_pool_id: 0,
      callerid: 0,
      m_type: 1,
      platform: "android",
      area_code: 1,
      remain_songcnt: 0,
      clientver: 20489,
      is_overplay: 0,
      mode: "normal",
      fakem: "ca981cfc583a4c37f28d2d49000013c16a0a",
      key: signParamsKey(NOW),
      userid: "123456",
      kguid: "123456",
      token: "token-value",
      vip_type: "1",
      u_info: encryptUInfoIndependently("token-value"),
    });
    for (const optional of [
      "hash",
      "songid",
      "playtime",
      "cur_mark",
      "uuid",
      "vip_flags",
      "playlist_ver",
      "mark_list",
      "hash_like_list",
      "active_swtich",
      "new_sync_point",
      "is_channel",
      "client_playlist",
      "fix_playlist",
      "recommend_source",
      "black_singerid",
    ]) {
      expect(body).not.toHaveProperty(optional);
    }
  });

  it("私人 FM 在没有时间戳时使用当前毫秒时间", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      const body = await buildKugouPersonalFmBody(SESSION);
      expect(body.clienttime).toBe(NOW);
      expect(body.key).toBe(signParamsKey(NOW));
    } finally {
      vi.useRealTimers();
    }
  });

  it("私人 FM 按参考条件组装显式可选字段", async () => {
    const body = await buildKugouPersonalFmBody(SESSION, {
      now: NOW,
      action: "login",
      hash: "played-hash",
      songid: 99,
      playtime: 12,
      cur_mark: "mark",
      uuid: "uuid-1",
      vip_flags: 0,
      playlist_ver: "3",
      mark_list: "a,b",
      hash_like_list: ["a", "b"],
      active_switch: "1",
      new_sync_point: "9",
      is_channel: "1",
      song_pool_id: "8",
      callerid: "9",
      m_type: "2",
      area_code: "4",
      remain_songcnt: "6",
      recommend_source_locked: "7",
      is_overplay: 1,
      mode: "loop",
      vip_type: 0,
      client_playlist: [],
      fix_playlist: [],
      recommend_source: [{ id: 1 }],
      black_singerid: [7],
    });
    expect(body).toMatchObject({
      action: "login",
      hash: "played-hash",
      songid: 99,
      playtime: 12,
      cur_mark: "mark",
      uuid: "uuid-1",
      vip_flags: 0,
      playlist_ver: 3,
      mark_list: "a,b",
      hash_like_list: "a-b",
      active_swtich: "1",
      new_sync_point: 9,
      is_channel: 1,
      song_pool_id: 8,
      callerid: "9",
      m_type: 2,
      area_code: "4",
      remain_songcnt: 6,
      recommend_source_locked: "7",
      is_overplay: 1,
      mode: "loop",
      vip_type: 0,
      fix_playlist: [],
      recommend_source: [{ id: 1 }],
      black_singerid: [7],
    });
    expect(body).not.toHaveProperty("client_playlist");
  });

  it("play 不上报 new_sync_point，ios 不自动生成 u_info", async () => {
    const plainSession: KugouPersonalSession = { userId: "42", token: "tok" };
    const playBody = await buildKugouPersonalFmBody(plainSession, {
      now: NOW,
      action: "play",
      new_sync_point: 9,
      platform: "ios",
      u_info: "",
    });
    expect(playBody).not.toHaveProperty("new_sync_point");
    expect(playBody).not.toHaveProperty("u_info");
    expect(playBody).not.toHaveProperty("vip_type");
    expect(playBody.platform).toBe("ios");

    const customBody = await buildKugouPersonalFmBody(plainSession, {
      now: NOW,
      u_info: "opaque-u-info",
      is_channel: 0,
    });
    expect(customBody.u_info).toBe("opaque-u-info");
    expect(customBody).not.toHaveProperty("is_channel");
  });

  it("拒绝未知的私人 FM action", async () => {
    await expect(buildKugouPersonalFmBody(SESSION, { action: "next" })).rejects.toMatchObject({
      kind: "unsupported",
    });
  });
});

describe("酷狗推荐响应归一化", () => {
  it("不依赖容器名地发现 mobile 歌曲、扩展 group 并去重", () => {
    const payload = {
      status: 1,
      error_code: 0,
      data: {
        opaque_batch: [
          {
            hash: "h1",
            audio_id: 11,
            songname: "A &amp; B",
            singername: "歌手甲、歌手乙",
            album_name: "专辑",
            duration: 200,
            filesize: 1000,
            "320hash": "h1-320",
            "320filesize": 2000,
            trans_param: {
              union_cover: "http://imge.kugou.com/soft/collection/{size}/1.jpg",
            },
            group: [
              { hash: "h1-video", audio_id: 12, songname: "A 视频版", duration: 200 },
              { hash: "h1", audio_id: 11, songname: "重复条目" },
            ],
          },
          { hash: "h1", audio_id: 11, songname: "重复条目" },
          { notASong: true },
        ],
        unrelated: [{ AudioId: 5, SongName: "x", FileHash: "x", Duration: 1 }],
      },
    };
    const result = normalizeKugouRecommendedSongs(payload);
    expect(result.songs.map((song) => song.hash)).toEqual(["h1", "h1-video"]);
    expect(result.sources).toEqual(["$.data.opaque_batch"]);
    expect(result.songs[0]).toMatchObject({
      id: "11",
      audioId: 11,
      name: "A & B",
      artist: "歌手甲 / 歌手乙",
      album: "专辑",
      interval: 200,
      duration: 200000,
      hashes: { "128k": "h1", "320k": "h1-320" },
      sizes: { "128k": 1000, "320k": 2000 },
      qualities: ["128k", "320k"],
      albumCover: "https://imge.kugou.com/soft/collection/300/1.jpg",
    });
  });

  it("发现嵌套的 legacy 歌曲、扩展 Grp 并保留毫秒时长", () => {
    const payload = {
      result: {
        level1: {
          list: [
            {
              Audioid: 7,
              SongName: "旧 &amp; 歌",
              Singers: [{ id: 1, name: "甲" }],
              AlbumName: "旧专辑",
              Duration: 180,
              FileHash: "old",
              FileSize: 3000,
              HQFileHash: "old-hq",
              HQFileSize: 6000,
              Grp: [{ Audioid: 8, SongName: "旧变体", Duration: 181, FileHash: "old-2" }],
            },
          ],
        },
      },
    };
    const result = normalizeKugouRecommendedSongs(payload);
    expect(result.songs.map((song) => song.hash)).toEqual(["old", "old-2"]);
    expect(result.sources).toEqual(["$.result.level1.list"]);
    expect(result.songs[0]).toMatchObject({
      audioId: 7,
      name: "旧 & 歌",
      artist: "甲",
      album: "旧专辑",
      duration: 180000,
      hashes: { "128k": "old", "320k": "old-hq" },
    });
  });

  it("未知或畸形响应返回空结果而不猜测字段", () => {
    expect(normalizeKugouRecommendedSongs(null)).toEqual({ songs: [], sources: [] });
    expect(normalizeKugouRecommendedSongs("not json")).toEqual({ songs: [], sources: [] });
    expect(normalizeKugouRecommendedSongs({ data: { lists: [] }, msg: "ok" })).toEqual({
      songs: [],
      sources: [],
    });
    expect(
      normalizeKugouRecommendedSongs({
        data: {
          weird: [
            { hash: "h", audio_id: 1, songname: "缺歌手类型非法", singername: 123 },
            { FileHash: "legacy", SongName: "缺时长", Audioid: 2 },
            { hash: "", songname: "空 hash" },
          ],
        },
      }),
    ).toEqual({ songs: [], sources: [] });
  });
});

describe("酷狗推荐错误分类", () => {
  it("保留适配层已分类的错误", () => {
    expect(
      classifyKugouRecommendError(
        new KugouRecommendationError("sessionMissing", "请先登录酷狗账号"),
      ),
    ).toEqual({
      ok: false,
      kind: "sessionMissing",
      message: "请先登录酷狗账号",
      loginRequired: true,
    });
  });

  it("按公开码表映射登录失效与风控", () => {
    expect(
      classifyKugouRecommendError(
        new PlatformRequestError("酷狗网关返回错误码 20017", 200, { error_code: 20017 }),
      ),
    ).toMatchObject({
      ok: false,
      kind: "authExpired",
      loginRequired: true,
      status: 200,
      code: 20017,
    });
    expect(
      classifyKugouRecommendError(
        new PlatformRequestError("酷狗网关返回错误码 20018", 200, { errcode: 20018 }),
      ),
    ).toMatchObject({ kind: "authExpired", loginRequired: true, code: 20018 });
    expect(
      classifyKugouRecommendError(
        new PlatformRequestError("酷狗网关返回错误码 20028", 200, { err_code: 20028 }),
      ),
    ).toMatchObject({ ok: false, kind: "riskControl", loginRequired: false, code: 20028 });
  });

  it("按 HTTP 状态与响应解析结果分类", () => {
    expect(
      classifyKugouRecommendError(new PlatformRequestError("接口返回 429", 429)),
    ).toMatchObject({ kind: "rateLimited", status: 429, loginRequired: false });
    expect(
      classifyKugouRecommendError(new PlatformRequestError("酷狗网关返回 401", 401)),
    ).toMatchObject({ kind: "authExpired", status: 401, loginRequired: true });
    expect(
      classifyKugouRecommendError(
        new PlatformRequestError("酷狗网关返回 502", 502, { errcode: 9999 }),
      ),
    ).toMatchObject({
      kind: "upstreamRejected",
      status: 502,
      code: 9999,
      loginRequired: false,
    });
    expect(new SyntaxError("Unexpected token").constructor.name).toBe("SyntaxError");
    expect(classifyKugouRecommendError(new SyntaxError("Unexpected token"))).toMatchObject({
      kind: "invalidResponse",
      loginRequired: false,
    });
    expect(
      classifyKugouRecommendError(
        new PlatformRequestError("酷狗接口响应不是对象", 200, { text: "<html>" }),
      ),
    ).toMatchObject({ kind: "invalidResponse", status: 200 });
    expect(classifyKugouRecommendError(new Error("Network request failed"))).toMatchObject({
      kind: "network",
      message: "Network request failed",
      loginRequired: false,
    });
  });
});

describe("酷狗推荐平台入口", () => {
  beforeEach(() => {
    requestMock.mockReset();
    getCookiesMock.mockReset();
  });

  it("每日推荐走 POST、android 路由头与当前登录会话，查询串不带凭据", async () => {
    getCookiesMock.mockResolvedValue({ cookie: "token=tok; userid=42; vip_type=1" });
    respond({
      status: 1,
      error_code: 0,
      data: {
        some_unknown_bucket: [
          {
            hash: "daily-hash",
            audio_id: 1,
            songname: "每日一歌",
            singername: "歌手",
            album_name: "专辑",
            duration: 210,
            filesize: 1000,
          },
        ],
      },
    });
    const result = await callKugou("everyday_recommend");
    expect(getCookiesMock).toHaveBeenCalledWith({ platform: "kugou" });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      code: 200,
      sources: ["$.data.some_unknown_bucket"],
    });
    expect(result.body).not.toHaveProperty("experimental");
    expect(result.body.songs).toEqual([
      expect.objectContaining({ hash: "daily-hash", name: "每日一歌", duration: 210000 }),
    ]);

    const { url, method, headers, rawBody } = lastRequest();
    expect(url.origin).toBe("https://gateway.kugou.com");
    expect(url.pathname).toBe("/everyday_song_recommend");
    expect(method).toBe("POST");
    expect(rawBody).toBe("");
    expect(headers["x-router"]).toBe("everydayrec.service.kugou.com");
    expect(url.searchParams.get("platform")).toBe("android");
    expect(url.searchParams.has("userid")).toBe(false);
    expect(url.searchParams.has("token")).toBe(false);
    expect(url.searchParams.get("appid")).toBe("1005");
    expect(url.searchParams.get("signature")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("私人 FM 走有路由头的 POST，凭据只在签名体并标注 experimental", async () => {
    getCookiesMock.mockResolvedValue({ cookie: "token=tok; userid=42" });
    respond({
      status: 1,
      error_code: 0,
      data: {
        future_bucket: {
          opaque: [
            {
              hash: "fm-hash",
              audio_id: 7,
              songname: "FM 一歌",
              singername: "歌手",
              album_name: "专辑",
              duration: 180,
              filesize: 1000,
            },
          ],
        },
      },
    });
    const result = await callKugou("personal_recommend", {
      action: "login",
      now: NOW,
      hash: "played-hash",
      songid: 7,
      new_sync_point: 9,
    });
    expect(result.body).toMatchObject({
      code: 200,
      experimental: true,
      sources: ["$.data.future_bucket.opaque"],
    });
    expect(result.body.songs).toEqual([
      expect.objectContaining({ hash: "fm-hash", name: "FM 一歌", duration: 180000 }),
    ]);

    const { url, method, headers, body } = lastRequest();
    expect(url.pathname).toBe("/v2/personal_recommend");
    expect(method).toBe("POST");
    expect(headers["x-router"]).toBe("persnfm.service.kugou.com");
    expect(url.searchParams.has("userid")).toBe(false);
    expect(url.searchParams.has("token")).toBe(false);
    expect(url.searchParams.get("signature")).toMatch(/^[0-9a-f]{32}$/);
    expect(body).toMatchObject({
      action: "login",
      clienttime: NOW,
      mid: getDeviceMid(),
      userid: "42",
      kguid: "42",
      token: "tok",
      hash: "played-hash",
      songid: 7,
      new_sync_point: 9,
      key: signParamsKey(NOW),
      u_info: encryptUInfoIndependently("tok"),
    });
  });

  it("响应里没有可识别歌曲时返回空列表而不编造内容", async () => {
    getCookiesMock.mockResolvedValue({ cookie: "token=tok; userid=42" });
    respond({ status: 1, error_code: 0, data: { opaque: { future: true } } });
    const result = await callKugou("everyday_recommend");
    expect(result.body).toMatchObject({ code: 200, songs: [], sources: [] });
  });

  it("未登录时抛出 sessionMissing 且不发请求", async () => {
    getCookiesMock.mockResolvedValue({ cookie: "token=tok" });
    const error = await callKugou("everyday_recommend").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(KugouRecommendationError);
    expect(classifyKugouRecommendError(error)).toMatchObject({
      kind: "sessionMissing",
      loginRequired: true,
    });

    const personalError = await callKugou("personal_recommend").catch((caught: unknown) => caught);
    expect(classifyKugouRecommendError(personalError)).toMatchObject({
      kind: "sessionMissing",
      loginRequired: true,
    });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("未登录时不支持的 action 仍先报 unsupported", async () => {
    const error = await callKugou("personal_recommend", { action: "skip" }).catch(
      (caught: unknown) => caught,
    );
    expect(classifyKugouRecommendError(error)).toMatchObject({ kind: "unsupported" });
    expect(getCookiesMock).not.toHaveBeenCalled();
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("上游登录失效错误原样抛出并可归类为 authExpired", async () => {
    getCookiesMock.mockResolvedValue({ cookie: "token=tok; userid=42" });
    respond({ status: 0, error_code: 20017, error: "登录信息失效" });
    const error = await callKugou("everyday_recommend").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlatformRequestError);
    expect(classifyKugouRecommendError(error)).toMatchObject({
      kind: "authExpired",
      loginRequired: true,
      status: 200,
      code: 20017,
    });
  });
});
