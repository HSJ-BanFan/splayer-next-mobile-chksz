import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../online/netease/api", () => ({ callNetease: mocks.call }));
vi.mock("@/i18n", () => ({ default: { global: { t: (key: string) => key } } }));
import { fetchNeteaseComments, fetchNeteaseCommentReplies } from "./netease";
import { commentModules } from "../online/netease/endpoints/comment";
import type { NeteaseModule } from "../online/netease/types";

const track: Track = { id: "1", source: "netease", title: "歌曲", artists: [], duration: 1000 };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.call.mockResolvedValue({
    status: 200,
    body: { code: 200, data: { comments: [], totalCount: 0, hasMore: false } },
  });
});

describe("Android 富评论实际请求", () => {
  it.each([
    ["recommended", 99],
    ["hot", 2],
    ["new", 3],
  ] as const)("%s 使用正确排序及 v2 分页", async (sort, sortType) => {
    await fetchNeteaseComments(track, { sort, page: 2, limit: 20, cursor: "time-next" });
    expect(mocks.call).toHaveBeenCalledExactlyOnceWith("comment_music", {
      id: "1",
      type: "R_SO_4_",
      sortType,
      pageNo: 2,
      pageSize: 20,
      cursor: "time-next",
    });
    const request = vi
      .fn<Parameters<NeteaseModule>[1]>()
      .mockResolvedValue({ status: 200, body: {}, setCookie: [] });
    await commentModules.comment_music(
      mocks.call.mock.lastCall![1],
      request as Parameters<NeteaseModule>[1],
    );
    expect(request).toHaveBeenCalledWith(
      "/api/v2/resource/comments",
      {
        threadId: "R_SO_4_1",
        sortType,
        pageNo: 2,
        pageSize: 20,
        cursor: "time-next",
        showInner: true,
      },
      expect.objectContaining({ crypto: "eapi" }),
    );
  });

  it("楼层优先所属线程、父评论和服务端时间游标", async () => {
    mocks.call.mockResolvedValue({
      body: {
        code: 200,
        data: {
          comments: [{ commentId: 3, content: "回复" }],
          totalCount: 8,
          hasMore: true,
          time: 12345,
        },
      },
    });
    const result = await fetchNeteaseCommentReplies({
      sourceId: "builtin:netease",
      track,
      threadId: "R_SO_4_9",
      commentId: "parent",
      limit: 5,
      cursor: "10000",
    });
    expect(mocks.call).toHaveBeenCalledExactlyOnceWith("comment_floor", {
      threadId: "R_SO_4_9",
      parentCommentId: "parent",
      time: 10000,
      limit: 5,
    });
    expect(result).toMatchObject({
      hasMore: true,
      nextCursor: "12345",
      list: [{ id: "3", threadId: "R_SO_4_9" }],
    });
    const request = vi
      .fn<Parameters<NeteaseModule>[1]>()
      .mockResolvedValue({ status: 200, body: {}, setCookie: [] });
    await commentModules.comment_floor(
      mocks.call.mock.lastCall![1],
      request as Parameters<NeteaseModule>[1],
    );
    expect(request).toHaveBeenCalledWith(
      "/api/resource/comment/floor/get",
      { threadId: "R_SO_4_9", parentCommentId: "parent", time: 10000, limit: 5 },
      expect.objectContaining({ crypto: "eapi" }),
    );
  });

  it.each([403, 405, 500])("业务错误 %i 不伪装为空评论", async (code) => {
    mocks.call.mockResolvedValue({ body: { code, msg: "拒绝" } });
    await expect(
      fetchNeteaseComments(track, { sort: "recommended", page: 1, limit: 20 }),
    ).rejects.toThrow("拒绝");
    await expect(
      fetchNeteaseCommentReplies({ sourceId: "builtin:netease", track, commentId: "parent" }),
    ).rejects.toThrow("拒绝");
  });

  it.each(["qqmusic", "kugou", "kuwo", "migu"] as const)(
    "%s 不进行跨平台网易云匹配",
    async (source) => {
      await expect(
        fetchNeteaseComments({ ...track, source }, { sort: "hot", page: 1, limit: 20 }),
      ).rejects.toThrow("comments.unsupported");
      expect(mocks.call).not.toHaveBeenCalled();
    },
  );

  it("首页游标为 -1，结束楼层不保留无效游标", async () => {
    const request = vi
      .fn<Parameters<NeteaseModule>[1]>()
      .mockResolvedValue({ status: 200, body: {}, setCookie: [] });
    await commentModules.comment_music(
      { id: "1", sortType: 1 },
      request as Parameters<NeteaseModule>[1],
    );
    expect(request.mock.lastCall![1]).toMatchObject({ sortType: 99, cursor: "-1" });
    const page = await fetchNeteaseCommentReplies({
      sourceId: "builtin:netease",
      track,
      commentId: "parent",
    });
    expect(page).toEqual({ list: [], total: 0, hasMore: false });
    expect(mocks.call.mock.lastCall![1].time).toBe(-1);
  });
});
