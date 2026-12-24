import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

interface PlaylistFile {
  version: number;
  items: {
    id: string;
    title: string;
    description?: string;
    cover?: string;
    trackIds: string[];
    createTime: number;
    updateTime: number;
  }[];
}

const state = vi.hoisted(() => ({
  file: null as unknown,
  tracks: new Map<string, unknown>(),
  readDataJson: vi.fn(),
  writeDataJson: vi.fn(),
  dataFilePath: vi.fn(async (name: string) => `/data/${name}`),
}));

vi.mock("./dataStore", () => ({
  readDataJson: state.readDataJson,
  writeDataJson: state.writeDataJson,
  dataFilePath: state.dataFilePath,
}));

vi.mock("./libraryIndex", () => ({
  ensureLoaded: async () => undefined,
  hasTrack: (id: string) => state.tracks.has(id),
  tracksByIds: async (ids: string[]) =>
    ids.flatMap((id) => {
      const track = state.tracks.get(id);
      return track ? [track] : [];
    }),
  fingerprint: (value: string) => value,
}));

vi.mock("@shared/utils/track", () => ({
  resolveTrackCover: (track: Track) => `cover://${track.id}`,
}));

const makeTrack = (id: string): Track => ({
  id,
  source: "local",
  title: id,
  artists: [],
  duration: 1000,
});

const baseFile = (): PlaylistFile => ({
  version: 1,
  items: [
    {
      id: "pl_old",
      title: "旧歌单",
      description: "原描述",
      trackIds: ["t1"],
      createTime: 1,
      updateTime: 1,
    },
  ],
});

