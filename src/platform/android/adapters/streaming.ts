import type { Album, Artist, Playlist, Track } from "@shared/types/player";
import type { LastfmApi } from "@shared/types/lastfm";
import type {
  StreamingApi,
  StreamingConnectResult,
  StreamingErrorCode,
  StreamingFavoriteChange,
  StreamingLibrarySnapshot,
  StreamingRuntimeConfig,
  StreamingSearchResult,
  StreamingServerConfig,
  StreamingServerInput,
  StreamingServerType,
  StreamingSyncState,
} from "@shared/types/streaming";
import { parseStreamingSource } from "@shared/utils/streamingSource";
import { getConfigValue } from "../core/settings-store";
import { createOnlineApisApi } from "../online";
import { joinPath, storePlugin } from "../plugins/store";
import {
  authenticateStreamingServer,
  classifyStreamingError,
  hydrateStreamingCovers,
  parseStreamingCoverUrl,
  requiresStreamingToken,
  resolveStreamingAdapter,
  resolveStreamingCover,
  streamingErrorMessage,
} from "./streaming/index";
import { buildJellyfinPlaybackHeaders } from "./streaming/jellyfin";
import { streamPages } from "./streaming/pagination";
import type {
  StreamingAdapter,
  StreamingAuthSession,
  StreamingPlaybackReport,
  StreamingPlaybackSource,
} from "./streaming/types";

/** 服务器配置在 SharedPreferences 中的键，明文 JSON 存储 */
const SERVERS_KEY = "streaming.servers";
/** 快照指针键前缀，指针指向当前生效的代际文件 */
const SNAPSHOT_POINTER_PREFIX = "streaming.snapshot.";
/** 快照文件所在的数据目录 */
const SNAPSHOT_DIR = "streaming";
/** 快照格式版本，结构变更时用于丢弃旧文件 */
const SNAPSHOT_FORMAT = 1;
/** 初始化时补齐封面的数量上限 */
const COVER_BUDGET = 60;
/** 流媒体总开关的配置路径 */
const STREAMING_ENABLED_KEY = "streaming.enabled";
/** 流媒体总开关关闭时的统一失败说明 */
const STREAMING_DISABLED_ERROR = "流媒体已关闭，请在设置中启用";

/** 持久化的服务器记录，含明文密码 */
interface StoredServer {
  /** 服务器唯一 ID */
  id: string;
  /** 展示名称 */
  name: string;
  /** 协议类型 */
  type: StreamingServerType;
  /** 服务器地址 */
  url: string;
  /** 登录用户名 */
  username: string;
  /** 明文密码，Android v1 无 Keystore 加密 */
  password: string;
  /** 配置变更版本 */
  revision?: number;
  /** 媒体身份版本，变更后旧缓存失效 */
  mediaRevision?: number;
  /** 最近一次成功连接时间 */
  lastConnected?: number;
}

/** 持久化的配置集合 */
interface StoredStore {
  /** 全部服务器 */
  servers: StoredServer[];
  /** 当前激活的服务器 */
  activeServerId: string | null;
}

/** 磁盘上的媒体库快照 */
interface SnapshotFile {
  /** 快照格式版本 */
  format: number;
  /** 服务器 ID */
  serverId: string;
  /** 服务器媒体版本 */
  mediaRevision: number;
  /** 生成时间 */
  syncedAt: number;
  /** 歌曲 */
  songs: Track[];
  /** 专辑 */
  albums: Album[];
  /** 歌手 */
  artists: Artist[];
  /** 歌单 */
  playlists: Playlist[];
}

/** 一次同步任务的代次与取消控制器 */
interface SyncRun {
  /** 本次同步的取消控制器 */
  controller: AbortController;
  /** 单调递增的任务序号，用于隔离旧任务 */
  id: number;
}

