import type {
  LegacyPlaylistRecord,
  PlaylistApi,
  PlaylistCreateInput,
  PlaylistDetail,
  PlaylistSummary,
  PlaylistUpdateInput,
} from "@shared/types/playlist";
import { resolveTrackCover } from "@shared/utils/track";
import { dataFilePath, readDataJson, writeDataJson } from "./dataStore";
import { ensureLoaded, fingerprint, hasTrack, tracksByIds } from "./libraryIndex";

/** 歌单文件结构，落盘为 playlists.json */
interface PlaylistFile {
  /** 结构版本 */
  version: number;
  /** 歌单列表 */
  items: StoredPlaylist[];
}

/** 落盘的单条歌单，曲目只存 id */
interface StoredPlaylist {
  id: string;
  title: string;
  description?: string;
  cover?: string;
  trackIds: string[];
  createTime: number;
  updateTime: number;
}

/** 歌单文件版本 */
const FILE_VERSION = 1;

/** 本地歌单 id 前缀 */
const ID_PREFIX = "pl_";

let items: StoredPlaylist[] | null = null;
let loading: Promise<void> | null = null;
let mutationQueue: Promise<void> = Promise.resolve();

/**
 * 串行执行歌单变更，前一项落盘结束或失败后才启动下一项
 * @param task - 待执行的变更任务
 * @returns 变更任务结果
 */
const enqueueMutation = <T>(task: () => Promise<T>): Promise<T> => {
  const result = mutationQueue.then(task);
  // 消化前一项的失败，确保队列继续处理后续变更
  mutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
};

/** 判断文件中的条目是否可用 */
const isStoredPlaylist = (value: unknown): value is StoredPlaylist => {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<StoredPlaylist>;
  return (
    typeof record.id === "string" &&
    typeof record.title === "string" &&
    Array.isArray(record.trackIds)
  );
};

/**
 * 生成歌单 id，优先使用 WebView 提供的 uuid
 * @returns 形如 pl_<uuid> 的 id
 */
const createId = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? `${ID_PREFIX}${crypto.randomUUID()}`
    : `${ID_PREFIX}${fingerprint(`${Date.now()}-${Math.random()}`)}`;

/** 把落盘结构转成列表项 */
const toSummary = (item: StoredPlaylist): PlaylistSummary => ({
  id: item.id,
  type: "local",
  title: item.title,
  description: item.description,
  cover: item.cover,
  trackCount: item.trackIds.length,
  createTime: item.createTime,
  updateTime: item.updateTime,
});

/**
 * 追加曲目时同步歌单封面，与桌面回填首个有封面的曲目一致
 * @param item - 歌单
 * @param incoming - 新加入的曲目 id
 */
const backfillCover = async (item: StoredPlaylist, incoming: string[]): Promise<void> => {
  if (item.cover || !incoming.length) return;
  const [first] = await tracksByIds(incoming);
  const cover = first ? resolveTrackCover(first) : undefined;
  if (cover) item.cover = cover;
};

/**
 * 写盘成功后再提交内存快照，避免落盘失败时内存与磁盘分叉
 * @param nextItems - 待落盘的完整歌单列表
 */
const commit = async (nextItems: StoredPlaylist[]): Promise<void> => {
  const payload: PlaylistFile = { version: FILE_VERSION, items: nextItems };
  await writeDataJson(await dataFilePath("playlists.json"), payload);
  items = nextItems;
};

/** 裁掉已不在曲库中的曲目 id，避免计数虚高 */
const pruneUnavailable = async (): Promise<void> => {
  if (!items?.length) return;
  let dirty = false;
  const nextItems = items.map((item) => {
    const kept = item.trackIds.filter((trackId) => hasTrack(trackId));
    if (kept.length === item.trackIds.length) return item;
    dirty = true;
    return { ...item, trackIds: kept };
  });
  if (dirty) await commit(nextItems);
};

/** 从磁盘加载歌单 */
const loadPlaylists = async (): Promise<void> => {
  const file = await readDataJson<PlaylistFile>(await dataFilePath("playlists.json"));
  items = file && Array.isArray(file.items) ? file.items.filter(isStoredPlaylist) : [];
  try {
    await ensureLoaded();
    await pruneUnavailable();
  } catch (error) {
    // 保留磁盘旧状态，下次访问重新加载而不是带着未落盘的裁剪结果继续使用
    items = null;
    throw error;
  }
};

/**
 * 保证歌单已加载
 * @returns 歌单列表
 */
const ensurePlaylists = async (): Promise<StoredPlaylist[]> => {
  if (items) return items;
  if (!loading) {
    loading = loadPlaylists().finally(() => {
      loading = null;
    });
  }
  await loading;
  return items ?? [];
};

/** 按 id 查找歌单 */
const findPlaylist = (id: string): StoredPlaylist | undefined =>
  (items ?? []).find((item) => item.id === id);

