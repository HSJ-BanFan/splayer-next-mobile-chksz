/** 网易云资源评论与楼中楼端点 */
import type { NeteaseModule, Query } from "../types";
import { numberParam, stringParam } from "../types";

const SONG_RESOURCE_TYPE = "R_SO_4_";

/**
 * 拉取资源评论，推荐排序直接使用 99
 * @param query - 资源 ID、排序、页码、条数与服务端游标
 * @param request - 网易云请求函数
 * @returns 评论响应
 */
const commentMusic: NeteaseModule = (query, request) => {
  const sortType = numberParam(query.sortType, 99);
  return request(
    "/api/v2/resource/comments",
    {
      threadId: stringParam(query.type, SONG_RESOURCE_TYPE) + stringParam(query.id),
      pageNo: Math.max(1, numberParam(query.pageNo ?? query.page, 1)),
      pageSize: Math.max(1, numberParam(query.pageSize ?? query.limit, 20)),
      sortType: sortType === 1 ? 99 : sortType,
      cursor: stringParam(query.cursor, "-1"),
      showInner: true,
    },
    { crypto: "eapi", cookie: { os: "android" } },
  );
};

/**
 * 拉取父评论的楼中楼，使用实际线程与服务端时间游标
 * @param query - 父评论 ID、线程、时间游标与条数
 * @param request - 网易云请求函数
 * @returns 楼中楼响应
 */
const commentFloor: NeteaseModule = (query, request) =>
  request(
    "/api/resource/comment/floor/get",
    {
      parentCommentId: stringParam(query.parentCommentId),
      threadId:
        stringParam(query.threadId) ||
        stringParam(query.type, SONG_RESOURCE_TYPE) + stringParam(query.id),
      time: numberParam(query.time, -1),
      limit: Math.max(1, numberParam(query.limit, 20)),
    },
    { crypto: "eapi", cookie: { os: "android" } },
  );

/**
 * 保留历史热门端点，旧 API 名仍可执行
 * @param query - 资源 ID、分页参数
 * @param request - 网易云请求函数
 * @returns 历史热门响应
 */
const commentHot: NeteaseModule = (query: Query, request) =>
  request(
    "/api/v1/resource/hotcomments/" +
      stringParam(query.type, SONG_RESOURCE_TYPE) +
      stringParam(query.id),
    {
      rid: stringParam(query.id),
      limit: numberParam(query.limit, 20),
      offset: numberParam(query.offset, 0),
      beforeTime: numberParam(query.before, 0),
    },
    { crypto: "weapi" },
  );

export const commentModules: Record<string, NeteaseModule> = {
  comment_music: commentMusic,
  comment_new: commentMusic,
  comment_floor: commentFloor,
  comment_hot: commentHot,
};