/** 内存中的登录会话，连接成功后缓存，断开即清除 */
const sessions = new Map<string, StreamingAuthSession>();
/** 正在进行的同步任务 */
const runningSync = new Map<string, SyncRun>();
/** 已完成同步的服务器，避免重复枚举 */
const syncedServers = new Set<string>();
/** 同步任务序号，每次启动或取消都会推进代次 */
let nextSyncRunId = 0;
/** 每台服务器串行发布快照，保证旧任务不能在写指针阶段覆盖新任务 */
const publishQueues = new Map<string, Promise<unknown>>();
/** 收藏变更监听 */
const favoriteListeners = new Set<(change: StreamingFavoriteChange) => void>();
/** 同步状态监听 */
const syncListeners = new Set<(state: StreamingSyncState) => void>();
/** 媒体库更新监听 */
const libraryListeners = new Set<(serverId: string) => void>();

/**
 * 读取持久化配置
 * @returns 服务器列表与激活服务器
 */
const readStore = async (): Promise<StoredStore> => {
  const { values } = await storePlugin.getPrefs();
  const raw = values[SERVERS_KEY];
  if (!raw) return { servers: [], activeServerId: null };
  try {
    const parsed = JSON.parse(raw) as Partial<StoredStore>;
    return {
      servers: Array.isArray(parsed.servers) ? parsed.servers : [],
      activeServerId: parsed.activeServerId ?? null,
    };
  } catch {
    return { servers: [], activeServerId: null };
  }
};

/**
 * 写入持久化配置
 * @param store - 待保存的配置
 */
const writeStore = async (store: StoredStore): Promise<void> => {
  await storePlugin.setPref({ key: SERVERS_KEY, value: JSON.stringify(store) });
};

/**
 * 去掉密码后的对外视图，与桌面 `config.ts` 的 secret-free 行为一致
 * @param server - 持久化记录
 * @returns 渲染层可用的服务器配置
 */
const toServerView = (server: StoredServer): StreamingServerConfig => ({
  id: server.id,
  name: server.name,
  type: server.type,
  url: server.url,
  username: server.username,
  hasPassword: Boolean(server.password),
  revision: server.revision,
  mediaRevision: server.mediaRevision,
  lastConnected: server.lastConnected,
});

/**
 * 生成运行时配置，填充内存会话与取消信号
 * @param server - 持久化记录
 * @param signal - 请求取消信号
 * @returns 带明文密码的运行时配置
 */
const toRuntimeConfig = (server: StoredServer, signal?: AbortSignal): StreamingRuntimeConfig => {
  const session = sessions.get(server.id);
  return {
    ...toServerView(server),
    password: server.password,
    accessToken: session?.accessToken,
    userId: session?.userId,
    signal,
  };
};

/**
 * 规范化用户输入，去掉首尾空白与末尾斜杠
 * @param input - 用户提交的配置
 * @returns 规范化后的配置
 */
const normalizeInput = (input: StreamingServerInput): StreamingServerInput => ({
  name: input.name.trim(),
  type: input.type,
  url: input.url.trim().replace(/\/+$/, ""),
  username: input.username.trim(),
  password: input.password,
});

/**
 * 判断身份字段是否变化，变化后需要提升媒体版本
 * @param server - 原记录
 * @param input - 新配置
 * @returns 是否需要提升版本
 */
const identityChanged = (server: StoredServer, input: StreamingServerInput): boolean =>
  server.type !== input.type ||
  server.url !== input.url ||
  server.username !== input.username ||
  server.password !== input.password;

/**
 * 读取服务器记录，不存在时抛错
 * @param store - 配置集合
 * @param serverId - 服务器 ID
 * @returns 服务器记录
 */
const requireServer = (store: StoredStore, serverId: string): StoredServer => {
  const server = store.servers.find((item) => item.id === serverId);
  if (!server) throw new Error("服务器不存在，请重新添加");
  return server;
};

/**
 * 判断流媒体总开关是否启用
 * @returns 是否允许读取或连接流媒体服务
 */
const isStreamingEnabled = (): boolean => getConfigValue(STREAMING_ENABLED_KEY) === true;

/**
 * 取得已登录的运行时配置
 *
 * Jellyfin / Emby 的会话缓存在内存中，失效后重新登录一次
 * @param serverId - 服务器 ID
 * @param signal - 可选取消信号
 * @returns 服务器记录、协议适配器与运行时配置
 */
