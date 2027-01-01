/**
 * 推荐、私人 FM 与新碟类接口
 */

import type { NeteaseModule } from "../types";
import { numberParam, stringParam } from "../types";

/**
 * 每日推荐歌曲
 * @param _query - 无额外参数
 * @param request - 请求函数
 * @returns 推荐歌曲
 */
const recommendSongs: NeteaseModule = (_query, request) =>
  request("/api/v3/discovery/recommend/songs", {}, { crypto: "weapi" });

/**
 * 每日推荐歌单
 * @param _query - 无额外参数
 * @param request - 请求函数
 * @returns 推荐歌单
 */
const recommendResource: NeteaseModule = (_query, request) =>
  request("/api/v1/discovery/recommend/resource", {}, { crypto: "weapi" });

/**
 * 推荐歌单（未登录也可见）
 * @param query - limit
 * @param request - 请求函数
 * @returns 歌单列表
 */
const personalized: NeteaseModule = (query, request) =>
  request(
    "/api/personalized/playlist",
    { limit: numberParam(query.limit, 30), total: true, n: 1000 },
    { crypto: "weapi" },
  );

/**
 * 私人 FM
 * @param query - mode / submode / limit
 * @param request - 请求函数
 * @returns FM 曲目，通常 3 首
 */
const personalFm: NeteaseModule = (query, request) => {
  const data: Record<string, unknown> = {};
  if (query.mode) {
    data.mode = query.mode;
  }
  if (query.submode || query.subMode) {
    data.subMode = query.submode || query.subMode;
  }
  if (query.limit) {
    data.limit = query.limit;
  }
  return request("/api/v1/radio/get", data, { crypto: "weapi" });
};

/**
 * 私人 FM 垃圾桶（不再推荐该曲目）
 * @param query - id / alg / time
 * @param request - 请求函数
 * @returns 操作结果
 */
const fmTrash: NeteaseModule = (query, request) =>
  request(
    "/api/radio/trash/add",
    {
      songId: query.id,
      alg: stringParam(query.alg, "RT"),
      time: numberParam(query.time, 25),
    },
    { crypto: "weapi", retry: false },
  );

/** 推荐相关接口表 */
export const recommendModules: Record<string, NeteaseModule> = {
  recommend_songs: recommendSongs,
  recommend_resource: recommendResource,
  personalized,
  personal_fm: personalFm,
  personal_fm_mode: personalFm,
  fm_trash: fmTrash,
};
