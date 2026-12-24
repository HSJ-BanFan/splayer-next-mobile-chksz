import localforage from "localforage";
import type { PlaybackContext, PlaybackQueueItem, Track } from "@shared/types/player";
import { trackIdentity } from "@/utils/track/identity";

/** 持久化存储实例 */
const db = localforage.createInstance({ name: "splayer", storeName: "queue" });

/** Fisher-Yates 洗牌 */
const shuffleArray = <T>(arr: T[]): T[] => {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};

type PersistedQueueItem = Track | PlaybackQueueItem;

/** 兼容旧版本直接持久化的 Track 队列 */
const restoreQueueItem = (value: PersistedQueueItem): PlaybackQueueItem => {
  if (typeof value.track === "object" && value.track !== null) return value as PlaybackQueueItem;
  return { track: value as Track };
};

/** 只读比较播放上下文，用于区分同曲的不同来源 */
const contextKey = (context?: PlaybackContext): string =>
  context
    ? [context.provider ?? "", context.originId, context.originType, context.originName ?? ""].join(
        "|",
      )
    : "";

/** 队列项内容指纹：曲目身份与播放上下文都一致时两次出现才可互换 */
const entryKey = (item: PlaybackQueueItem): string =>
  `${trackIdentity(item.track)}\u0000${contextKey(item.context)}`;

/** 每个队列项对象的唯一 occurrence 标识，随对象重排复用 */
let nextOccurrenceId = 1;
const occurrenceIds = new WeakMap<PlaybackQueueItem, number>();

/**
 * 读取或分配队列项唯一 occurrence 标识
 * @param item - 队列项
 * @returns 唯一整数标识
 */
const ensureOccurrenceId = (item: PlaybackQueueItem): number => {
  let id = occurrenceIds.get(item);
  if (id === undefined) {
    id = nextOccurrenceId++;
    occurrenceIds.set(item, id);
  }
  return id;
};

const createQueueItem = (track: Track, context?: PlaybackContext): PlaybackQueueItem => {
  const item = context ? { track, context } : { track };
  ensureOccurrenceId(item);
  return item;
};

/**
 * 用新对象替换队列项时沿用原 occurrence 标识
 * @param next - 新队列项
 * @param source - 被替换的原队列项
 * @returns 新队列项
 */
const inheritOccurrenceId = (
  next: PlaybackQueueItem,
  source: PlaybackQueueItem,
): PlaybackQueueItem => {
  const id = occurrenceIds.get(source);
  if (id !== undefined) occurrenceIds.set(next, id);
  else ensureOccurrenceId(next);
  return next;
};

/**
 * 对齐当前队列与洗牌备份的 occurrence 标识，恢复后内容相同的重复项按出现顺序配对
 * @param entries - 当前队列项
 * @param original - 洗牌备份队列项
 */
const alignOccurrences = (
  entries: readonly PlaybackQueueItem[],
  original: readonly PlaybackQueueItem[],
): void => {
  const used = new Set<number>();
  for (const item of original) {
    const id = occurrenceIds.get(item);
    if (id !== undefined) used.add(id);
  }
  const available = new Map<string, number[]>();
  for (const item of entries) {
    const id = ensureOccurrenceId(item);
    if (used.has(id)) continue;
    const key = entryKey(item);
    const list = available.get(key);
    if (list) list.push(id);
    else available.set(key, [id]);
  }
  for (const item of original) {
    if (occurrenceIds.has(item)) continue;
    const id = available.get(entryKey(item))?.shift() ?? nextOccurrenceId++;
    occurrenceIds.set(item, id);
  }
};

/**
 * 在一组队列项中定位与目标项对应的唯一 occurrence
 * 优先 occurrence 标识，其次内容指纹与曲目身份，最后才退回曲目 ID 兼容旧数据
 * @param items - 待查找的队列项数组
 * @param target - 目标队列项
 * @returns 下标，未找到返回 -1
 */
const indexOfOccurrence = (
  items: readonly PlaybackQueueItem[],
  target: PlaybackQueueItem,
): number => {
  const id = occurrenceIds.get(target);
  if (id !== undefined) {
    const byOccurrence = items.findIndex((item) => occurrenceIds.get(item) === id);
    if (byOccurrence !== -1) return byOccurrence;
  }
  const key = entryKey(target);
  const byEntry = items.findIndex((item) => entryKey(item) === key);
  if (byEntry !== -1) return byEntry;
  const identity = trackIdentity(target.track);
  const byTrack = items.findIndex((item) => trackIdentity(item.track) === identity);
  if (byTrack !== -1) return byTrack;
  return items.findIndex((item) => item.track.id === target.track.id);
};