const prepareRequest = async (
  serverId: string,
  signal?: AbortSignal,
): Promise<{
  server: StoredServer;
  adapter: StreamingAdapter;
  config: StreamingRuntimeConfig;
}> => {
  if (!isStreamingEnabled()) throw new Error(STREAMING_DISABLED_ERROR);
  const store = await readStore();
  const server = requireServer(store, serverId);
  const adapter = resolveStreamingAdapter(server.type);
  const config = toRuntimeConfig(server, signal);
  if (!requiresStreamingToken(server.type) || config.accessToken) {
    return { server, adapter, config };
  }
  const session = await authenticateStreamingServer(config);
  sessions.set(server.id, session);
  return { server, adapter, config: { ...config, ...session } };
};

/**
 * 生成封面解析函数，把占位地址换成缓存文件地址
 * @param adapter - 协议适配器
 * @param config - 已鉴权配置
 * @returns 占位地址到可加载地址的转换函数
 */
const createCoverResolver = (adapter: StreamingAdapter, config: StreamingRuntimeConfig) => {
  return async (source: string): Promise<string | undefined> => {
    const ref = parseStreamingCoverUrl(source);
    if (!ref) return undefined;
    return resolveStreamingCover(source, () =>
      adapter.getCoverUrl(config, ref.coverId, ref.size, ref.tag),
    );
  };
};

/**
 * 补齐一组条目的封面
 * @param adapter - 协议适配器
 * @param config - 已鉴权配置
 * @param items - 待补齐的条目
 * @param budget - 本次补齐上限
 * @returns 封面已本地化的条目
 */
const withCovers = async <T extends { cover?: string; coverOriginal?: string }>(
  adapter: StreamingAdapter,
  config: StreamingRuntimeConfig,
  items: T[],
  budget = COVER_BUDGET,
): Promise<T[]> => hydrateStreamingCovers(items, createCoverResolver(adapter, config), budget);

/**
 * 补齐歌手头像
 *
 * 歌手使用 avatar 字段而不是 cover，需要单独解析占位地址
 * @param adapter - 协议适配器
 * @param config - 已鉴权配置
 * @param artists - 待补齐的歌手
 * @param budget - 本次补齐上限
 * @returns 头像已本地化的歌手
 */
const withArtists = async (
  adapter: StreamingAdapter,
  config: StreamingRuntimeConfig,
  artists: Artist[],
  budget = COVER_BUDGET,
): Promise<Artist[]> => {
  const resolve = createCoverResolver(adapter, config);
  const result: Artist[] = new Array(artists.length);
  let used = 0;
  for (let index = 0; index < artists.length; index += 1) {
    const artist = artists[index];
    if (!artist.avatar || used >= budget) {
      result[index] = { ...artist, avatar: undefined };
      continue;
    }
    used += 1;
    const local = await resolve(artist.avatar);
    result[index] = local ? { ...artist, avatar: local } : { ...artist, avatar: undefined };
  }
  return result;
};

/**
 * 判断快照文件是否属于该服务器版本
 * @param snapshot - 磁盘快照
 * @param server - 服务器记录
 * @returns 是否可直接使用
 */
const snapshotMatches = (snapshot: SnapshotFile, server: StoredServer): boolean =>
  snapshot.format === SNAPSHOT_FORMAT &&
  snapshot.serverId === server.id &&
  snapshot.mediaRevision === (server.mediaRevision ?? 0);

/**
 * 读取快照指针
 * @param serverId - 服务器 ID
 * @returns 快照文件绝对路径
 */
const readSnapshotPointer = async (serverId: string): Promise<string | null> => {
  const { values } = await storePlugin.getPrefs();
  return values[`${SNAPSHOT_POINTER_PREFIX}${serverId}`] ?? null;
};

/**
 * 读取当前生效的快照文件
 * @param server - 服务器记录
 * @returns 快照内容，不存在或已失效时为 null
 */
