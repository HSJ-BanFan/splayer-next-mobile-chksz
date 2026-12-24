/**
 * 私人 FM
 */

import type { Track } from "@shared/types/player";
import type { PersonalFmOptions } from "@shared/types/platform/netease";
import { fetchPersonalFm, submitFmTrash } from "@/apis/recommend/netease";
import { useStatusStore } from "@/stores/status";
import { trackIdentity } from "@/utils/track/identity";

/** 剩余曲目不足此数时后台续推，FM 单次返回约 3 首 */
const FM_PREFETCH_AHEAD = 1;

let pool: Track[] = [];
/** 池或选项代次，旧请求返回时据此丢弃过期响应 */
let poolGeneration = 0;
/** 续推在途请求，同一代次并发复用 */
let fetching: { generation: number; promise: Promise<void> } | null = null;

/** 清空曲目池并推进代次，使旧请求的迟到响应失效 */
const resetPool = (): void => {
  pool = [];
  poolGeneration += 1;
};

/** 当前 FM 曲目；池空返回 null */
export const current = (): Track | null => pool[0] ?? null;

/** 池是否非空 */
export const hasTracks = (): boolean => pool.length > 0;

/**
 * 拉一批新曲目追加到池末
 * @returns 本代次续推完成时兑现的 promise
 */
const fetchMore = (): Promise<void> => {
  const generation = poolGeneration;
  if (fetching?.generation === generation) return fetching.promise;
  const request: { generation: number; promise: Promise<void> } = {
    generation,
    promise: Promise.resolve(),
  };
  fetching = request;
  request.promise = (async () => {
    try {
      const more = await fetchPersonalFm(useStatusStore().fmOptions);
      // 请求期间池被重新开始或切换选项时，旧响应不能污染新池
      if (generation !== poolGeneration) return;
      const seen = new Set(pool.map((track) => trackIdentity(track)));
      const fresh = more.filter((track) => !seen.has(trackIdentity(track)));
      if (fresh.length > 0) pool = [...pool, ...fresh];
    } catch (error) {
      if (generation === poolGeneration) console.error("[fm] 拉取失败:", error);
    } finally {
      if (fetching === request) fetching = null;
    }
  })();
  return request.promise;
};

/** 剩余曲目临近阈值时后台续推 */
const maybeFetch = (): void => {
  if (pool.length <= FM_PREFETCH_AHEAD) void fetchMore();
};

/** 弹出队头并保证剩余至少一首，无可用曲目返回 null */
const advance = async (): Promise<Track | null> => {
  const generation = poolGeneration;
  pool = pool.slice(1);
  maybeFetch();
  if (pool.length === 0) {
    await fetchMore();
    if (generation !== poolGeneration) return null;
    if (pool.length === 0) return null;
  }
  if (generation !== poolGeneration) return null;
  return current();
};

/**
 * 启动私人 FM 播放
 * @param options - 可选的 FM 模式与场景选项
 * @returns 首曲 Track 实例，无可用曲目时返回 null
 */
export const start = async (options?: PersonalFmOptions): Promise<Track | null> => {
  const status = useStatusStore();
  const currentOptions = status.fmOptions ?? { mode: "DEFAULT" };
  if (options) {
    const isDifferentMode =
      options.mode !== currentOptions.mode || options.submode !== currentOptions.submode;
    if (isDifferentMode) {
      status.fmOptions = { ...options };
      resetPool();
    }
  }
  const generation = poolGeneration;
  if (pool.length === 0) await fetchMore();
  if (generation !== poolGeneration) return null;
  return current();
};

/**
 * 推进到下一首
 * @returns 下一首 Track 实例，池空时返回 null
 */
export const next = (): Promise<Track | null> => advance();

/**
 * 减少推荐并切到下一首
 * @param playedSec - 当前曲目已播放秒数，作为算法反馈
 * @returns 下一首 Track 实例，池空时返回 null
 */
export const dislikeCurrent = async (playedSec?: number): Promise<Track | null> => {
  const track = current();
  if (!track) return null;
  // API 失败不阻塞推进
  void submitFmTrash(track.id, playedSec).catch((error) =>
    console.error("[fm] 减少推荐失败:", error),
  );
  const generation = poolGeneration;
  const next = await advance();
  return generation === poolGeneration ? next : null;
};