/** 当前播放队列项 */
export const queueEntries = shallowRef<PlaybackQueueItem[]>([]);

/** 供界面和音源预载消费的纯曲目列表 */
export const queue = computed<Track[]>(() => queueEntries.value.map((item) => item.track));

/** 原始队列顺序备份 */
export const originalQueue = shallowRef<PlaybackQueueItem[] | null>(null);

/** 队列中的歌曲总数 */
export const queueLength = computed(() => queue.value.length);

/** 心动模式：当前队列是否每首都已播放过至少一次 */
export const allPlayedOnce = computed(
  () => queueEntries.value.length > 0 && queueEntries.value.every((item) => item.playedOnce),
);

/** 队列结构代次：替换 / 清空 / 恢复时递增，供异步续推丢弃过期结果 */
export const queueGeneration = ref(0);

/** 心动模式进入前的播放队列快照 */
export interface PreviousQueueState {
  list: PlaybackQueueItem[];
  index: number;
}

/** 内存中的心动模式原队列，持久化副本用于跨重启恢复 */
export const previousQueue = shallowRef<PreviousQueueState | null>(null);

/** 清理心动模式原队列的内存与持久化快照 */
export const clearPreviousQueue = (): void => {
  previousQueue.value = null;
  void db.removeItem?.("previousPlayList")?.catch(console.error);
};

/**
 * 保存心动模式进入前的播放队列
 * @param playIndex - 进入前的播放位置
 */
export const savePreviousQueue = (playIndex: number): void => {
  const state: PreviousQueueState = {
    list: queueEntries.value.map((item) => ({ ...item })),
    index: Math.max(0, playIndex),
  };
  previousQueue.value = state;
  db.setItem("previousPlayList", toRaw(state)).catch(console.error);
};

/**
 * 恢复心动模式进入前的播放队列
 * @returns 进入前的播放位置；没有快照时返回 null
 */
export const restorePreviousQueue = async (): Promise<number | null> => {
  const generation = queueGeneration.value;
  let state = previousQueue.value;
  if (!state) {
    try {
      const stored = await db.getItem<{ list?: PersistedQueueItem[]; index?: number }>(
        "previousPlayList",
      );
      if (stored?.list) {
        state = {
          list: stored.list.map(restoreQueueItem),
          index: stored.index ?? 0,
        };
      }
    } catch (error) {
      console.error("[queue] 恢复心动模式原队列失败:", error);
    }
  }
  if (queueGeneration.value !== generation) return null;
  clearPreviousQueue();
  if (!state) return null;
  queueEntries.value = state.list.map((item) => {
    const restored = restoreQueueItem(item);
    ensureOccurrenceId(restored);
    return restored;
  });
  originalQueue.value = null;
  queueGeneration.value++;
  save();
  return Math.max(0, state.index);
};

/**
 * 标记队列项已播放过至少一次
 * @param index - 队列位置
 */
export const markPlayedOnce = (index: number): void => {
  const item = queueEntries.value[index];
  if (!item || item.playedOnce) return;
  const next = [...queueEntries.value];
  next[index] = inheritOccurrenceId({ ...item, playedOnce: true }, item);
  queueEntries.value = next;
  save();
};

/** 队列持久化键 */
type PersistKey = "playList" | "originalPlayList";

/** 全部持久化键 */
const PERSIST_ALL: readonly PersistKey[] = ["playList", "originalPlayList"];

/** 合并写入延迟，连续改动只落盘一次 */
const PERSIST_DEBOUNCE_MS = 300;

/** 待落盘的键 */
const dirty: Record<PersistKey, boolean> = { playList: false, originalPlayList: false };

let persistTimer: ReturnType<typeof setTimeout> | null = null;

/** 立即把待落盘的键写入存储 */
const flushPersist = (): void => {
  persistTimer = null;
  if (dirty.playList) {
    dirty.playList = false;
    db.setItem("playList", toRaw(queueEntries.value)).catch(console.error);
  }
  if (dirty.originalPlayList) {
    dirty.originalPlayList = false;
    db.setItem("originalPlayList", toRaw(originalQueue.value)).catch(console.error);
  }
};

