/**
 * 评论查询参数归一化
 *
 * 渲染层传进来的分页参数不可全信（负页码、超大 limit 都见过），统一夹到接口可接受的范围，
 * 取值规则与主进程评论服务保持一致
 */

import type { CommentSort, MusicCommentQuery } from "@shared/types/comment";

/** 网易云内置评论源标识 */
export const NETEASE_COMMENT_SOURCE_ID = "builtin:netease";

/** 缺省分页条数 */
const DEFAULT_LIMIT = 20;

/** 分页条数上限 */
const MAX_LIMIT = 50;

/** 归一化后的查询计划 */
export interface CommentQueryPlan {
  /** 评论分类 */
  sort: CommentSort;
  /** 页码，从 1 开始 */
  page: number;
  /** 每页条数 */
  limit: number;
  /** 服务端提供的下一页游标 */
  cursor?: string;
}

/**
 * 把分页参数夹到接口可接受的范围内
 * @param query - 渲染层传来的查询参数
 * @returns 查询计划
 */
export const planCommentQuery = (query: MusicCommentQuery): CommentQueryPlan => {
  const page = Number.isFinite(query.page) ? Math.max(1, Math.trunc(query.page)) : 1;
  const rawLimit = Number.isFinite(query.limit) ? Math.trunc(query.limit) : DEFAULT_LIMIT;
  const limit = Math.min(MAX_LIMIT, Math.max(1, rawLimit));
  return { sort: query.sort, page, limit, ...(query.cursor ? { cursor: query.cursor } : {}) };
};
