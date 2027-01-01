/**
 * 歌手相关接口
 */

import type { NeteaseModule } from "../types";
import { numberParam, stringParam } from "../types";

/**
 * 歌手详情
 * @param query - id
 * @param request - 请求函数
 * @returns 歌手信息
 */
const artists: NeteaseModule = (query, request) =>
  request(`/api/v1/artist/${query.id}`, {}, { crypto: "weapi" });

/**
 * 收藏/取消收藏歌手
 * @param query - id / t（2 表示取消收藏）
 * @param request - 请求函数
 * @returns 收藏结果
 */
const artistSub: NeteaseModule = (query, request) => {
  const action = numberParam(query.t, 1) === 2 ? "unsub" : "sub";
  const id = stringParam(query.id);
  return request(
    `/api/artist/${action}`,
    { artistId: id, artistIds: `[${id}]` },
    { crypto: "weapi", retry: false },
  );
};

/**
 * 歌手专辑
 * @param query - id / limit / offset
 * @param request - 请求函数
 * @returns 专辑列表
 */
const artistAlbum: NeteaseModule = (query, request) =>
  request(
    `/api/artist/albums/${query.id}`,
    { limit: numberParam(query.limit, 30), offset: numberParam(query.offset, 0), total: true },
    { crypto: "weapi" },
  );

/**
 * 歌手歌曲
 * @param query - id / order / limit / offset
 * @param request - 请求函数
 * @returns 歌曲列表
 */
const artistSongs: NeteaseModule = (query, request) =>
  request(
    "/api/v1/artist/songs",
    {
      id: query.id,
      private_cloud: "true",
      work_type: 1,
      order: stringParam(query.order, "hot"),
      offset: numberParam(query.offset, 0),
      limit: numberParam(query.limit, 50),
    },
    { crypto: "eapi" },
  );

/**
 * 收藏的歌手列表
 * @param query - limit / offset
 * @param request - 请求函数
 * @returns 歌手列表
 */
const artistSublist: NeteaseModule = (query, request) =>
  request(
    "/api/artist/sublist",
    { limit: numberParam(query.limit, 50), offset: numberParam(query.offset, 0), total: true },
    { crypto: "weapi" },
  );

/**
 * 热门歌手
 * @param query - limit
 * @param request - 请求函数
 * @returns 歌手列表
 */
const topArtists: NeteaseModule = (query, request) =>
  request(
    "/api/artist/top",
    { offset: 0, total: true, limit: numberParam(query.limit, 50) },
    { crypto: "weapi" },
  );

/** 歌手相关接口表 */
export const artistModules: Record<string, NeteaseModule> = {
  artists,
  artist_sub: artistSub,
  artist_album: artistAlbum,
  artist_songs: artistSongs,
  artist_sublist: artistSublist,
  top_artists: topArtists,
};
