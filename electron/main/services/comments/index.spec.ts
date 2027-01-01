import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  netease: vi.fn(),
  qq: vi.fn(),
  kugou: vi.fn(),
  list: vi.fn(),
  runtime: vi.fn(),
  comments: vi.fn(),
  search: vi.fn(),
}));
vi.mock("@main/apis/netease", () => ({ callNetease: mocks.netease }));
vi.mock("@main/apis/qqmusic", () => ({ callQQMusic: mocks.qq }));
vi.mock("@main/apis/kugou", () => ({ callKugou: mocks.kugou }));
vi.mock("@main/plugins/registry", () => ({
  pluginRegistry: { listInfo: mocks.list, getRuntime: mocks.runtime },
}));
vi.mock("@main/plugins/router", () => ({
  callMusicComment: mocks.comments,
  callMusicSearch: mocks.search,
}));
vi.mock("@main/utils/logger", () => ({ pluginLog: { warn: vi.fn() } }));
import { getMusicComments, getMusicCommentReplies, getCommentSources } from "./index";

const track: Track = { id: "1", source: "netease", title: "歌曲", artists: [], duration: 1000 };
const plugin = {
  enabled: true,
  manifest: { id: "demo", name: "Demo" },
  status: {
    state: "ready",
    sources: { wy: { name: "插件", actions: ["musicSearch", "musicComment"] } },
  },
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.list.mockReturnValue([]);
  mocks.netease.mockResolvedValue({
    status: 200,
    body: { code: 200, data: { comments: [], totalCount: 0, hasMore: false } },
  });
});

describe("Electron 富评论契约", () => {
  it.each([
    ["recommended", 99],
    ["hot", 2],
    ["new", 3],
  ] as const)("%s 正确传入 v2 排序与游标", async (sort, sortType) => {
    await getMusicComments({
      sourceId: "builtin:netease",
      track,
      sort,
      page: 2,
      limit: 5,
      cursor: "next",
    });
    expect(mocks.netease).toHaveBeenCalledExactlyOnceWith("comment_music", {
      id: "1",
      type: "R_SO_4_",
      sortType,
      pageNo: 2,
      pageSize: 5,
      cursor: "next",
    });
  });

  it("楼层实际线程优先，业务错误交给调用方", async () => {
    await getMusicCommentReplies({
      sourceId: "builtin:netease",
      track,
      threadId: "R_SO_4_9",
      commentId: "parent",
      cursor: "123",
      limit: 5,
    });
    expect(mocks.netease).toHaveBeenCalledWith(
      "comment_floor",
      expect.objectContaining({ id: "9", parentCommentId: "parent", time: 123 }),
    );
    mocks.netease.mockResolvedValue({ body: { code: 405, msg: "拒绝" } });
    await expect(
      getMusicComments({
        sourceId: "builtin:netease",
        track,
        sort: "recommended",
        page: 1,
        limit: 20,
      }),
    ).rejects.toThrow("拒绝");
  });

  it.each(["qqmusic", "kugou", "kuwo", "migu"] as const)("%s 不误用网易云来源", async (source) => {
    await expect(
      getMusicComments({
        sourceId: "builtin:netease",
        track: { ...track, source },
        sort: "hot",
        page: 1,
        limit: 20,
      }),
    ).rejects.toThrow();
    expect(mocks.netease).not.toHaveBeenCalled();
  });

  it("插件只声明热门/最新，并映射旧 type，拒绝推荐与楼中楼", async () => {
    mocks.list.mockReturnValue([plugin]);
    mocks.runtime.mockReturnValue(plugin);
    mocks.comments.mockResolvedValue({ list: [], total: 0, page: 1, limit: 20 });
    expect(getCommentSources().find((source) => source.kind === "plugin")).toMatchObject({
      sorts: ["hot", "new"],
      platform: "netease",
    });
    await getMusicComments({ sourceId: "plugin:demo:wy", track, sort: "new", page: 1, limit: 20 });
    expect(mocks.comments).toHaveBeenCalledWith(plugin, expect.objectContaining({ type: "new" }));
    await expect(
      getMusicComments({
        sourceId: "plugin:demo:wy",
        track,
        sort: "recommended",
        page: 1,
        limit: 20,
      }),
    ).rejects.toThrow();
    await expect(
      getMusicCommentReplies({ sourceId: "plugin:demo:wy", track, commentId: "1" }),
    ).rejects.toThrow();
  });

  it("插件停用后的迟到结果不得成功写回", async () => {
    const active = { ...plugin, enabled: true };
    mocks.list.mockReturnValue([active]);
    mocks.runtime.mockReturnValue(active);
    let resolve!: (value: unknown) => void;
    mocks.comments.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const pending = getMusicComments({
      sourceId: "plugin:demo:wy",
      track,
      sort: "hot",
      page: 1,
      limit: 20,
    });
    await vi.waitFor(() => expect(mocks.comments).toHaveBeenCalled());
    active.enabled = false;
    resolve({ list: [{ id: "late", text: "迟到", userName: "用户" }], total: 1 });
    await expect(pending).rejects.toThrow("评论插件源已停用或更换");
  });
});
