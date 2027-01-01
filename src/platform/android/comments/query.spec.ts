import type { MusicCommentQuery } from "@shared/types/comment";
import type { Track } from "@shared/types/player";
import { describe, expect, it } from "vitest";
import { NETEASE_COMMENT_SOURCE_ID, planCommentQuery } from "./query";

/**
 * 构造测试曲目
 * @param overrides - 需要覆盖的曲目字段
 * @returns 曲目
 */
const makeTrack = (overrides: Partial<Track> = {}): Track => ({
  id: "1",
  source: "netease",
  title: "曲目",
  artists: [{ name: "歌手" }],
  duration: 180000,
  ...overrides,
});

/**
 * 构造查询参数
 * @param overrides - 需要覆盖的查询字段
 * @returns 查询参数
 */
const makeQuery = (overrides: Partial<MusicCommentQuery> = {}): MusicCommentQuery => ({
  sourceId: NETEASE_COMMENT_SOURCE_ID,
  track: makeTrack(),
  sort: "hot",
  page: 2,
  limit: 20,
  ...overrides,
});

describe("评论查询参数归一化", () => {
  it("按页码换算出接口需要的偏移量", () => {
    expect(planCommentQuery(makeQuery({ page: 3, limit: 20 }))).toEqual({
      sort: "hot",
      page: 3,
      limit: 20,
    });
  });

  it("小于 1 的页码夹到第一页", () => {
    expect(planCommentQuery(makeQuery({ page: 0, limit: 10 }))).toEqual({
      sort: "hot",
      page: 1,
      limit: 10,
    });
  });

  it("超过上限的条数夹到 50", () => {
    expect(planCommentQuery(makeQuery({ page: 1, limit: 200 })).limit).toBe(50);
  });

  it("非法条数回落默认的 20", () => {
    expect(planCommentQuery(makeQuery({ page: 1, limit: Number.NaN })).limit).toBe(20);
  });

  it("保留最新评论分类", () => {
    expect(planCommentQuery(makeQuery({ sort: "new" })).sort).toBe("new");
  });
});