const readSnapshot = async (server: StoredServer): Promise<SnapshotFile | null> => {
  const pointer = await readSnapshotPointer(server.id);
  if (!pointer) return null;
  try {
    const { text } = await storePlugin.readText({ path: pointer });
    if (!text.trim()) return null;
    const snapshot = JSON.parse(text) as SnapshotFile;
    return snapshotMatches(snapshot, server) ? snapshot : null;
  } catch {
    return null;
  }
};

/**
 * 生成空快照，用于尚未同步的服务器
 * @returns 空快照
 */
const emptySnapshot = (): StreamingLibrarySnapshot => ({
  songs: [],
  albums: [],
  artists: [],
  playlists: [],
});

/**
 * 原子发布快照
 *
 * 先写入新代际文件再切换指针，指针切换前失败时旧快照仍然可用；
 * 原生插件没有重命名能力，因此用代际文件名加指针代替 rename
 * @param server - 服务器记录
 * @param data - 已枚举完成的媒体库
 * @param isCurrent - 发布期间同步任务是否仍是当前代次
 * @returns 无返回值
 */
const publishSnapshot = async (
  server: StoredServer,
  data: Omit<SnapshotFile, "format" | "serverId" | "mediaRevision" | "syncedAt">,
  isCurrent: () => boolean,
): Promise<void> => {
  const task = async (): Promise<void> => {
    if (!isCurrent()) throw syncAbortedError();
    const payload: SnapshotFile = {
      format: SNAPSHOT_FORMAT,
      serverId: server.id,
      mediaRevision: server.mediaRevision ?? 0,
      syncedAt: Date.now(),
      ...data,
    };
    const paths = await storePlugin.getPaths();
    const previous = await readSnapshotPointer(server.id);
    const target = joinPath(paths, SNAPSHOT_DIR, `${server.id}-${crypto.randomUUID()}.json`);
    const pointerKey = `${SNAPSHOT_POINTER_PREFIX}${server.id}`;
    await storePlugin.writeText({ path: target, text: JSON.stringify(payload) });
    if (!isCurrent()) {
      await storePlugin.remove({ path: target }).catch(() => undefined);
      throw syncAbortedError();
    }
    await storePlugin.setPref({ key: pointerKey, value: target });
    if (!isCurrent()) {
      // 指针写入期间被取消或取代，持有发布锁时回滚，旧任务不能留下可见结果
      let rolledBack = true;
      try {
        if (previous && previous !== target) {
          await storePlugin.setPref({ key: pointerKey, value: previous });
        } else {
          await storePlugin.removePref({ key: pointerKey });
        }
      } catch (error) {
        rolledBack = false;
        console.warn(`[android] 快照指针回滚失败 ${pointerKey}`, error);
      }
      if (rolledBack) await storePlugin.remove({ path: target }).catch(() => undefined);
      throw syncAbortedError();
    }
    if (previous && previous !== target)
      await storePlugin.remove({ path: previous }).catch((error: unknown) => {
        console.warn(`[android] 旧快照删除失败 ${previous}`, error);
      });
  };
  const previousTask = publishQueues.get(server.id) ?? Promise.resolve();
  const queued = previousTask.then(task, task);
  publishQueues.set(server.id, queued);
  const cleanup = (): void => {
    if (publishQueues.get(server.id) === queued) publishQueues.delete(server.id);
  };
  void queued.then(cleanup, cleanup);
  return queued;
};

/**
 * 等待指定服务器的发布队列全部落定
 * @param serverId - 服务器 ID
 * @returns 当前队列无待处理任务时返回
 */
const waitForPublishQueue = async (serverId: string): Promise<void> => {
  let pending = publishQueues.get(serverId);
  while (pending) {
    await pending.catch(() => undefined);
    pending = publishQueues.get(serverId);
  }
};

/**
 * 构造同步取消错误
 * @returns AbortError 异常
 */
const syncAbortedError = (): DOMException => new DOMException("同步已取消", "AbortError");

/**
 * 判断同步任务是否仍为当前代次
 * @param serverId - 服务器 ID
 * @param run - 发起任务时的同步代次
 * @returns 是否仍可提交状态与结果
 */
const isCurrentSyncRun = (serverId: string, run: SyncRun): boolean =>
  runningSync.get(serverId)?.id === run.id && !run.controller.signal.aborted;

