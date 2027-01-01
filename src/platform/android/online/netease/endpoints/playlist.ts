/**
 * 歌单相关接口
 *
 * 收藏、增删曲目在桌面端走网页 SDK，Android 退化为普通 weapi 请求
 */

import type { NeteaseModule } from "../types";
import { numberParam, stringParam } from "../types";

/**
 * 歌单详情
 * @param query - id / s（曲目截断数量）
 * @param request - 请求函数
 * @returns 歌单详情
 */
const playlistDetail: NeteaseModule = (query, request) =>
  request(
    "/api/v6/playlist/detail",
    { id: query.id, n: 100000, s: numberParam(query.s, 8) },
    { crypto: "eapi" },
  );

/**
 * 创建歌单
 * @param query - name / privacy / type
 * @param request - 请求函数
 * @returns 新建的歌单信息
 */
const playlistCreate: NeteaseModule = (query, request) =>
  request(
    "/api/playlist/create",
    {
      name: query.name,
      privacy: numberParam(query.privacy, 0),
      type: stringParam(query.type, "NORMAL"),
    },
    { crypto: "weapi", retry: false },
  );

/**
 * 删除歌单
 * @param query - id
 * @param request - 请求函数
 * @returns 删除结果
 */
const playlistDelete: NeteaseModule = (query, request) =>
  request(
    "/api/playlist/remove",
    { ids: `[${stringParam(query.id)}]` },
    { crypto: "weapi", retry: false },
  );

/**
 * 歌单增删曲目
 * @param query - pid / op(del|add) / tracks（逗号分隔）
 * @param request - 请求函数
 * @returns 变更结果
 */
const playlistTracks: NeteaseModule = (query, request) =>
  request(
    "/api/playlist/manipulate/tracks",
    {
      op: query.op,
      pid: query.pid,
      trackIds: JSON.stringify(stringParam(query.tracks).split(",")),
      imme: "true",
    },
    { crypto: "weapi", retry: false },
  );

/**
 * 收藏/取消收藏歌单
 * @param query - id / t（2 表示取消收藏）
 * @param request - 请求函数
 * @returns 收藏结果
 */
const playlistSubscribe: NeteaseModule = (query, request) => {
  const action = numberParam(query.t, 1) === 2 ? "unsubscribe" : "subscribe";
  return request(`/api/playlist/${action}`, { id: query.id }, { crypto: "weapi", retry: false });
};

/**
 * 修改歌单名
 * @param query - id / name
 * @param request - 请求函数
 * @returns 修改结果
 */
const playlistNameUpdate: NeteaseModule = (query, request) =>
  request(
    "/api/playlist/update/name",
    { id: query.id, name: query.name },
    { crypto: "eapi", retry: false },
  );

/**
 * 修改歌单描述
 * @param query - id / desc
 * @param request - 请求函数
 * @returns 修改结果
 */
const playlistDescUpdate: NeteaseModule = (query, request) =>
  request(
    "/api/playlist/desc/update",
    { id: query.id, desc: stringParam(query.desc) },
    { crypto: "weapi", retry: false },
  );

/**
 * 调整我创建歌单的显示顺序
 * @param query - ids，期望顺序的 JSON 数组字符串
 * @param request - 请求函数
 * @returns 修改结果
 */
const playlistOrderUpdate: NeteaseModule = (query, request) =>
  request("/api/playlist/order/update", { ids: query.ids }, { crypto: "weapi", retry: false });

/** 歌单相关接口表 */
export const playlistModules: Record<string, NeteaseModule> = {
  playlist_detail: playlistDetail,
  playlist_create: playlistCreate,
  playlist_delete: playlistDelete,
  playlist_tracks: playlistTracks,
  playlist_subscribe: playlistSubscribe,
  playlist_name_update: playlistNameUpdate,
  playlist_desc_update: playlistDescUpdate,
  playlist_order_update: playlistOrderUpdate,
};