/**
 * 创建歌单 API
 * 歌单以 JSON 形式存放在数据目录，曲目只保存 id，读取时按索引还原
 * @returns 歌单 API 实现
 */
export const createPlaylistApi = (): PlaylistApi => ({
  list: async () => {
    const all = await ensurePlaylists();
    return [...all]
      .sort((left, right) => right.createTime - left.createTime || left.id.localeCompare(right.id))
      .map(toSummary);
  },
  get: async (id: string): Promise<PlaylistDetail | null> => {
    await ensurePlaylists();
    const item = findPlaylist(id);
    if (!item) return null;
    const tracks = await tracksByIds(item.trackIds);
    return { ...toSummary(item), tracks };
  },
  create: (input: PlaylistCreateInput): Promise<PlaylistSummary> =>
    enqueueMutation(async () => {
      await ensurePlaylists();
      const title = input.title.trim();
      if (!title) throw new Error("PLAYLIST_TITLE_REQUIRED");
      const now = Date.now();
      const item: StoredPlaylist = {
        id: createId(),
        title,
        description: input.description,
        trackIds: [],
        createTime: now,
        updateTime: now,
      };
      await commit([...(items ?? []), item]);
      return toSummary(item);
    }),
  update: (id: string, input: PlaylistUpdateInput): Promise<PlaylistSummary | null> =>
    enqueueMutation(async () => {
      await ensurePlaylists();
      const item = findPlaylist(id);
      if (!item) return null;
      const nextItem: StoredPlaylist = { ...item };
      if (input.title !== undefined) {
        const title = input.title.trim();
        if (!title) throw new Error("PLAYLIST_TITLE_REQUIRED");
        nextItem.title = title;
      }
      if (input.description !== undefined) {
        nextItem.description = input.description || undefined;
      }
      if (input.cover !== undefined) nextItem.cover = input.cover || undefined;
      nextItem.updateTime = Date.now();
      await commit((items ?? []).map((current) => (current === item ? nextItem : current)));
      return toSummary(nextItem);
    }),
  remove: (id: string): Promise<void> =>
    enqueueMutation(async () => {
      await ensurePlaylists();
      await commit((items ?? []).filter((item) => item.id !== id));
    }),
  addTracks: (id: string, trackIds: string[]): Promise<number> =>
    enqueueMutation(async () => {
      await ensurePlaylists();
      const item = findPlaylist(id);
      if (!item) return 0;
      const known = new Set(item.trackIds);
      const incoming: string[] = [];
      for (const trackId of trackIds) {
        if (!known.has(trackId) && hasTrack(trackId)) {
          known.add(trackId);
          incoming.push(trackId);
        }
      }
      if (!incoming.length) return 0;
      // 新歌置于队首，对应桌面把现有 position 整体后移的做法
      const nextItem: StoredPlaylist = {
        ...item,
        trackIds: [...incoming, ...item.trackIds],
        updateTime: Date.now(),
      };
      await backfillCover(nextItem, incoming);
      await commit((items ?? []).map((current) => (current === item ? nextItem : current)));
      return incoming.length;
    }),
  removeTracks: (id: string, trackIds: string[]): Promise<number> =>
    enqueueMutation(async () => {
      await ensurePlaylists();
      const item = findPlaylist(id);
      if (!item) return 0;
      const dropped = new Set(trackIds);
      const before = item.trackIds.length;
      const trackIdsLeft = item.trackIds.filter((trackId) => !dropped.has(trackId));
      const removed = before - trackIdsLeft.length;
      if (!removed) return 0;
      const nextItem: StoredPlaylist = {
        ...item,
        trackIds: trackIdsLeft,
        cover: trackIdsLeft.length ? item.cover : undefined,
        updateTime: Date.now(),
      };
      await commit((items ?? []).map((current) => (current === item ? nextItem : current)));
      return removed;
    }),
  importLegacy: (records: LegacyPlaylistRecord[]): Promise<void> =>
    enqueueMutation(async () => {
      await ensurePlaylists();
      const now = Date.now();
      const nextItems = [...(items ?? [])];
      const knownIds = new Set(nextItems.map((item) => item.id));
      for (const record of records) {
        if (!record?.id || !record.title?.trim()) continue;
        if (knownIds.has(record.id)) continue;
        const trackIds: string[] = [];
        for (const trackId of record.trackIds ?? []) {
          if (hasTrack(trackId) && !trackIds.includes(trackId)) trackIds.push(trackId);
        }
        nextItems.push({
          id: record.id,
          title: record.title.trim(),
          description: record.description,
          cover: record.cover,
          trackIds,
          createTime: record.createTime ?? now,
          updateTime: record.updateTime ?? now,
        });
        knownIds.add(record.id);
      }
      await commit(nextItems);
    }),
  clear: (): Promise<void> =>
    enqueueMutation(async () => {
      await ensurePlaylists();
      await commit([]);
    }),
});