/**
 * 要求同步任务仍是当前代次，否则中断执行
 * @param serverId - 服务器 ID
 * @param run - 发起任务时的同步代次
 */
const assertCurrentSyncRun = (serverId: string, run: SyncRun): void => {
  if (!isCurrentSyncRun(serverId, run)) throw syncAbortedError();
};

/**
 * 通知同步状态
 * @param state - 同步状态
 */
const emitSyncState = (state: StreamingSyncState): void => {
  for (const listener of syncListeners) listener(state);
};

/**
 * 通知媒体库更新
 * @param serverId - 服务器 ID
 */
const emitLibraryUpdated = (serverId: string): void => {
  for (const listener of libraryListeners) listener(serverId);
};

/**
 * 通知收藏变化
 * @param change - 收藏变更
 */
const emitFavoriteChanged = (change: StreamingFavoriteChange): void => {
  for (const listener of favoriteListeners) listener(change);
};

/**
 * 取消指定服务器的同步
 * @param serverId - 服务器 ID
 * @returns 是否有任务被取消
 */
export const cancelStreamingSync = (serverId: string): boolean => {
  const run = runningSync.get(serverId);
  if (!run) return false;
  runningSync.delete(serverId);
  syncedServers.delete(serverId);
  run.controller.abort();
  emitSyncState({ serverId, state: "cancelled" });
  return true;
};

/**
 * 执行一次完整的媒体库枚举并发布快照
 * @param serverId - 服务器 ID
 * @returns 是否成功
 */
const runSync = async (serverId: string): Promise<boolean> => {
  const run: SyncRun = { controller: new AbortController(), id: (nextSyncRunId += 1) };
  runningSync.set(serverId, run);
  emitSyncState({ serverId, state: "running" });
  try {
    const { server, adapter, config } = await prepareRequest(serverId, run.controller.signal);
    assertCurrentSyncRun(serverId, run);
    const songs: Track[] = [];
    if (adapter.scanSongs) {
      for await (const batch of adapter.scanSongs(config)) {
        assertCurrentSyncRun(serverId, run);
        songs.push(...batch);
      }
    } else {
      songs.push(
        ...(await streamPages(
          (params) => adapter.listSongs(config, params),
          (track) => track.originalId,
          run.controller.signal,
        )),
      );
    }
    assertCurrentSyncRun(serverId, run);
    const albums = await streamPages(
      (params) => adapter.listAlbums(config, params),
      (album) => album.id,
      run.controller.signal,
    );
    assertCurrentSyncRun(serverId, run);
    const artists = await adapter.listArtists(config);
    assertCurrentSyncRun(serverId, run);
    const playlists = await adapter.listPlaylists(config);
    assertCurrentSyncRun(serverId, run);
    await publishSnapshot(server, { songs, albums, artists, playlists }, () =>
      isCurrentSyncRun(serverId, run),
    );
    if (!isCurrentSyncRun(serverId, run)) return false;
    syncedServers.add(server.id);
    emitSyncState({ serverId, state: "completed" });
    emitLibraryUpdated(serverId);
    return true;
  } catch (error) {
    // 被新代次取代或主动取消的任务已经由取消方通知状态，旧任务不得再改状态
    if (!isCurrentSyncRun(serverId, run)) return false;
    const aborted = error instanceof DOMException && error.name === "AbortError";
    syncedServers.delete(serverId);
    emitSyncState({
      serverId,
      state: aborted ? "cancelled" : "failed",
      error: aborted ? undefined : streamingErrorMessage(error),
    });
    return false;
  } finally {
    if (runningSync.get(serverId)?.id === run.id) runningSync.delete(serverId);
  }
};

/**
 * 创建 Android 流媒体 API
 * @returns 满足桌面 StreamingApi 契约的实现
 */