/**
 * 标记需要持久化的键并合并延迟写入
 * 每次写入都要结构化克隆整个队列，在操作内同步写入会阻塞主线程的同一帧
 * @param keys - 本次发生变化的持久化键
 */
const save = (keys: readonly PersistKey[] = PERSIST_ALL): void => {
  for (const key of keys) dirty[key] = true;
  if (persistTimer === null) persistTimer = setTimeout(flushPersist, PERSIST_DEBOUNCE_MS);
};

/**
 * 当前发生变化的持久化键，未洗牌时原始队列不变，无需重复写入
 * @returns 需要落盘的持久化键
 */
const changedKeys = (): readonly PersistKey[] => (originalQueue.value ? PERSIST_ALL : ["playList"]);

/** 页面被关闭或进入后台时立即落盘，避免未到期的队列改动丢失 */
window.addEventListener("pagehide", flushPersist);

/** 恢复播放列表数据 */
export const restoreQueue = async (): Promise<void> => {
  try {
    const [list, original] = await Promise.all([
      db.getItem<PersistedQueueItem[]>("playList"),
      db.getItem<PersistedQueueItem[] | null>("originalPlayList"),
    ]);
    if (!list?.length) return;
    queueEntries.value = list.map(restoreQueueItem);
    originalQueue.value = original?.map(restoreQueueItem) ?? null;
    if (originalQueue.value) alignOccurrences(queueEntries.value, originalQueue.value);
  } catch (e) {
    console.error("[queue] 恢复持久化数据失败:", e);
  }
};

/**
 * 替换整个队列，清除洗牌备份
 * @param items - 新的歌曲列表
 * @param context - 队列中曲目共用的播放来源上下文
 */
export const setQueue = (items: readonly Track[], context?: PlaybackContext): void => {
  queueGeneration.value++;
  queueEntries.value = items.map((track) => createQueueItem(track, context));
  originalQueue.value = null;
  save();
};

/**
 * 在指定位置插入一首歌，同时同步到 originalQueue
 * @param item - 要插入的歌曲
 * @param index - 插入位置（该位置原有元素后移）
 * @param context - 播放来源上下文
 */
export const insertToQueue = (item: Track, index: number, context?: PlaybackContext): void => {
  const entry = createQueueItem(item, context);
  const safeIndex = Math.max(0, Math.min(index, queueEntries.value.length));
  const next = [...queueEntries.value];
  next.splice(safeIndex, 0, entry);
  queueEntries.value = next;
  if (originalQueue.value) {
    originalQueue.value = [...originalQueue.value, entry];
  }
  save(changedKeys());
};

/**
 * 在指定位置批量插入曲目，一次性切片与持久化（避免逐首插入的 O(n²) 与多次落盘）
 * @param items - 要插入的歌曲
 * @param index - 插入位置（该位置原有元素后移）
 * @param context - 播放来源上下文
 */
export const insertManyToQueue = (
  items: Track[],
  index: number,
  context?: PlaybackContext,
): void => {
  if (items.length === 0) return;
  const entries = items.map((track) => createQueueItem(track, context));
  const list = queueEntries.value;
  const safeIndex = Math.max(0, Math.min(index, list.length));
  queueEntries.value = [...list.slice(0, safeIndex), ...entries, ...list.slice(safeIndex)];
  if (originalQueue.value) {
    originalQueue.value = [...originalQueue.value, ...entries];
  }
  save(changedKeys());
};

/**
 * 按稳定曲目身份替换队列中的曲目数据（标签编辑后同步显示）
 *
 * 同 id 的跨源曲目或 CUE 分轨不能互相覆盖；相同身份的重复 occurrence 保留各自上下文一起更新
 * @param updates - 更新后的 Track 列表
 */
export const updateQueueTracks = (updates: readonly Track[]): void => {
  if (updates.length === 0) return;
  const byIdentity = new Map(updates.map((item) => [trackIdentity(item), item]));
  const replace = (item: PlaybackQueueItem): PlaybackQueueItem => {
    const track = byIdentity.get(trackIdentity(item.track));
    if (!track) return item;
    return inheritOccurrenceId({ ...item, track }, item);
  };
  const nextEntries = queueEntries.value.map(replace);
  const currentOriginal = originalQueue.value;
  const nextOriginal = currentOriginal?.map(replace) ?? null;
  const changedEntries = nextEntries.some((item, index) => item !== queueEntries.value[index]);
  const changedOriginal =
    currentOriginal !== null &&
    nextOriginal!.some((item, index) => item !== currentOriginal[index]);
  if (!changedEntries && !changedOriginal) return;
  queueEntries.value = nextEntries;
  if (currentOriginal) originalQueue.value = nextOriginal;
  save(changedKeys());
};

