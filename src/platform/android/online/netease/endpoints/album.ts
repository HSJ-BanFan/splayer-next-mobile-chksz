/**
 * 专辑相关接口
 */

import type { NeteaseModule } from "../types";
import { numberParam } from "../types";

/**
 * 专辑详情
 * @param query - id
 * @param request - 请求函数
 * @returns 专辑信息
 */
const album: NeteaseModule = (query, request) =>
  request(`/api/v1/album/${query.id}`, {}, { crypto: "weapi" });

/**
 * 收藏/取消收藏专辑
 * @param query - id / t（2 表示取消收藏）
 * @param request - 请求函数
 * @returns 收藏结果
 */
const albumSub: NeteaseModule = (query, request) => {
  const action = numberParam(query.t, 1) === 2 ? "unsub" : "sub";
  return request(`/api/album/${action}`, { id: query.id }, { crypto: "weapi", retry: false });
};

/**
 * 收藏的专辑列表
 * @param query - limit / offset
 * @param request - 请求函数
 * @returns 专辑列表
 */
const albumSublist: NeteaseModule = (query, request) =>
  request(
    "/api/album/sublist",
    { limit: numberParam(query.limit, 50), offset: numberParam(query.offset, 0), total: true },
    { crypto: "weapi" },
  );

/**
 * 新碟上架
 * @param query - limit
 * @param request - 请求函数
 * @returns 专辑列表
 */
const albumNew: NeteaseModule = (query, request) =>
  request(
    "/api/album/new",
    { area: "ALL", offset: 0, total: true, limit: numberParam(query.limit, 30) },
    { crypto: "weapi" },
  );

/** 专辑相关接口表 */
export const albumModules: Record<string, NeteaseModule> = {
  album,
  album_sub: albumSub,
  album_sublist: albumSublist,
  album_new: albumNew,
};
