/**
 * QQ 音乐歌曲评论
 */

import type { PlatformModule } from "../../http";
import { qmRequest } from "../request";
import { asNumber, asRecord, asText, positiveInt, qmFail, qmOk } from "../response";

/**
 * 查询热门或最新评论
 * @param params - `id` 为歌曲 ID，`type` 可选 hot/new，`page`、`limit`、`cursor` 控制分页
 * @returns 评论、总数及下一页游标
 */
export const qqComment: PlatformModule = async (params) => {
  const id = asText(params.id).trim();
  if (!id) return qmFail(400, "id required");
  const hot = params.type !== "new";
  const cursor = asText(params.cursor);
  const param = {
    BizType: 1,
    BizId: id,
    LastCommentSeqNo: cursor,
    PageSize: positiveInt(params.limit, 20),
    PageNum: positiveInt(params.page, 1) - 1,
    PicEnable: 1,
    ...(hot
      ? { HotType: 1, WithAirborne: 0 }
      : { HashTagID: "", SelfSeeEnable: 1, AudioEnable: 1 }),
  };
  const data = asRecord(
    await qmRequest<unknown>(
      "music.globalComment.CommentRead",
      hot ? "GetHotCommentList" : "GetNewCommentList",
      param,
      { auth: true },
    ),
  );
  const list = asRecord(data.CommentList);
  if (!Array.isArray(list.Comments)) {
    return qmFail(404, "评论列表不存在");
  }
  const comments = list.Comments as Record<string, unknown>[];
  const hasMore = asNumber(list.HasMore) === 1;
  const nextCursor = hasMore
    ? asText(comments[comments.length - 1]?.SeqNo ?? list.LastCommentSeqNo)
    : undefined;
  return qmOk({
    comments,
    total: asNumber(list.Total, comments.length),
    hasMore,
    nextCursor,
  });
};
