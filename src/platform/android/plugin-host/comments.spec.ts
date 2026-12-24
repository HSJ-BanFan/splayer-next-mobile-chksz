import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentSource, MusicCommentQuery } from "@shared/types/comment";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  listPlugins: vi.fn(),
  getPluginRuntime: vi.fn(),
  callOn: vi.fn(),
  searchPluginSource: vi.fn(),
}));

vi.mock("./registry", () => ({
  listPlugins: mocks.listPlugins,
  getPluginRuntime: mocks.getPluginRuntime,
}));
vi.mock("./runtime", () => ({
  callOn: mocks.callOn,
}));
vi.mock("./search", () => ({
  searchPluginSource: mocks.searchPluginSource,
}));

import {
  fetchPluginComments,
  getPluginCommentSources,
  normalizePluginCommentPage,
} from "./comments";

const readyRuntime = (
  id: string,
  sources: Record<string, { name: string; actions: string[] }>,
) => ({
  manifest: { id, name: id, version: "1.0.0" },
  enabled: true,
  status: { state: "ready" as const, sources },
});

const qqTrack: Track = {
  id: "qq-mid-1",
  source: "qqmusic",
  title: "晴天",
  artists: [{ name: "周杰伦" }],
  album: { name: "叶惠美" },
  duration: 269000,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("plugin-host/comments", () => {
  it("只汇总已启用且声明 musicComment 动作的插件音源", () => {
    const rt = readyRuntime("demo.comments", {
      tx: { name: "QQ 评论", actions: ["musicUrl", "musicComment"] },
      kg: { name: "酷狗音源", actions: ["musicUrl"] },
    });
    mocks.listPlugins.mockReturnValue([rt]);
    mocks.getPluginRuntime.mockReturnValue(rt);

    expect(getPluginCommentSources()).toEqual([
      {
        id: "plugin:demo.comments:tx",
        name: "QQ 评论",
        kind: "plugin",
        platform: "qqmusic",
        pluginId: "demo.comments",
        pluginSource: "tx",
      },
    ]);
  });

  it("规整评论分页时截断超量条目、回复与超长正文并限制嵌套深度", () => {
    const rawList = Array.from({ length: 65 }, (_, index) => ({
      id: `c-${index}`,
      userName: "用户",
      text: "a".repeat(5000),
      replies: Array.from({ length: 25 }, (_, replyIndex) => ({
        id: `r-${index}-${replyIndex}`,
        text: "二级回复",
        replies: [
          {
            id: `deep-${index}-${replyIndex}`,
            text: "三级回复",
            replies: [{ id: "too-deep", text: "四级回复应被裁掉" }],
          },
        ],
      })),
    }));

    const page = normalizePluginCommentPage({ list: rawList, total: 10 }, 1, 20);
    expect(page.list).toHaveLength(50);
    expect(page.list[0].text.length).toBe(4000);
    expect(page.list[0].reply).toHaveLength(20);
    expect(page.list[0].hasMoreReply).toBe(true);
    expect(page.list[0].reply?.[0].reply?.[0].reply).toBeUndefined();
    expect(page.total).toBe(50);
  });

  it("执行插件评论查询时校验平台一致性并透传规整后的分页", async () => {
    const rt = readyRuntime("demo.comments", {
      tx: { name: "QQ 评论", actions: ["musicComment"] },
    });
    mocks.getPluginRuntime.mockReturnValue(rt);
    mocks.callOn.mockResolvedValue({
      list: [{ id: "1", userName: "听众", content: "好听", likedCount: 42 }],
      total: 1,
    });

    const source: CommentSource = {
      id: "plugin:demo.comments:tx",
      name: "QQ 评论",
      kind: "plugin",
      platform: "qqmusic",
      pluginId: "demo.comments",
      pluginSource: "tx",
    };
    const query: MusicCommentQuery = {
      sourceId: source.id,
      track: qqTrack,
      type: "hot",
      page: 1,
      limit: 20,
    };

    const result = await fetchPluginComments(query, source);
    expect(result.list).toEqual([{ id: "1", userName: "听众", text: "好听", likedCount: 42 }]);
    expect(mocks.callOn).toHaveBeenCalledWith(
      rt,
      "musicComment",
      expect.objectContaining({ source: "tx", type: "hot", page: 1, limit: 20 }),
    );
  });
});