export const createStreamingApi = (): StreamingApi => {
  return {
    async getFavorite(serverId, trackId) {
      const { adapter, config } = await prepareRequest(serverId);
      return adapter.getFavorite(config, trackId);
    },

    async setFavorite(serverId, trackId, favorite) {
      const { adapter, config } = await prepareRequest(serverId);
      const result = await adapter.setFavorite(config, trackId, favorite);
      emitFavoriteChanged({ serverId, trackId, favorite: result });
      return result;
    },

    onFavoriteChanged(callback) {
      favoriteListeners.add(callback);
      return () => favoriteListeners.delete(callback);
    },

    onSyncState(callback) {
      syncListeners.add(callback);
      return () => syncListeners.delete(callback);
    },

    async loadServers() {
      const store = await readStore();
      return {
        servers: store.servers.map(toServerView),
        activeServerId: store.activeServerId,
      };
    },

    async addServer(input) {
      const normalized = normalizeInput(input);
      const store = await readStore();
      const server: StoredServer = {
        id: crypto.randomUUID(),
        name: normalized.name,
        type: normalized.type,
        url: normalized.url,
        username: normalized.username,
        password: normalized.password,
        revision: 0,
        mediaRevision: 0,
      };
      store.servers.push(server);
      await writeStore(store);
      return toServerView(server);
    },

    async updateServer(serverId, input) {
      const normalized = normalizeInput(input);
      const store = await readStore();
      const server = requireServer(store, serverId);
      const merged: StoredServer = {
        ...server,
        name: normalized.name,
        type: normalized.type,
        url: normalized.url,
        username: normalized.username,
        password: normalized.password || server.password,
      };
      if (identityChanged(server, merged)) {
        cancelStreamingSync(serverId);
        merged.revision = (server.revision ?? 0) + 1;
        merged.mediaRevision = (server.mediaRevision ?? 0) + 1;
        merged.lastConnected = undefined;
        sessions.delete(serverId);
        syncedServers.delete(serverId);
      }
      store.servers = store.servers.map((item) => (item.id === serverId ? merged : item));
      await writeStore(store);
      return toServerView(merged);
    },

    async removeServer(serverId) {
      const store = await readStore();
      cancelStreamingSync(serverId);
      sessions.delete(serverId);
      syncedServers.delete(serverId);
      store.servers = store.servers.filter((item) => item.id !== serverId);
      if (store.activeServerId === serverId) store.activeServerId = null;
      await writeStore(store);
      // 取消只设置中止标记，写指针中的发布仍需等待其回滚或清理后再删除最终结果
      await waitForPublishQueue(serverId);
      const pointer = await readSnapshotPointer(serverId);
      if (pointer)
        await storePlugin.remove({ path: pointer }).catch((error: unknown) => {
          console.warn(`[android] 快照删除失败 ${pointer}`, error);
        });
      await storePlugin.removePref({ key: `${SNAPSHOT_POINTER_PREFIX}${serverId}` });
    },

    async setActiveServer(serverId) {
      const store = await readStore();
      if (serverId !== null && !store.servers.some((item) => item.id === serverId))
        throw new Error("服务器不存在");
      store.activeServerId = serverId;
      await writeStore(store);
    },

    async testConnection(input, serverId) {
      if (!isStreamingEnabled())
        return { ok: false, error: STREAMING_DISABLED_ERROR, code: "unknown" };
      const normalized = normalizeInput(input);
      let password = normalized.password;
      if (!password && serverId) {
        const store = await readStore();
        password = store.servers.find((item) => item.id === serverId)?.password ?? "";
      }
      const config: StreamingRuntimeConfig = {
        id: serverId ?? `__test__:${crypto.randomUUID()}`,
        name: normalized.name || normalized.url,
        type: normalized.type,
        url: normalized.url,
        username: normalized.username,
        hasPassword: Boolean(password),
        password,
        mediaRevision: 0,
      };
      try {
        const adapter = resolveStreamingAdapter(config.type);
        const pinged = await adapter.ping(config);
        return pinged;
      } catch (error) {
        return {
          ok: false,
          error: streamingErrorMessage(error),
          code: classifyStreamingError(error),
        };
      }
    },

    async connect(serverId): Promise<StreamingConnectResult> {
      try {
        const { server } = await prepareRequest(serverId);
        const config = toRuntimeConfig(server);
        const adapter = resolveStreamingAdapter(server.type);
        const session = sessions.get(serverId);
        const pinged = await adapter.ping({ ...config, ...session });
        if (!pinged.ok) {
          sessions.delete(serverId);
          return {
            ok: false,
            error: pinged.error ?? "连接失败",
            code: (pinged.code ?? "unknown") as StreamingErrorCode,
          };
        }
        const store = await readStore();
        const target = requireServer(store, serverId);
        target.lastConnected = Date.now();
        await writeStore(store);
        return { ok: true, server: toServerView(target) };
      } catch (error) {
        sessions.delete(serverId);
        return {
          ok: false,
          error: streamingErrorMessage(error),
          code: classifyStreamingError(error),
        };
      }
    },

    async disconnect(serverId) {
      sessions.delete(serverId);
      cancelStreamingSync(serverId);
      const store = await readStore();
      const server = store.servers.find((item) => item.id === serverId);
      if (!server) return;
      server.lastConnected = undefined;
      await writeStore(store);
    },

    async getSnapshot(serverId) {
      const store = await readStore();
      const server = requireServer(store, serverId);
      const snapshot = await readSnapshot(server);
      if (!snapshot) return emptySnapshot();
      if (!isStreamingEnabled()) {
        const { songs, albums, artists, playlists } = snapshot;
        return { songs, albums, artists, playlists };
      }
      try {
        const { adapter, config } = await prepareRequest(serverId);
        return {
          songs: await withCovers(adapter, config, snapshot.songs),
          albums: await withCovers(adapter, config, snapshot.albums),
          artists: await withArtists(adapter, config, snapshot.artists),
          playlists: await withCovers(adapter, config, snapshot.playlists),
        };
      } catch (error) {
        // 离线或令牌失效时仍要让界面看到已同步的媒体库，只是封面回退为占位图
        console.warn("[android] 流媒体封面解析失败，返回未本地化的快照", error);
        return {
          songs: snapshot.songs,
          albums: snapshot.albums,
          artists: snapshot.artists,
          playlists: snapshot.playlists,
        };
      }
    },

    async sync(serverId, force) {
      if (!isStreamingEnabled()) return false;
      if (runningSync.has(serverId)) {
        if (!force) return true;
        cancelStreamingSync(serverId);
      }
      // 已同步过的服务器在非强制调用时直接返回，避免界面重复枚举
      if (!force && syncedServers.has(serverId)) return false;
      return runSync(serverId);
    },

    onLibraryUpdated(callback) {
      libraryListeners.add(callback);
      return () => libraryListeners.delete(callback);
    },

    async search(serverId, query): Promise<StreamingSearchResult> {
      const trimmed = query.trim().slice(0, 200);
      if (!trimmed) return { songs: [], albums: [], artists: [] };
      const { adapter, config } = await prepareRequest(serverId);
      if (adapter.search) {
        const result = await adapter.search(config, trimmed);
        return {
          songs: await withCovers(adapter, config, result.songs),
          albums: await withCovers(adapter, config, result.albums),
          artists: await withArtists(adapter, config, result.artists),
        };
      }
      const store = await readStore();
      const snapshot = await readSnapshot(requireServer(store, serverId));
      const needle = trimmed.toLocaleLowerCase();
      const songs = (snapshot?.songs ?? []).filter(
        (track) =>
          track.title.toLocaleLowerCase().includes(needle) ||
          track.artists.some((artist) => artist.name.toLocaleLowerCase().includes(needle)),
      );
      return {
        songs: await withCovers(adapter, config, songs),
        albums: await withCovers(
          adapter,
          config,
          (snapshot?.albums ?? []).filter(
            (album) =>
              album.name.toLocaleLowerCase().includes(needle) ||
              (album.artist ?? "").toLocaleLowerCase().includes(needle),
          ),
        ),
        artists: await withArtists(
          adapter,
          config,
          (snapshot?.artists ?? []).filter((artist) =>
            artist.name.toLocaleLowerCase().includes(needle),
          ),
        ),
      };
    },

    async getAlbumSongs(serverId, albumId) {
      const { adapter, config } = await prepareRequest(serverId);
      return withCovers(adapter, config, await adapter.getAlbumSongs(config, albumId));
    },

    async getPlaylistSongs(serverId, playlistId) {
      const { adapter, config } = await prepareRequest(serverId);
      return withCovers(adapter, config, await adapter.getPlaylistSongs(config, playlistId));
    },

    async getArtistAlbums(serverId, artistId) {
      const { adapter, config } = await prepareRequest(serverId);
      return withCovers(adapter, config, await adapter.getArtistAlbums(config, artistId));
    },

    async getArtistSongs(serverId, artistId) {
      const { adapter, config } = await prepareRequest(serverId);
      return withCovers(adapter, config, await adapter.getArtistSongs(config, artistId));
    },

    async getLyrics(serverId, trackId, hint) {
      const { adapter, config } = await prepareRequest(serverId);
      return adapter.getLyrics(config, trackId, hint);
    },
  };
};