/**
 * 更新队列项的曲目和播放上下文
 * @param index - 队列索引
 * @param track - 曲目
 * @param context - 播放来源上下文
 */
export const updateQueueItem = (index: number, track: Track, context?: PlaybackContext): void => {
  if (index < 0 || index >= queueEntries.value.length) return;
  const previous = queueEntries.value[index];
  const replacement = inheritOccurrenceId(createQueueItem(track, context), previous);
  const next = [...queueEntries.value];
  next[index] = replacement;
  queueEntries.value = next;
  if (originalQueue.value) {
    const origIdx = indexOfOccurrence(originalQueue.value, previous);
    if (origIdx !== -1) {
      const nextOriginal = [...originalQueue.value];
      nextOriginal[origIdx] = replacement;
      originalQueue.value = nextOriginal;
    }
  }
  save(changedKeys());
};

/**
 * 清理未在播的更多推荐，当前推荐曲转为普通队列项并继续播放
 * @param playIndex - 当前播放位置
 * @returns 调整后的播放位置、当前曲是否被移除、移除数量
 */
export const removeMoreRcmdTracks = (
  playIndex: number,
): { index: number; currentRemoved: boolean; removed: number } => {
  const list = queueEntries.value;
  const current = list[playIndex];
  const retained = current?.track.moreRcmd
    ? inheritOccurrenceId({ ...current, track: { ...current.track, moreRcmd: false } }, current)
    : current;
  const next = list.flatMap((item, index) =>
    index === playIndex ? [retained!] : item.track.moreRcmd ? [] : [item],
  );
  const removed = list.length - next.length;
  const index = next.length === 0 ? -1 : current ? next.indexOf(retained!) : 0;
  if (removed === 0 && retained === current) {
    return { index, currentRemoved: false, removed };
  }
  queueEntries.value = next;
  originalQueue.value =
    originalQueue.value?.flatMap((item) =>
      current && indexOfOccurrence([item], current) !== -1
        ? [inheritOccurrenceId({ ...item, track: { ...item.track, moreRcmd: false } }, item)]
        : item.track.moreRcmd
          ? []
          : [item],
    ) ?? null;
  queueGeneration.value++;
  save();
  return { index, currentRemoved: false, removed };
};

/**
 * 移除指定服务器的全部流媒体歌曲
 * @param serverId - 服务器 ID
 */
export const removeServerTracks = (serverId: string): void => {
  const belongsToServer = (track: Track): boolean =>
    track.source === "streaming" && track.serverId === serverId;
  const next = queueEntries.value.filter((item) => !belongsToServer(item.track));
  const nextOriginal = originalQueue.value?.filter((item) => !belongsToServer(item.track)) ?? null;
  if (
    next.length === queueEntries.value.length &&
    nextOriginal?.length === originalQueue.value?.length
  ) {
    return;
  }
  queueEntries.value = next;
  originalQueue.value = nextOriginal;
  save();
};

/**
 * 移除指定位置的歌曲，同时从 originalQueue 中移除同一个 occurrence
 * @param index - 要移除的位置，越界时静默忽略
 */
export const removeFromQueue = (index: number): void => {
  if (index < 0 || index >= queueEntries.value.length) return;
  const removed = queueEntries.value[index];
  const next = [...queueEntries.value];
  next.splice(index, 1);
  queueEntries.value = next;
  let originalChanged = false;
  if (originalQueue.value) {
    const origIdx = indexOfOccurrence(originalQueue.value, removed);
    if (origIdx !== -1) {
      const nextOrig = [...originalQueue.value];
      nextOrig.splice(origIdx, 1);
      originalQueue.value = nextOrig;
      originalChanged = true;
    }
  }
  save(originalChanged ? PERSIST_ALL : ["playList"]);
};

/**
 * 将歌曲从一个位置移动到另一个位置
 * @param fromIndex - 原位置
 * @param toIndex - 目标位置
 */
