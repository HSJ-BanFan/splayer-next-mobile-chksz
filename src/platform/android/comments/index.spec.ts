import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentSource, MusicCommentQuery } from "@shared/types/comment";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  fetchNeteaseComments: vi.fn(),
  fetchNeteaseCommentReplies: vi.fn(),
}));

vi.mock("@/i18n", () => ({
  default: { global: { t: (key: string) => key } },
}));
vi.mock("./netease", () => ({
  fetchNeteaseComments: mocks.fetchNeteaseComments,
  fetchNeteaseCommentReplies: mocks.fetchNeteaseCommentReplies,
}));

import { createCommentsApi, listCommentSources } from "./index";

const track = (source: Track["source"], pluginSource?: string): Track => ({
  id: "song-1",
  source,
  title: "晴天",
  artists: [{ name: "周杰伦" }],
  album: { name: "叶惠美" },
  duration: 269000,
  ...(pluginSource
    ? {
        plugin: {
          pluginId: "comments-plugin",
          source: pluginSource,
          musicInfo: {} as NonNullable<Track["plugin"]>["musicInfo"],
        },
      }
    : {}),
});

const query = (sourceId: string, platformTrack: Track): MusicCommentQuery => ({
  sourceId,
  track: platformTrack,
  sort: "hot",
  page: 1,
  limit: 20,
});

const pluginSource = (platform: CommentSource["platform"]): CommentSource => ({
  id: `plugin:comments-plugin:${platform}`,
  name: "插件评论源",
  kind: "plugin",
  sorts: ["hot", "new"],
  platform,
  pluginId: "comments-plugin",
  pluginSource: String(platform),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetchNeteaseComments.mockResolvedValue({ list: [], total: 0, page: 1, limit: 20 });
});

describe("Android 评论来源路由", () => {
  it("来源准确声明排序，推荐不执行插件，楼层只执行内置网易云", async () => {
    const source = pluginSource("netease");
    const fetch = vi.fn();
    const api = createCommentsApi({
      getPluginCommentSources: () => [source],
      fetchPluginComments: fetch,
    });
    expect((await api.sources())[0].sorts).toEqual(["recommended", "hot", "new"]);
    await expect(
      api.get({ ...query(source.id, track("netease")), sort: "recommended" }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      api.replies({ sourceId: source.id, track: track("netease"), commentId: "parent" }),
    ).resolves.toMatchObject({ ok: false });
    mocks.fetchNeteaseCommentReplies.mockResolvedValue({ list: [], total: 0, hasMore: false });
    await expect(
      api.replies({ sourceId: "builtin:netease", track: track("netease"), commentId: "parent" }),
    ).resolves.toMatchObject({ ok: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("插件在请求中途被移除时结果不可作为成功返回", async () => {
    let available = [pluginSource("qqmusic")];
    let resolve!: (page: { list: never[]; total: number; page: number; limit: number }) => void;
    const api = createCommentsApi({
      getPluginCommentSources: () => available,
      fetchPluginComments: () =>
        new Promise((done) => {
          resolve = done;
        }),
    });
    const pending = api.get(query(available[0].id, track("qqmusic")));
    available = [];
    resolve({ list: [], total: 0, page: 1, limit: 20 });
    await expect(pending).resolves.toMatchObject({ ok: false });
  });
  it("未注入插件宿主时只列出网易云内置源", () => {
    expect(listCommentSources().map((source) => source.id)).toEqual(["builtin:netease"]);
  });

  it("实时合并网易云内置源和插件宿主声明的可执行来源", () => {
    const sources = listCommentSources({
      getPluginCommentSources: () => [pluginSource("qqmusic")],
    });
    expect(sources.map((source) => source.id)).toEqual([
      "builtin:netease",
      "plugin:comments-plugin:qqmusic",
    ]);
  });

  it("QQ 音乐、酷狗等非网易云平台没有对应插件时明确拒绝且不转搜网易云", async () => {
    const api = createCommentsApi();
    for (const platform of ["qqmusic", "kugou", "migu"] as const) {
      await expect(api.get(query("builtin:netease", track(platform)))).resolves.toEqual({
        ok: false,
        error: "comments.unsupported",
      });
    }
    expect(mocks.fetchNeteaseComments).not.toHaveBeenCalled();
  });

  it("网易云曲目只进入内置网易云通道", async () => {
    const pluginFetch = vi.fn();
    const api = createCommentsApi({
      getPluginCommentSources: () => [pluginSource("netease")],
      fetchPluginComments: pluginFetch,
    });
    await expect(api.get(query("builtin:netease", track("netease")))).resolves.toMatchObject({
      ok: true,
    });
    expect(mocks.fetchNeteaseComments).toHaveBeenCalledWith(
      expect.objectContaining({ source: "netease" }),
      expect.objectContaining({ page: 1 }),
    );
    expect(pluginFetch).not.toHaveBeenCalled();
  });

  it.each(["qqmusic", "kugou", "migu"] as const)(
    "%s 曲目选择其插件评论源时交给插件执行器",
    async (platform) => {
      const source = pluginSource(platform);
      const pluginFetch = vi.fn(async () => ({ list: [], total: 0, page: 1, limit: 20 }));
      const api = createCommentsApi({
        getPluginCommentSources: () => [source],
        fetchPluginComments: pluginFetch,
      });
      const request = query(source.id, track(platform));
      await expect(api.get(request)).resolves.toMatchObject({ ok: true });
      expect(pluginFetch).toHaveBeenCalledWith(request, source);
      expect(mocks.fetchNeteaseComments).not.toHaveBeenCalled();
    },
  );

  it("按插件源别名识别平台，未知插件源也可交给显式匹配的插件评论源", async () => {
    const source = pluginSource("qqmusic");
    const pluginFetch = vi.fn(async () => ({ list: [], total: 0, page: 1, limit: 20 }));
    const api = createCommentsApi({
      getPluginCommentSources: () => [source],
      fetchPluginComments: pluginFetch,
    });
    const aliased = track("plugin", "QQ");
    await expect(api.get(query(source.id, aliased))).resolves.toMatchObject({ ok: true });
    expect(pluginFetch).toHaveBeenCalledOnce();

    await expect(api.get(query(source.id, track("plugin", "chksz")))).resolves.toMatchObject({
      ok: true,
    });
    expect(pluginFetch).toHaveBeenCalledTimes(2);
  });

  it("未实时登记或与曲目平台不一致的来源不会触发任何请求", async () => {
    const pluginFetch = vi.fn();
    const api = createCommentsApi({
      getPluginCommentSources: () => [pluginSource("kugou")],
      fetchPluginComments: pluginFetch,
    });
    await expect(api.get(query("plugin:removed:qq", track("qqmusic")))).resolves.toMatchObject({
      ok: false,
    });
    await expect(api.get(query("plugin:comments-plugin:kugou", track("qqmusic")))).resolves.toEqual(
      {
        ok: false,
        error: "comments.unsupported",
      },
    );
    expect(pluginFetch).not.toHaveBeenCalled();
    expect(mocks.fetchNeteaseComments).not.toHaveBeenCalled();
  });
});
