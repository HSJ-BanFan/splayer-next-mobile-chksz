/**
 * 用户相关接口（歌单、收藏、播放记录）
 *
 * 桌面端其中几个接口依赖 Electron 里打开的网页 SDK（webClient）才能拿到，
 * Android 没有可用的网页登录态，这些接口退化成普通 weapi 请求
 */

import type { NeteaseModule } from "../types";
import { booleanParam, numberParam, stringParam } from "../types";

/**
 * 用户歌单
 * @param query - uid / limit / offset
 * @param request - 请求函数
 * @returns 歌单列表
 */
const userPlaylist: NeteaseModule = (query, request) =>
  request(
    "/api/user/playlist",
    {
      uid: query.uid,
      limit: numberParam(query.limit, 30),
      offset: numberParam(query.offset, 0),
      includeVideo: true,
    },
    { crypto: "weapi" },
  );

/**
 * 收藏计数
 * @param _query - 无额外参数
 * @param request - 请求函数
 * @returns 计数信息
 */
const userSubcount: NeteaseModule = (_query, request) =>
  request("/api/subcount", {}, { crypto: "weapi" });

/**
 * 用户等级
 * @param _query - 无额外参数
 * @param request - 请求函数
 * @returns 等级信息
 */
const userLevel: NeteaseModule = (_query, request) =>
  request("/api/user/level", {}, { crypto: "weapi" });

/**
 * 听歌记录（周/全部）
 * @param query - uid / type / limit / offset
 * @param request - 请求函数
 * @returns 播放排行
 */
const userRecord: NeteaseModule = (query, request) =>
  request(
    "/api/v1/play/record",
    {
      uid: query.uid,
      type: numberParam(query.type, 0),
      offset: numberParam(query.offset, 0),
      total: true,
      limit: numberParam(query.limit, 120),
    },
    { crypto: "weapi" },
  );

/**
 * 最近播放歌曲
 * @param query - limit
 * @param request - 请求函数
 * @returns 最近播放记录
 */
const recordRecentSong: NeteaseModule = (query, request) =>
  request("/api/play-record/song/list", { limit: numberParam(query.limit, 100) });

/**
 * 已收藏歌曲 id 列表
 * @param query - uid
 * @param request - 请求函数
 * @returns 歌曲 id 列表
 */
const likelist: NeteaseModule = (query, request) =>
  request("/api/song/like/get", { uid: query.uid });

/**
 * 喜欢/取消喜欢歌曲
 * @param query - id / uid / like / alg
 * @param request - 请求函数
 * @returns 收藏结果
 */
const songLike: NeteaseModule = (query, request) =>
  request(
    "/api/song/like",
    {
      trackId: stringParam(query.id),
      userid: stringParam(query.uid),
      like: String(booleanParam(query.like, true)),
      ...(query.alg ? { alg: query.alg } : {}),
    },
    { crypto: "weapi", retry: false },
  );

/**
 * 私人 FM 的喜欢/不喜欢（radio 频道的 like 接口）
 * @param query - id / like
 * @param request - 请求函数
 * @returns 操作结果
 */
const like: NeteaseModule = (query, request) =>
  request(
    "/api/radio/like",
    {
      alg: "itembased",
      trackId: stringParam(query.id),
      like: booleanParam(query.like, true),
      time: "3",
    },
    { crypto: "weapi", retry: false },
  );

/** 用户相关接口表 */
export const userModules: Record<string, NeteaseModule> = {
  user_playlist: userPlaylist,
  user_subcount: userSubcount,
  user_level: userLevel,
  user_record: userRecord,
  record_recent_song: recordRecentSong,
  likelist,
  song_like: songLike,
  like,
};
