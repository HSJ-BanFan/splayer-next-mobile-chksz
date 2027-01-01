import { describe, expect, it } from "vitest";
import {
  normalizeNeteaseComment,
  normalizeNeteaseCommentPage,
  normalizeNeteaseCommentReplies,
} from "./normalize";

describe("网易云评论归一化", () => {
  it("秒时长转毫秒，未完成转写不暴露文本，只有图片的评论仍保留", () => {
    const voice = normalizeNeteaseComment({
      commentId: 1,
      contentResource: { resourceType: 1014, url: "https://voice", duration: 2.5 },
      voiceExt: { asrText: "未完成", asrFinished: false },
    });
    expect(voice?.voice).toEqual({ url: "https://voice", duration: 2500 });
    expect(normalizeNeteaseComment({ commentId: 2, contentPicUrl: "https://image" })).toMatchObject(
      { text: "", images: ["https://image"] },
    );
  });

  it("hasMore=false 与空页结束，楼层缺少时间游标时不继续翻页", () => {
    expect(
      normalizeNeteaseCommentPage(
        {
          data: { hasMore: false, cursor: "stale", comments: [{ commentId: 1, content: "末页" }] },
        },
        "R_SO_4_1",
        2,
        20,
      ),
    ).not.toHaveProperty("nextCursor");
    expect(
      normalizeNeteaseCommentPage(
        { data: { hasMore: true, cursor: "stale", comments: [] } },
        "R_SO_4_1",
        2,
        20,
      ).hasMore,
    ).toBe(false);
    expect(
      normalizeNeteaseCommentReplies({ data: { hasMore: true, time: 0, comments: [] } }),
    ).toEqual({ list: [], total: 0, hasMore: false });
  });
  it("保留没有正文的语音、毫秒时长、完成转写与主创标签", () => {
    const item = normalizeNeteaseComment({
      commentId: 99,
      content: "",
      threadId: "R_SO_4_1",
      contentResource: { resourceType: 1014, url: "http://voice/a.mp3", duration: 3 },
      voiceDurationMillSecond: 2500,
      voiceExt: { asrText: "转写", asrFinished: true, tagDisplayText: "🎧 12人听过" },
      tag: { extDatas: [{ type: 4, text: "主创说" }] },
    } as Parameters<typeof normalizeNeteaseComment>[0]);
    expect(item).toMatchObject({
      id: "99",
      text: "",
      threadId: "R_SO_4_1",
      isCreator: true,
      badges: ["主创说"],
      voice: { url: "https://voice/a.mp3", duration: 2500, transcript: "转写" },
    });
  });

  it("推荐排除其他歌曲活动线程并保留服务端游标与分页状态", () => {
    const page = normalizeNeteaseCommentPage(
      {
        data: {
          totalCount: 88,
          hasMore: true,
          cursor: "next",
          comments: [
            { commentId: 1, content: "当前曲目", threadId: "R_SO_4_1" },
            { commentId: 2, content: "别首曲目", threadId: "R_SO_4_2" },
          ],
        },
      } as Parameters<typeof normalizeNeteaseCommentPage>[0],
      "R_SO_4_1" as Parameters<typeof normalizeNeteaseCommentPage>[1],
      1,
      20,
    );
    expect(page.list.map((item) => item.id)).toEqual(["1"]);
    expect(page).toMatchObject({ total: 88, hasMore: true, nextCursor: "next" });
  });

  it("内嵌楼层保留主创、图片与更多回复提示", () => {
    const item = normalizeNeteaseComment({
      commentId: 1,
      content: "父评论",
      contentPicUrl: "http://image/a.jpg",
      showFloorComment: {
        replyCount: 3,
        showReplyCount: true,
        comments: [{ commentId: 2, content: "楼层", owner: true }],
      },
    } as Parameters<typeof normalizeNeteaseComment>[0]);
    expect(item).toMatchObject({
      images: ["https://image/a.jpg"],
      replyTotal: 3,
      hasMoreReply: true,
      reply: [{ id: "2", isCreator: true }],
    });
  });
  it("映射用户、时间、位置与点赞数", () => {
    expect(
      normalizeNeteaseComment({
        commentId: 42,
        content: "  好听  ",
        time: 1700000000000,
        likedCount: 7,
        ipLocation: { location: "浙江" },
        user: { userId: 9, nickname: "听歌的人", avatarUrl: "https://a.png" },
      }),
    ).toEqual({
      id: "42",
      userId: "9",
      userName: "听歌的人",
      avatar: "https://a.png",
      text: "好听",
      time: 1700000000000,
      location: "浙江",
      likedCount: 7,
    });
  });

  it("缺 id 或正文的评论被丢弃", () => {
    expect(normalizeNeteaseComment({ content: "无 id" })).toBeNull();
    expect(normalizeNeteaseComment({ commentId: 1, content: "   " })).toBeNull();
  });

  it("被回复的评论递归进 reply", () => {
    const item = normalizeNeteaseComment({
      commentId: 1,
      content: "回复你",
      beReplied: [{ commentId: 2, content: "被回复", replyCount: 3 }],
    });
    expect(item?.reply).toHaveLength(1);
    expect(item?.reply?.[0]).toMatchObject({ id: "2", text: "被回复", replyTotal: 3 });
  });

  it("热门评论读 hotComments，总数取接口给出的 total", () => {
    const page = normalizeNeteaseCommentPage(
      { total: 88, hotComments: [{ commentId: 1, content: "热门" }] },
      "R_SO_4_1",
      1,
      20,
    );
    expect(page.list.map((item) => item.text)).toEqual(["热门"]);
    expect(page).toMatchObject({ total: 88, page: 1, limit: 20 });
  });

  it("最新评论读 comments，总数回落到列表长度", () => {
    const page = normalizeNeteaseCommentPage(
      { comments: [{ commentId: 1, content: "最新" }, { content: "缺 id" }] },
      "R_SO_4_1",
      2,
      20,
    );
    expect(page.list).toHaveLength(1);
    expect(page.total).toBe(1);
  });

  it("结果被 data 包裹时仍能取出列表与总数", () => {
    const page = normalizeNeteaseCommentPage(
      { data: { totalCount: 12, comments: [{ commentId: 3, content: "包裹" }] } },
      "R_SO_4_1",
      1,
      20,
    );
    expect(page.list).toHaveLength(1);
    expect(page.total).toBe(12);
  });

  it("空响应返回空列表而不是报错", () => {
    expect(normalizeNeteaseCommentPage({}, "R_SO_4_1", 1, 20)).toEqual({
      list: [],
      total: 0,
      page: 1,
      limit: 20,
      hasMore: false,
    });
  });
});
