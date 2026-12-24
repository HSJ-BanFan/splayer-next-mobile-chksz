import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamingServerInput } from "@shared/types/streaming";

const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn<(key: string) => unknown>(() => true),
  getPrefs: vi.fn<() => Promise<{ values: Record<string, string> }>>(),
  setPref: vi.fn<(pref: { key: string; value: string }) => Promise<void>>(),
  removePref: vi.fn<(pref: { key: string }) => Promise<void>>(),
  readText: vi.fn<(options: { path: string }) => Promise<{ text: string }>>(),
  writeText: vi.fn<(options: { path: string; text: string }) => Promise<{ size: number }>>(),
  remove: vi.fn<(options: { path: string }) => Promise<void>>(),
  getPaths: vi.fn<() => Promise<{ data: string; cache: string; logs: string; database: string }>>(
    async () => ({
      data: "/data",
      cache: "/cache",
      logs: "/logs",
      database: "/database",
    }),
  ),
  resolveAdapter: vi.fn<(type: string) => unknown>(),
  ping: vi.fn<(config: unknown) => Promise<{ ok: boolean; version?: string }>>(),
  authenticate: vi.fn(),
}));

vi.mock("../core/settings-store", () => ({ getConfigValue: mocks.getConfigValue }));
vi.mock("../online", () => ({ createOnlineApisApi: vi.fn() }));
vi.mock("../plugins/store", () => ({
  storePlugin: {
    getPrefs: mocks.getPrefs,
    setPref: mocks.setPref,
    removePref: mocks.removePref,
    readText: mocks.readText,
    writeText: mocks.writeText,
    remove: mocks.remove,
    getPaths: mocks.getPaths,
  },
  joinPath: (paths: { data: string }, ...segments: string[]) =>
    [
      paths.data.replace(/\/+$/, ""),
      ...segments.map((segment) => segment.replace(/^\/+/, "")),
    ].join("/"),
}));
vi.mock("./streaming/index", () => ({
  authenticateStreamingServer: mocks.authenticate,
  classifyStreamingError: () => "unknown",
  hydrateStreamingCovers: vi.fn(),
  parseStreamingCoverUrl: vi.fn(),
  requiresStreamingToken: () => false,
  resolveStreamingAdapter: mocks.resolveAdapter,
  resolveStreamingCover: vi.fn(),
  streamingErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
}));
vi.mock("./streaming/jellyfin", () => ({ buildJellyfinPlaybackHeaders: vi.fn() }));
vi.mock("./streaming/pagination", () => ({ streamPages: vi.fn() }));

import { createLastfmApi, createStreamingApi } from "./streaming";
import type { StreamingAdapter } from "./streaming/types";

const DISABLED_ERROR = "流媒体已关闭，请在设置中启用";
const SERVER_ID = "server-1";
const server = {
  id: SERVER_ID,
  name: "测试媒体库",
  type: "subsonic",
  url: "https://music.test",
  username: "listener",
  password: "secret",
  revision: 0,
  mediaRevision: 0,
};
const input: StreamingServerInput = {
  name: server.name,
  type: "subsonic",
  url: server.url,
  username: server.username,
  password: server.password,
};

