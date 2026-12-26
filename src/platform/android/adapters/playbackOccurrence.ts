/**
 * 原生播放窗口里的队列项身份注册表
 *
 * 同一首歌可以在队列里出现多次，track.id 不能区分这些位置；这里给每个队列下标分配
 * 独立的 mediaId，根曲目沿用装载 token，其余位置使用带序号的 occurrence key，
 * 队列结构变化时保留当前播放项并重建其余身份，避免把旧位置误认成新队列里的同 id 曲目
 */

/** occurrence key 前缀 */
const OCCURRENCE_PREFIX = "occ:";

/** 生成 key 的本地序号，保证同一毫秒内多次重建也不撞号 */
let keySerial = 0;

/** 当前原生正在播放的 mediaId */
let activeKey = "";

/** 上一次生成 key 时的队列曲目身份序列 */
let identities: string[] = [];

/** 与队列下标一一对应的原生 mediaId */
let keys: string[] = [];

/** mediaId 到当前队列下标的映射 */
let indexByKey = new Map<string, number>();

/**
 * 生成带序号的 occurrence key
 * @param index - 队列下标
 * @returns 原生 mediaId
 */
const createOccurrenceKey = (index: number): string => {
  keySerial += 1;
  return `${OCCURRENCE_PREFIX}${Date.now().toString(36)}-${keySerial.toString(36)}:${index}`;
};

/**
 * 按给定锚点重建整个队列的播放身份
 * @param nextIdentities - 队列曲目身份序列
 * @param anchorIndex - 锚点下标，无效时为 -1
 * @param anchorMediaId - 锚点原生 mediaId
 */
const rebuild = (
  nextIdentities: readonly string[],
  anchorIndex: number,
  anchorMediaId: string,
): void => {
  identities = [...nextIdentities];
  keys = identities.map((_, index) =>
    index === anchorIndex && anchorMediaId ? anchorMediaId : createOccurrenceKey(index),
  );
  indexByKey = new Map(keys.map((key, index) => [key, index]));
  activeKey = anchorMediaId;
};

/**
 * 装载新曲目时初始化播放身份，根曲目占用的队列下标沿用装载 token
 * @param token - 原生装载 token
 * @param rootIndex - 根曲目在队列中的下标
 * @param nextIdentities - 队列曲目身份序列
 */
export const beginPlaybackOccurrence = (
  token: string,
  rootIndex: number,
  nextIdentities: readonly string[],
): void => {
  const validRoot = rootIndex >= 0 && rootIndex < nextIdentities.length;
  rebuild(nextIdentities, validRoot ? rootIndex : -1, token);
};

/**
 * 接管原生仍在播放的会话时，按原生当前 mediaId 恢复下标映射
 * @param anchorMediaId - 原生当前曲目的 mediaId
 * @param anchorIndex - 映射到队列的准确下标
 * @param nextIdentities - 队列曲目身份序列
 */
export const adoptPlaybackOccurrence = (
  anchorMediaId: string,
  anchorIndex: number,
  nextIdentities: readonly string[],
  bindings: readonly PlaybackOccurrenceBinding[] = [],
): void => {
  const validAnchor = anchorIndex >= 0 && anchorIndex < nextIdentities.length;
  const boundByIndex = new Map<number, string>();
  for (const binding of bindings) {
    if (binding.index >= 0 && binding.index < nextIdentities.length && binding.mediaId) {
      boundByIndex.set(binding.index, binding.mediaId);
    }
  }
  identities = [...nextIdentities];
  keys = identities.map((_, index) => {
    if (validAnchor && index === anchorIndex) return anchorMediaId;
    return boundByIndex.get(index) ?? createOccurrenceKey(index);
  });
  indexByKey = new Map(keys.map((key, index) => [key, index]));
  activeKey = anchorMediaId;
};

/** 指定队列下标与原生 mediaId 的绑定关系 */
export interface PlaybackOccurrenceBinding {
  /** 队列下标 */
  index: number;
  /** 原生 mediaId */
  mediaId: string;
}

/**
 * 在队尾追加原生后台新增曲目后扩展播放身份映射
 *
 * 已有位置在曲目身份未变时保留原 mediaId，追加位置优先绑定原生 delta 的 mediaId，
 * 保证恢复前台后原生当前媒体项能映射回 Pinia 队列的准确下标
 * @param nextIdentities - 追加后的完整队列曲目身份序列
 * @param bindings - 新追加位置与原生 mediaId 的绑定关系
 * @returns 映射是否发生变化
 */
export const extendPlaybackOccurrenceQueue = (
  nextIdentities: readonly string[],
  bindings: readonly PlaybackOccurrenceBinding[],
): boolean => {
  const boundByIndex = new Map<number, string>();
  for (const binding of bindings) {
    if (binding.index >= 0 && binding.index < nextIdentities.length && binding.mediaId) {
      boundByIndex.set(binding.index, binding.mediaId);
    }
  }
  const wasEmpty = identities.length === 0 && keys.length === 0 && !activeKey;
  if (wasEmpty) {
    identities = [...nextIdentities];
    keys = identities.map((_, index) => boundByIndex.get(index) ?? createOccurrenceKey(index));
    indexByKey = new Map(keys.map((key, index) => [key, index]));
    return keys.length > 0;
  }
  const oldIdentities = identities;
  const oldKeys = keys;
  const oldLength = oldKeys.length;
  const nextKeys = nextIdentities.map((identity, index) => {
    const bound = boundByIndex.get(index);
    if (bound) return bound;
    if (index < oldLength && oldIdentities[index] === identity && oldKeys[index]) {
      return oldKeys[index];
    }
    return createOccurrenceKey(index);
  });
  const changed =
    nextKeys.length !== oldKeys.length || nextKeys.some((key, index) => key !== oldKeys[index]);
  identities = [...nextIdentities];
  keys = nextKeys;
  indexByKey = new Map(keys.map((key, index) => [key, index]));
  return changed;
};