/**
 * 解析 `streaming://` 占位音源
 *
 * 桌面版由主进程解析，Android 交给播放分区在装载前调用本函数；
 * 返回的 headers 需要透传给 ExoPlayer，否则 Jellyfin / Emby 会拒绝直链
 * @param source - `streaming://serverId/originalId[?revision=n]` 占位地址
 * @returns 真实播放地址、请求头与媒体源 ID
 */
export const resolveStreamingPlaybackSource = async (
  source: string,
): Promise<StreamingPlaybackSource> => {
  const parsed = parseStreamingSource(source);
  const { server, adapter, config } = await prepareRequest(parsed.serverId);
  if ((server.mediaRevision ?? 0) !== parsed.serverRevision && parsed.serverRevision > 0)
    throw new Error("流媒体账号或地址已更新，请重新选择歌曲");
  const sessionId = crypto.randomUUID();
  const prepared = await adapter.preparePlayback(config, parsed.trackId, sessionId);
  const headers =
    requiresStreamingToken(server.type) && config.accessToken
      ? buildJellyfinPlaybackHeaders(config)
      : {};
  return { url: prepared.url, headers, mediaSourceId: prepared.mediaSourceId, sessionId };
};

/**
 * 上报流媒体播放事件
 * @param source - `streaming://` 占位地址
 * @param report - 播放事件，trackId 由占位地址决定
 * @returns 无返回值
 */