/** 让本地存储返回一台已保存的服务器 */
const seedStoredServer = () => {
  mocks.getPrefs.mockResolvedValue({
    values: {
      "streaming.servers": JSON.stringify({ servers: [server], activeServerId: SERVER_ID }),
    },
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getConfigValue.mockReturnValue(true);
  mocks.getPrefs.mockResolvedValue({ values: {} });
  mocks.setPref.mockResolvedValue(undefined);
  mocks.removePref.mockResolvedValue(undefined);
  mocks.readText.mockResolvedValue({ text: "" });
  mocks.writeText.mockResolvedValue({ size: 1 });
  mocks.remove.mockResolvedValue(undefined);
  mocks.ping.mockResolvedValue({ ok: true, version: "1.16.0" });
  mocks.resolveAdapter.mockReturnValue({ ping: mocks.ping });
});

describe("Android 流媒体总开关", () => {
  it("关闭时连通性测试、连接、同步与收藏请求都不读取配置或访问服务器", async () => {
    mocks.getConfigValue.mockReturnValue(false);
    const api = createStreamingApi();

    await expect(api.testConnection(input)).resolves.toEqual({
      ok: false,
      error: DISABLED_ERROR,
      code: "unknown",
    });
    await expect(api.connect(SERVER_ID)).resolves.toMatchObject({
      ok: false,
      error: DISABLED_ERROR,
    });
    await expect(api.sync(SERVER_ID, true)).resolves.toBe(false);
    await expect(api.getFavorite(SERVER_ID, "song-1")).rejects.toThrow(DISABLED_ERROR);

    expect(mocks.getConfigValue).toHaveBeenCalledWith("streaming.enabled");
    expect(mocks.getPrefs).not.toHaveBeenCalled();
    expect(mocks.resolveAdapter).not.toHaveBeenCalled();
    expect(mocks.ping).not.toHaveBeenCalled();
    expect(mocks.authenticate).not.toHaveBeenCalled();
  });

  it("总开关缺失时按未启用处理", async () => {
    mocks.getConfigValue.mockReturnValue(undefined);
    const api = createStreamingApi();
    await expect(api.testConnection(input)).resolves.toMatchObject({
      ok: false,
      error: DISABLED_ERROR,
    });
    expect(mocks.ping).not.toHaveBeenCalled();
  });

  it("开启时连通性测试与连接正常访问适配器并持久化连接时间", async () => {
    seedStoredServer();
    const api = createStreamingApi();

    await expect(api.testConnection(input)).resolves.toEqual({ ok: true, version: "1.16.0" });
    await expect(api.connect(SERVER_ID)).resolves.toMatchObject({
      ok: true,
      server: { id: SERVER_ID, type: "subsonic" },
    });

    expect(mocks.resolveAdapter).toHaveBeenCalledWith("subsonic");
    expect(mocks.ping).toHaveBeenCalledTimes(2);
    expect(mocks.setPref).toHaveBeenCalledOnce();
    const saved = JSON.parse(mocks.setPref.mock.calls[0][0].value) as {
      servers: { lastConnected?: number }[];
    };
    expect(saved.servers[0].lastConnected).toEqual(expect.any(Number));
  });
});

describe("Android 流媒体同步代次", () => {
  const POINTER_KEY = "streaming.snapshot.server-1";

  /** 构造只负责分页枚举的最小适配器 */
  const createSyncAdapter = (scanSongs: StreamingAdapter["scanSongs"]): StreamingAdapter =>
    ({
      ping: mocks.ping,
      scanSongs,
      listSongs: vi.fn(async () => []),
      listAlbums: vi.fn(async () => []),
      listArtists: vi.fn(async () => []),
      listPlaylists: vi.fn(async () => []),
      getTrack: vi.fn(),
      getCoverUrl: vi.fn(),
    }) as unknown as StreamingAdapter;

  it("旧同步在写指针阶段被取代时回滚，最新同步的快照最终生效", async () => {
    seedStoredServer();
    let releasePointer: (() => void) | undefined;
    const pointerGate = new Promise<void>((resolve) => {
      releasePointer = resolve;
    });
    let pointerWrites = 0;
    mocks.setPref.mockImplementation(async (pref) => {
      if (pref.key === POINTER_KEY && ++pointerWrites === 1) await pointerGate;
    });
    mocks.resolveAdapter.mockReturnValue(
      createSyncAdapter(async function* () {
        yield [{ id: "song-1", title: "歌曲" } as never];
      }),
    );
    const api = createStreamingApi();
    const states: string[] = [];
    const libraryUpdated = vi.fn();
    api.onSyncState((state) => states.push(state.state));
    api.onLibraryUpdated(libraryUpdated);

    const older = api.sync(SERVER_ID, true);
    await vi.waitFor(() => expect(pointerWrites).toBe(1));
    const newer = api.sync(SERVER_ID, true);
    releasePointer?.();

    await expect(newer).resolves.toBe(true);
    await expect(older).resolves.toBe(false);
    expect(states).toEqual(["running", "cancelled", "running", "completed"]);
    expect(libraryUpdated).toHaveBeenCalledOnce();
    const pointers = mocks.setPref.mock.calls
      .filter(([pref]) => pref.key === POINTER_KEY)
      .map(([pref]) => pref.value);
    expect(pointers).toHaveLength(2);
    expect(pointers[0]).toMatch(/^\/data\/streaming\/server-1-[\w-]+\.json$/);
    expect(pointers[1]).toMatch(/^\/data\/streaming\/server-1-[\w-]+\.json$/);
    expect(pointers[1]).not.toBe(pointers[0]);
    expect(mocks.removePref).toHaveBeenCalledWith({ key: POINTER_KEY });
    expect(mocks.remove).toHaveBeenCalledWith({ path: pointers[0] });
  });

  it("旧同步在新代次完成后失败，不覆盖新状态也不重复通知媒体库", async () => {
    seedStoredServer();
    let releaseOld: (() => void) | undefined;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let scans = 0;
    mocks.resolveAdapter.mockReturnValue(
      createSyncAdapter(async function* () {
        const current = ++scans;
        if (current === 1) await oldGate;
        yield [{ id: `song-${current}`, title: "歌曲" } as never];
      }),
    );
    const api = createStreamingApi();
    const states: string[] = [];
    const libraryUpdated = vi.fn();
    api.onSyncState((state) => states.push(state.state));
    api.onLibraryUpdated(libraryUpdated);

    const older = api.sync(SERVER_ID, true);
    await vi.waitFor(() => expect(scans).toBe(1));
    const newer = api.sync(SERVER_ID, true);
    await expect(newer).resolves.toBe(true);
    releaseOld?.();

    await expect(older).resolves.toBe(false);
    expect(scans).toBe(2);
    expect(states).toEqual(["running", "cancelled", "running", "completed"]);
    expect(libraryUpdated).toHaveBeenCalledOnce();
  });

  it("删除服务器会等待在途发布回滚后再清理，不留下失效指针或快照", async () => {
    const previous = "/data/streaming/server-1-old.json";
    const prefs: Record<string, string> = {
      "streaming.servers": JSON.stringify({ servers: [server], activeServerId: SERVER_ID }),
      [POINTER_KEY]: previous,
    };
    const files = new Set([previous]);
    let pointerWrites = 0;
    let releasePointer: (() => void) | undefined;
    const pointerGate = new Promise<void>((resolve) => {
      releasePointer = resolve;
    });
    mocks.getPrefs.mockImplementation(async () => ({ values: { ...prefs } }));
    mocks.setPref.mockImplementation(async (pref) => {
      if (pref.key === POINTER_KEY && ++pointerWrites === 1) await pointerGate;
      prefs[pref.key] = pref.value;
    });
    mocks.removePref.mockImplementation(async ({ key }) => {
      delete prefs[key];
    });
    mocks.writeText.mockImplementation(async ({ path }) => {
      files.add(path);
      return { size: 1 };
    });
    mocks.remove.mockImplementation(async ({ path }) => {
      files.delete(path);
    });
    mocks.resolveAdapter.mockReturnValue(
      createSyncAdapter(async function* () {
        yield [{ id: "song-1", title: "歌曲" } as never];
      }),
    );
    const api = createStreamingApi();

    const syncing = api.sync(SERVER_ID, true);
    await vi.waitFor(() => expect(pointerWrites).toBe(1));
    let removed = false;
    const removal = api.removeServer(SERVER_ID).then(() => {
      removed = true;
    });
    await vi.waitFor(() => {
      const stored = JSON.parse(prefs["streaming.servers"] ?? "{}") as { servers?: unknown[] };
      expect(stored.servers).toEqual([]);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(removed).toBe(false);
    expect(prefs[POINTER_KEY]).toBe(previous);

    releasePointer?.();
    await expect(syncing).resolves.toBe(false);
    await expect(removal).resolves.toBeUndefined();

    expect(removed).toBe(true);
    expect(prefs[POINTER_KEY]).toBeUndefined();
    expect(files.size).toBe(0);
    expect(mocks.writeText).toHaveBeenCalledOnce();
    expect(mocks.remove).toHaveBeenCalledWith({ path: previous });
  });
});

describe("Android Last.fm 适配器", () => {
  it("状态与连接如实失败，喜欢同步明确拒绝而不是假成功", async () => {
    const api = createLastfmApi();

    await expect(api.getStatus()).resolves.toEqual({ connected: false, username: "" });
    await expect(api.connect()).resolves.toEqual({ connected: false, reason: "error" });
    await expect(api.cancelConnect()).resolves.toBeUndefined();
    await expect(api.disconnect()).resolves.toBeUndefined();
    await expect(api.love("歌手", "歌曲", true)).rejects.toThrow("当前平台不支持 Last.fm");
    expect(mocks.getPrefs).not.toHaveBeenCalled();
    expect(mocks.ping).not.toHaveBeenCalled();
  });
});