describe("Android 本地歌单落盘失败回滚", () => {
  beforeEach(() => {
    vi.resetModules();
    state.file = baseFile();
    state.tracks = new Map([
      ["t1", makeTrack("t1")],
      ["t2", makeTrack("t2")],
      ["t3", makeTrack("t3")],
    ]);
    state.readDataJson.mockReset().mockImplementation(async () => structuredClone(state.file));
    state.writeDataJson.mockReset().mockResolvedValue(undefined);
  });

  it("创建与导入失败时保持内存不变，后续成功写入不包含失败条目", async () => {
    const { createPlaylistApi } = await import("./playlistsApi");
    const api = createPlaylistApi();
    expect(await api.list()).toHaveLength(1);

    state.writeDataJson.mockRejectedValueOnce(new Error("disk full"));
    await expect(api.create({ type: "local", title: "未保存" })).rejects.toThrow("disk full");
    expect(await api.list()).toHaveLength(1);

    state.writeDataJson.mockRejectedValueOnce(new Error("disk full"));
    await expect(
      api.importLegacy([{ id: "pl_legacy", title: "旧版", trackIds: ["t2"] }]),
    ).rejects.toThrow("disk full");
    expect(await api.list()).toHaveLength(1);

    await api.create({ type: "local", title: "新歌单" });
    const payload = state.writeDataJson.mock.calls.at(-1)?.[1] as PlaylistFile;
    expect(payload.items.map((item) => item.title)).toEqual(["旧歌单", "新歌单"]);
  });

  it("更新、增删曲目、删除与清空失败时回滚原歌单", async () => {
    const { createPlaylistApi } = await import("./playlistsApi");
    const api = createPlaylistApi();
    expect(await api.get("pl_old")).toMatchObject({
      title: "旧歌单",
      description: "原描述",
      cover: undefined,
      trackCount: 1,
    });
    expect((await api.get("pl_old"))?.tracks.map((track) => track.id)).toEqual(["t1"]);

    state.writeDataJson.mockRejectedValueOnce(new Error("disk full"));
    await expect(api.update("pl_old", { title: "新标题", cover: "cover://new" })).rejects.toThrow(
      "disk full",
    );
    expect(await api.get("pl_old")).toMatchObject({
      title: "旧歌单",
      description: "原描述",
      cover: undefined,
      trackCount: 1,
    });

    state.writeDataJson.mockRejectedValueOnce(new Error("disk full"));
    await expect(api.addTracks("pl_old", ["t2"])).rejects.toThrow("disk full");
    expect(await api.get("pl_old")).toMatchObject({
      cover: undefined,
      trackCount: 1,
      updateTime: 1,
    });

    state.writeDataJson.mockRejectedValueOnce(new Error("disk full"));
    await expect(api.removeTracks("pl_old", ["t1"])).rejects.toThrow("disk full");
    expect(await api.get("pl_old")).toMatchObject({
      trackCount: 1,
      updateTime: 1,
    });

    state.writeDataJson.mockRejectedValueOnce(new Error("disk full"));
    await expect(api.remove("pl_old")).rejects.toThrow("disk full");
    expect(await api.list()).toHaveLength(1);

    state.writeDataJson.mockRejectedValueOnce(new Error("disk full"));
    await expect(api.clear()).rejects.toThrow("disk full");
    expect(await api.list()).toHaveLength(1);
  });

  it("写盘成功后提交内存变更并持久化完整快照", async () => {
    const { createPlaylistApi } = await import("./playlistsApi");
    const api = createPlaylistApi();
    const created = await api.create({ type: "local", title: " 新歌单 " });
    expect(created.title).toBe("新歌单");

    await expect(api.addTracks(created.id, ["t2"])).resolves.toBe(1);
    await expect(api.removeTracks(created.id, ["t2"])).resolves.toBe(1);
    await expect(api.update(created.id, { description: "说明" })).resolves.toMatchObject({
      description: "说明",
    });
    await expect(api.remove("pl_old")).resolves.toBeUndefined();

    const payload = state.writeDataJson.mock.calls.at(-1)?.[1] as PlaylistFile;
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]).toMatchObject({
      id: created.id,
      title: "新歌单",
      description: "说明",
      trackIds: [],
    });
  });

  it("未加载时并发 addTracks 与 update 依次落盘，两个变更都保留", async () => {
    const { createPlaylistApi } = await import("./playlistsApi");
    const api = createPlaylistApi();
    let releaseFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    state.writeDataJson.mockImplementationOnce(() => firstWrite);

    const add = api.addTracks("pl_old", ["t2"]);
    const update = api.update("pl_old", { title: "并发标题" });
    await vi.waitFor(() => expect(state.writeDataJson).toHaveBeenCalledTimes(1));
    releaseFirst();

    await expect(add).resolves.toBe(1);
    await expect(update).resolves.toMatchObject({ title: "并发标题" });
    const detail = await api.get("pl_old");
    expect(detail).toMatchObject({ title: "并发标题", trackCount: 2 });
    expect(detail?.tracks.map((track) => track.id)).toEqual(["t2", "t1"]);
  });

  it("两个并发 addTracks 都保留各自曲目，不覆盖先完成的写入", async () => {
    const { createPlaylistApi } = await import("./playlistsApi");
    const api = createPlaylistApi();
    await api.list();
    let releaseFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    state.writeDataJson.mockImplementationOnce(() => firstWrite);

    const first = api.addTracks("pl_old", ["t2"]);
    const second = api.addTracks("pl_old", ["t3"]);
    await vi.waitFor(() => expect(state.writeDataJson).toHaveBeenCalledTimes(1));
    releaseFirst();

    await expect(first).resolves.toBe(1);
    await expect(second).resolves.toBe(1);
    const detail = await api.get("pl_old");
    expect(detail?.trackCount).toBe(3);
    expect(detail?.tracks.map((track) => track.id)).toEqual(["t3", "t2", "t1"]);
  });

  it("写盘失败与同步抛错后队列继续执行后续变更", async () => {
    const { createPlaylistApi } = await import("./playlistsApi");
    const api = createPlaylistApi();
    await api.list();

    state.writeDataJson.mockRejectedValueOnce(new Error("disk full"));
    const failed = api.addTracks("pl_old", ["t2"]);
    const invalid = api.update("pl_old", { title: "   " });
    const afterFailed = api.update("pl_old", { description: "继续" });
    await expect(failed).rejects.toThrow("disk full");
    await expect(invalid).rejects.toThrow("PLAYLIST_TITLE_REQUIRED");
    await expect(afterFailed).resolves.toMatchObject({ description: "继续" });
    expect(await api.get("pl_old")).toMatchObject({
      title: "旧歌单",
      description: "继续",
      trackCount: 1,
    });

    state.writeDataJson.mockImplementationOnce(() => {
      throw new Error("sync write failure");
    });
    const syncFailed = api.update("pl_old", { title: "不应保存" });
    const afterSyncFailed = api.removeTracks("pl_old", ["t1"]);
    await expect(syncFailed).rejects.toThrow("sync write failure");
    await expect(afterSyncFailed).resolves.toBe(1);
    expect(await api.get("pl_old")).toMatchObject({
      title: "旧歌单",
      description: "继续",
      trackCount: 0,
    });
  });
});