export const reportStreamingPlayback = async (
  source: string,
  report: Omit<StreamingPlaybackReport, "trackId" | "startedAt">,
): Promise<void> => {
  const parsed = parseStreamingSource(source);
  const { adapter, config } = await prepareRequest(parsed.serverId);
  await adapter.reportPlayback(config, {
    ...report,
    trackId: parsed.trackId,
    // 服务端按“开始播放的时间”判定 scrobble，用当前位置反推比直接取上报时刻更接近真实值
    startedAt: Math.max(0, Date.now() - report.positionMs),
  });
};

/**
 * 创建外部平台 API
 *
 * 网易云由渲染层的 HTTP 插件实现，QQ 音乐与酷狗没有等价移植，调用时返回不支持
 * @returns 音源 API
 */
export const createApisApi = (): Window["api"]["apis"] => createOnlineApisApi();

/**
 * 创建 Android Last.fm 实现
 *
 * Android 未接入 Last.fm 授权与 Scrobble，连接返回失败，喜欢同步明确拒绝
 * @returns Last.fm API
 */
export const createLastfmApi = (): LastfmApi => ({
  /**
   * 返回未授权失败
   * @returns 连接结果为失败
   */
  async connect() {
    return { connected: false, reason: "error" };
  },
  /**
   * 没有可取消的授权流程
   */
  cancelConnect: () => Promise.resolve(),
  /**
   * 没有可断开的授权
   */
  disconnect: () => Promise.resolve(),
  /**
   * 返回未连接状态
   * @returns Last.fm 状态
   */
  async getStatus() {
    return { connected: false, username: "" };
  },
  /**
   * 明确拒绝喜欢同步
   */
  async love() {
    throw new Error("当前平台不支持 Last.fm");
  },
});