/**
 * 清空播放身份，停止或失败后旧 occurrence key 不再有效
 */
export const resetPlaybackOccurrence = (): void => {
  keySerial += 1;
  activeKey = "";
  identities = [];
  keys = [];
  indexByKey = new Map();
};

/**
 * 记录原生刚推进到的 mediaId，不重建已有映射
 * @param mediaId - 原生当前曲目的 mediaId
 */
export const setPlaybackOccurrenceAnchor = (mediaId: string): void => {
  activeKey = mediaId;
};

/**
 * 取当前原生播放项的 mediaId
 * @returns 当前 mediaId，未播放时为空串
 */
export const getPlaybackOccurrenceAnchor = (): string => activeKey;

/**
 * 队列结构变化后同步播放身份
 *
 * 只有曲目身份序列变化才重建 key；元数据更新不改身份也不刷新原生窗口。
 * 重建时把当前原生播放项固定在新的队列下标，其余位置换发新 key
 * @param nextIdentities - 当前队列曲目身份序列
 * @param currentIndex - 原生当前曲目对应的队列下标
 * @returns 是否发生了结构变化并重建了 key
 */
export const syncPlaybackOccurrenceQueue = (
  nextIdentities: readonly string[],
  currentIndex: number,
): boolean => {
  if (identities.length === 0 && keys.length === 0 && !activeKey) return false;
  const unchanged =
    identities.length === nextIdentities.length &&
    identities.every((identity, index) => identity === nextIdentities[index]);
  if (unchanged) return false;
  if (nextIdentities.length === 0) {
    resetPlaybackOccurrence();
    return true;
  }
  const anchor = activeKey;
  const anchorIndex =
    anchor && currentIndex >= 0 && currentIndex < nextIdentities.length ? currentIndex : -1;
  rebuild(nextIdentities, anchorIndex, anchor);
  return true;
};

/**
 * 取队列下标当前对应的原生 mediaId
 * @param index - 队列下标
 * @returns 原生 mediaId，下标无效时为空串
 */
export const getPlaybackOccurrenceKey = (index: number): string => keys[index] ?? "";

/**
 * 按原生 mediaId 反查其当前队列下标
 * @param mediaId - 原生 mediaId
 * @returns 队列下标，无法映射时为 -1
 */
export const resolvePlaybackOccurrence = (mediaId: string | undefined): number =>
  mediaId ? (indexByKey.get(mediaId) ?? -1) : -1;

/**
 * 从 occurrence key 里读出它生成时的队列下标，供渲染层重建后恢复映射
 * @param mediaId - 原生 mediaId
 * @returns 队列下标，不是 occurrence key 或无法解析时为 -1
 */
export const parsePlaybackOccurrenceIndex = (mediaId: string | undefined): number => {
  if (!mediaId || !mediaId.startsWith(OCCURRENCE_PREFIX)) return -1;
  const separator = mediaId.lastIndexOf(":");
  if (separator < OCCURRENCE_PREFIX.length) return -1;
  const index = Number(mediaId.slice(separator + 1));
  return Number.isInteger(index) && index >= 0 ? index : -1;
};

/**
 * 测试与调试用快照
 * @returns 当前队列身份序列与对应的原生 mediaId 序列
 */
export const getPlaybackOccurrenceSnapshot = (): {
  identities: readonly string[];
  keys: readonly string[];
  activeKey: string;
} => ({
  identities: identities.slice(),
  keys: keys.slice(),
  activeKey,
});

/** 原生当前媒体项的位置线索 */
export interface PlaybackQueueLocation {
  /** 原生媒体项 id，即队列里的播放身份 */
  mediaId?: string;
  /** 原生回传的队列下标 */
  queueIndex?: number;
  /** 曲目 id，仅用于校验，不能单独定位重复曲目 */
  trackId?: string;
}

/**
 * 把原生媒体项映射到当前队列里的准确下标
 *
 * 当前注册表里的 mediaId 映射优先，旧位置换发身份后其下标线索一并作废；
 * 只有注册表尚未建立时才用原生队列下标、occurrence key 记录的下标或唯一的曲目 id 回退，
 * 重复曲目出现多个同 id 候选时无法确定位置，直接判为未知
 * @param list - 当前队列
 * @param location - 原生回传的媒体项身份与位置线索
 * @returns 队列下标，无法确认时为 -1
 */
export const resolvePlaybackQueueIndex = (
  list: readonly { id: string }[],
  location: PlaybackQueueLocation,
): number => {
  const { mediaId, queueIndex: hint, trackId } = location;
  const valid = (index: number): boolean =>
    index >= 0 && index < list.length && (!trackId || list[index].id === trackId);
  const mapped = resolvePlaybackOccurrence(mediaId);
  if (mapped >= 0) return valid(mapped) ? mapped : -1;
  // 身份表已建立却不认识这个 key，说明它属于被重建替换掉的旧位置，不能再按旧下标复用
  if (keys.length > 0) return -1;
  if (typeof hint === "number" && valid(hint)) return hint;
  const parsed = parsePlaybackOccurrenceIndex(mediaId);
  if (parsed >= 0) return valid(parsed) ? parsed : -1;
  if (!mediaId) return -1;
  const hits = list
    .map((item, index) => (item.id === mediaId ? index : -1))
    .filter((index) => index >= 0);
  // 旧版原生把媒体项 id 当曲目 id：重复曲目时不能猜首个
  return hits.length === 1 && valid(hits[0]) ? hits[0] : -1;
};