export const moveInQueue = (fromIndex: number, toIndex: number): void => {
  if (fromIndex === toIndex) return;
  if (fromIndex < 0 || fromIndex >= queueEntries.value.length) return;
  if (toIndex < 0 || toIndex >= queueEntries.value.length) return;
  const next = [...queueEntries.value];
  const [item] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, item);
  queueEntries.value = next;
  save(["playList"]);
};

/**
 * 清空队列和洗牌备份
 */
export const clearQueue = (): void => {
  queueGeneration.value++;
  queueEntries.value = [];
  originalQueue.value = null;
  save();
};

/**
 * 洗牌：备份当前顺序到 originalQueue（仅首次），将 keepIndex 处的歌曲置于首位，其余随机打乱
 * @param keepIndex - 保持在首位的歌曲索引（通常是当前正在播放的歌）
 */
export const shuffleQueue = (keepIndex: number): void => {
  const currentQueue = queueEntries.value;
  if (currentQueue.length <= 1) return;
  const safeIndex = keepIndex >= 0 && keepIndex < currentQueue.length ? keepIndex : 0;
  // 仅首次洗牌时备份，避免重新洗牌时覆盖原始顺序
  const backupCreated = !originalQueue.value;
  if (backupCreated) {
    for (const item of currentQueue) ensureOccurrenceId(item);
    originalQueue.value = [...currentQueue];
  } else {
    alignOccurrences(currentQueue, originalQueue.value!);
  }
  const keepTrack = currentQueue[safeIndex];
  const rest = currentQueue.filter((_, index) => index !== safeIndex);
  shuffleArray(rest);
  queueEntries.value = [keepTrack, ...rest];
  save(backupCreated ? PERSIST_ALL : ["playList"]);
};

/**
 * 取消洗牌：用 originalQueue 恢复队列顺序，清除备份
 * @param currentTrackId - 当前播放歌曲的 ID，用于旧调用方与旧数据回退定位
 * @param currentIndex - 当前播放项在洗牌队列中的下标，用于区分重复歌曲的 occurrence
 * @returns 该歌曲在原始队列中的新索引（供调用方更新播放位置）
 */
export const unshuffleQueue = (currentTrackId: string, currentIndex?: number): number => {
  if (!originalQueue.value) return 0;
  const currentEntries = queueEntries.value;
  const current =
    currentIndex !== undefined && currentIndex >= 0 && currentIndex < currentEntries.length
      ? currentEntries[currentIndex]
      : currentEntries.find((item) => item.track.id === currentTrackId);
  const occurrence = current ? occurrenceIds.get(current) : undefined;
  queueEntries.value = [...originalQueue.value];
  originalQueue.value = null;
  save();
  let idx =
    occurrence !== undefined
      ? queueEntries.value.findIndex((item) => occurrenceIds.get(item) === occurrence)
      : -1;
  if (idx === -1 && current) {
    const key = entryKey(current);
    idx = queueEntries.value.findIndex((item) => entryKey(item) === key);
  }
  if (idx === -1) idx = queueEntries.value.findIndex((item) => item.track.id === currentTrackId);
  return idx !== -1 ? idx : 0;
};

/**
 * 根据索引获取 Track
 * @param index - 队列索引
 * @returns 对应的 Track，越界时返回 null
 */
export const getTrack = (index: number): Track | null => {
  return getQueueItem(index)?.track ?? null;
};

/**
 * 根据索引获取队列项
 * @param index - 队列索引
 * @returns 队列项，越界时返回 null
 */
export const getQueueItem = (index: number): PlaybackQueueItem | null => {
  return index >= 0 && index < queueEntries.value.length ? queueEntries.value[index] : null;
};

/**
 * 根据 ID 查找 Track 在队列中的索引
 * @param trackId - 歌曲 ID
 * @returns 索引位置，未找到返回 -1
 */
export const findTrackIndex = (trackId: string): number => {
  return queueEntries.value.findIndex((item) => item.track.id === trackId);
};

/**
 * 按曲目身份与播放上下文定位同一队列项，供插入去重区分不同来源的重复 occurrence
 * @param track - 目标曲目
 * @param context - 播放来源上下文
 * @returns 首个完全匹配的下标，未找到返回 -1
 */
export const findTrackOccurrenceIndex = (track: Track, context?: PlaybackContext): number => {
  const identity = trackIdentity(track);
  const key = contextKey(context);
  return queueEntries.value.findIndex(
    (item) => trackIdentity(item.track) === identity && contextKey(item.context) === key,
  );
};
