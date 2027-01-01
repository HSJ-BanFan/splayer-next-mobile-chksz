/**
 * 云盘相关接口
 */

import type { NeteaseModule } from "../types";
import { numberParam } from "../types";

/**
 * 云盘歌曲列表
 * @param query - limit / offset
 * @param request - 请求函数
 * @returns 云盘歌曲
 */
const userCloud: NeteaseModule = (query, request) =>
  request(
    "/api/v1/cloud/get",
    { limit: numberParam(query.limit, 30), offset: numberParam(query.offset, 0) },
    { crypto: "weapi" },
  );

/**
 * 删除云盘歌曲
 * @param query - id，单个 id 或 id 数组
 * @param request - 请求函数
 * @returns 删除结果
 */
const userCloudDel: NeteaseModule = (query, request) => {
  const raw = query.id;
  const ids = Array.isArray(raw) ? raw : [raw];
  return request(
    "/api/cloud/del",
    { songIds: JSON.stringify(ids) },
    { crypto: "weapi", retry: false },
  );
};

/**
 * 云盘歌曲匹配
 * @param query - uid / sid / asid
 * @param request - 请求函数
 * @returns 匹配结果
 */
const cloudMatch: NeteaseModule = (query, request) =>
  request(
    "/api/cloud/user/song/match",
    { uid: query.uid, sid: query.sid, asid: query.asid },
    { crypto: "weapi" },
  );

/** 云盘相关接口表 */
export const cloudModules: Record<string, NeteaseModule> = {
  user_cloud: userCloud,
  user_cloud_del: userCloudDel,
  cloud_match: cloudMatch,
};
