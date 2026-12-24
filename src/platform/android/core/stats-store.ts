import type { Artist, Track } from "@shared/types/player";
import type {
  DailyPlayStats,
  FavoriteEventInput,
  HourlyPlayStats,
  PlayEventInput,
  PlayStatsSummary,
  TopAlbum,
  TopArtist,
  TopTrack,
} from "@shared/types/stats";
import { storePlugin } from "../plugins/store";
import { writeJsonFile } from "./json-file";
import { dataPath } from "./paths";

/** 统计文件相对数据根目录的路径 */
const STATS_FILE = "stats.json";
/** 落盘防抖毫秒，播放结束是低频事件，但仍合并连续写入 */
const SAVE_DEBOUNCE_MS = 1000;
/** 保留的播放记录条数上限，超出后丢弃最旧的记录 */
const PLAY_WINDOW = 2000;
/** 保留的收藏记录条数上限 */
const FAVORITE_WINDOW = 1000;
/** 读取失败后的最大尝试次数，避免持续损坏时无限重试 */
const MAX_LOAD_ATTEMPTS = 5;

/** 单条播放记录 */
interface PlayRecord {
  /** 播放当时的曲目快照 */
  track: Track;
  /** 开始播放时间戳 */
  startedAt: number;
  /** 实际收听毫秒 */
  listenedMs: number;
}

/** 单条收藏变更记录 */
interface FavoriteRecord {
  /** 操作当时的曲目快照 */
  track: Track;
  /** 操作时间戳 */
  at: number;
  /** 操作类型 */
  action: "add" | "remove";
}

/** 落盘的统计结构 */
interface StatsFile {
  /** 结构版本号 */
  version: 1;
  /** 累计计数器，不受记录窗口淘汰影响 */
  totals: { playCount: number; listenedMs: number };
  /** 播放记录窗口 */
  plays: PlayRecord[];
  /** 收藏记录窗口 */
  favorites: FavoriteRecord[];
}

/** 装载状态，readonly 表示已确认无法安全覆盖原文件 */
type LoadStatus = "idle" | "loading" | "ready" | "readonly";

/** 内存中的统计状态，仅在成功读取后设置 */
let state: StatsFile | null = null;
/** 装载中的 Promise，避免并发首读重复解析 */
let loading: Promise<StatsFile> | null = null;
/** 落盘防抖句柄 */
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** 进行中的播放会话快照，只并入读取结果，不落盘 */
let livePlay: PlayRecord | null = null;
/** 统计文件装载状态 */
let status: LoadStatus = "idle";
/** 连续失败的装载次数，达到上限后保持只读 */
let loadAttempts = 0;

/**
 * 空统计结构
 * @returns 初始状态
 */
const emptyState = (): StatsFile => ({
  version: 1,
  totals: { playCount: 0, listenedMs: 0 },
  plays: [],
  favorites: [],
});

/** 尚未并入已落盘状态的待记统计，成功恢复读取后一次性合并 */
let pending: StatsFile = emptyState();

/**
 * 判断值是否为普通对象
 * @param value - 待检查的值
 * @returns 是否为普通对象
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 判断值是否为有限数字
 * @param value - 待检查的值
 * @returns 是否为有限数字
 */
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * 判断曲目快照是否可参与统计聚合
 * @param value - 待检查的值
 * @returns 是否为可用的曲目快照
 */
const isTrackSnapshot = (value: unknown): value is Track =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.source === "string" &&
  Array.isArray(value.artists);

/**
 * 判断单条播放记录是否完整
 * @param value - 待检查的值
 * @returns 是否为播放记录
 */
const isPlayRecord = (value: unknown): value is PlayRecord =>
  isRecord(value) &&
  isTrackSnapshot(value.track) &&
  isFiniteNumber(value.startedAt) &&
  isFiniteNumber(value.listenedMs);

/**
 * 判断单条收藏记录是否完整
 * @param value - 待检查的值
 * @returns 是否为收藏记录
 */
const isFavoriteRecord = (value: unknown): value is FavoriteRecord =>
  isRecord(value) &&
  isTrackSnapshot(value.track) &&
  isFiniteNumber(value.at) &&
  (value.action === "add" || value.action === "remove");

/**
 * 判断统计文件结构是否可用
 * @param value - 解析后的文件内容
 * @returns 是否符合当前版本结构
 */
const isStatsFile = (value: unknown): value is StatsFile => {
  if (!isRecord(value) || value.version !== 1) return false;
  const { totals, plays, favorites } = value;
  return (
    isRecord(totals) &&
    isFiniteNumber(totals.playCount) &&
    isFiniteNumber(totals.listenedMs) &&
    Array.isArray(plays) &&
    plays.every(isPlayRecord) &&
    Array.isArray(favorites) &&
    favorites.every(isFavoriteRecord)
  );
};

/**
 * 将一条播放记录计入统计
 * @param target - 目标统计状态
 * @param record - 播放记录
 */
const applyPlay = (target: StatsFile, record: PlayRecord): void => {
  target.totals.playCount += 1;
  target.totals.listenedMs += record.listenedMs;
  target.plays.push(record);
  if (target.plays.length > PLAY_WINDOW) {
    target.plays.splice(0, target.plays.length - PLAY_WINDOW);
  }
};

/**
 * 将一条收藏记录计入统计
 * @param target - 目标统计状态
 * @param record - 收藏记录
 */
const applyFavorite = (target: StatsFile, record: FavoriteRecord): void => {
  target.favorites.push(record);
  if (target.favorites.length > FAVORITE_WINDOW) {
    target.favorites.splice(0, target.favorites.length - FAVORITE_WINDOW);
  }
};

/**
 * 将待记统计合并进成功读取的状态，合并后清空避免重复计入
 * @param target - 成功读取的统计状态
 * @returns 是否合并了待记统计
 */
const mergePending = (target: StatsFile): boolean => {
  if (pending.totals.playCount === 0 && pending.favorites.length === 0) return false;
  target.totals.playCount += pending.totals.playCount;
  target.totals.listenedMs += pending.totals.listenedMs;
  target.plays.push(...pending.plays);
  if (target.plays.length > PLAY_WINDOW) {
    target.plays.splice(0, target.plays.length - PLAY_WINDOW);
  }
  target.favorites.push(...pending.favorites);
  if (target.favorites.length > FAVORITE_WINDOW) {
    target.favorites.splice(0, target.favorites.length - FAVORITE_WINDOW);
  }
  pending = emptyState();
  return true;
};

/** 统计文件读取结果，retryable 区分瞬态错误与确认无效 */
type StatsReadResult = { ok: true; state: StatsFile } | { ok: false; retryable: boolean };

/**
 * 读取统计文件，缺失时允许创建，失败时禁止覆盖原文件
 * @param path - 统计文件完整路径
 * @returns 读取结果，瞬态错误或可能半写的 JSON 标记为可重试
 */
const readStats = async (path: string): Promise<StatsReadResult> => {
  let exists: boolean;
  try {
    ({ exists } = await storePlugin.exists({ path }));
  } catch (error) {
    console.warn("[android] 读取统计文件状态失败，已停止写入以保留原文件", error);
    return { ok: false, retryable: true };
  }
  if (!exists) return { ok: true, state: emptyState() };
  let text: string;
  try {
    ({ text } = await storePlugin.readText({ path }));
  } catch (error) {
    console.warn("[android] 读取统计文件失败，已停止写入以保留原文件", error);
    return { ok: false, retryable: true };
  }
  let stored: unknown;
  try {
    stored = JSON.parse(text);
  } catch (error) {
    console.warn("[android] 统计文件损坏，已停止写入以保留原文件", error);
    return { ok: false, retryable: true };
  }
  if (!isStatsFile(stored)) {
    console.warn("[android] 统计文件结构无效，已停止写入以保留原文件");
    return { ok: false, retryable: false };
  }
  return { ok: true, state: stored };
};

/**
 * 立即落盘
 */
const flush = (): void => {
  if (!state || status !== "ready") return;
  const snapshot = state;
  void dataPath(STATS_FILE).then((path) => writeJsonFile(path, snapshot));
};

/**
 * 安排一次防抖落盘
 */
const scheduleSave = (): void => {
  if (status !== "ready" || !state) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flush();
  }, SAVE_DEBOUNCE_MS);
};

/**
 * 装载统计文件，瞬态失败时允许后续读取或记录触发有界重试
 * @returns 统计状态，未成功装载或确认只读时为空状态
 */
const load = async (): Promise<StatsFile> => {
  if (status === "ready" && state) return state;
  if (status === "readonly") return emptyState();
  if (!loading) {
    status = "loading";
    const run = async (): Promise<StatsFile> => {
      try {
        const path = await dataPath(STATS_FILE);
        const result = await readStats(path);
        if (result.ok) {
          const merged = mergePending(result.state);
          state = result.state;
          status = "ready";
          loadAttempts = 0;
          if (merged) scheduleSave();
          return state;
        }
        loadAttempts += 1;
        status = !result.retryable || loadAttempts >= MAX_LOAD_ATTEMPTS ? "readonly" : "idle";
        return emptyState();
      } catch (error) {
        console.warn("[android] 读取统计文件失败，已停止写入以保留原文件", error);
        loadAttempts += 1;
        status = loadAttempts >= MAX_LOAD_ATTEMPTS ? "readonly" : "idle";
        return emptyState();
      }
    };
    loading = run().finally(() => {
      loading = null;
    });
  }
  return loading;
};

// 页面被系统回收前尽量把未落盘的记录写出去
window.addEventListener("pagehide", () => {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  flush();
});

/**
 * 更新进行中的播放会话
 *
 * 播放会话要等结算才写入统计，进行中的一首借这份快照出现在读取结果里，因此刚播的歌不会显示为 0
 * @param record - 会话快照，null 表示当前没有进行中的播放
 */
export const setLivePlay = (record: PlayEventInput | null): void => {
  livePlay = record
    ? { track: record.track, startedAt: record.startedAt, listenedMs: record.listenedMs }
    : null;
};

/**
 * 取参与聚合的播放记录，含进行中的会话
 * @param current - 已装载的统计状态
 * @returns 已落盘记录加上进行中的会话
 */
const playsOf = (current: StatsFile): PlayRecord[] =>
  livePlay ? [...current.plays, livePlay] : current.plays;

/**
 * 生成曲目聚合键
 * @param track - 曲目
 * @returns 曲目唯一键
 */
const trackKey = (track: Track): string => `${track.source}:${track.serverId ?? ""}:${track.id}`;

/**
 * 取本地时区某天零点
 * @param ms - 任意时间戳
 * @returns 当天零点的毫秒值
 */
const startOfDay = (ms: number): number => {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

/**
 * 取本地时区本周一零点
 * @param ms - 任意时间戳
 * @returns 本周一零点的毫秒值
 */
const startOfWeek = (ms: number): number => {
  const date = new Date(startOfDay(ms));
  const offset = (date.getDay() + 6) % 7;
  date.setDate(date.getDate() - offset);
  return date.getTime();
};

/**
 * 生成 YYYY-MM-DD 本地日期键
 * @param ms - 任意时间戳
 * @returns 日期键
 */
const dayKey = (ms: number): string => {
  const date = new Date(ms);
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
};

/**
 * 按曲目聚合播放次数
 * @param plays - 播放记录
 * @returns 键到曲目、次数与最后播放时间的映射
 */
const groupByTrack = (
  plays: PlayRecord[],
): Map<string, { track: Track; count: number; at: number }> => {
  const groups = new Map<string, { track: Track; count: number; at: number }>();
  for (const play of plays) {
    const key = trackKey(play.track);
    const current = groups.get(key);
    if (current) {
      current.count += 1;
      current.at = Math.max(current.at, play.startedAt);
    } else {
      groups.set(key, { track: play.track, count: 1, at: play.startedAt });
    }
  }
  return groups;
};

/**
 * 分组合并函数，按名称归并并保留代表曲目
 * @param entries - 聚合后的曲目条目
 * @param nameOf - 从曲目取分组名称，返回 null 表示不参与分组
 * @returns 名称到次数与代表曲目的映射
 */
const groupByName = (
  entries: { track: Track; count: number }[],
  nameOf: (track: Track) => string | null,
): Map<string, { track: Track; count: number }> => {
  const groups = new Map<string, { track: Track; count: number }>();
  for (const entry of entries) {
    const name = nameOf(entry.track);
    if (!name) continue;
    const current = groups.get(name);
    if (current) current.count += entry.count;
    else groups.set(name, { track: entry.track, count: entry.count });
  }
  return groups;
};

/**
 * 记录一次播放
 * @param event - 播放事件
 */
export const recordPlay = (event: PlayEventInput): void => {
  const record: PlayRecord = {
    track: event.track,
    startedAt: event.startedAt,
    listenedMs: event.listenedMs,
  };
  if (status === "ready" && state) {
    applyPlay(state, record);
    scheduleSave();
    return;
  }
  applyPlay(pending, record);
  void load();
};

/**
 * 记录一次收藏变更
 * @param event - 收藏事件
 */
export const recordFavorite = (event: FavoriteEventInput): void => {
  const record: FavoriteRecord = { track: event.track, at: Date.now(), action: event.action };
  if (status === "ready" && state) {
    applyFavorite(state, record);
    scheduleSave();
    return;
  }
  applyFavorite(pending, record);
  void load();
};

/**
 * 取播放统计汇总
 * @returns 汇总数据
 */
export const getStatsSummary = async (): Promise<PlayStatsSummary> => {
  const current = await load();
  const plays = playsOf(current);
  const now = Date.now();
  const todayStart = startOfDay(now);
  const weekStart = startOfWeek(now);
  const lastWeekStart = startOfWeek(weekStart - 1);
  let todayListenedMs = 0;
  let weekListenedMs = 0;
  let lastWeekListenedMs = 0;
  let weekPlayCount = 0;
  const days = new Set<string>();
  for (const play of plays) {
    days.add(dayKey(play.startedAt));
    if (play.startedAt >= todayStart) todayListenedMs += play.listenedMs;
    if (play.startedAt >= weekStart) {
      weekListenedMs += play.listenedMs;
      weekPlayCount += 1;
    } else if (play.startedAt >= lastWeekStart) {
      lastWeekListenedMs += play.listenedMs;
    }
  }
  let streakDays = 0;
  const cursor = new Date(todayStart);
  while (days.has(dayKey(cursor.getTime()))) {
    streakDays += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  const weekFavoriteAdds = current.favorites.filter(
    (favorite) => favorite.action === "add" && favorite.at >= weekStart,
  ).length;
  return {
    todayListenedMs,
    weekListenedMs,
    lastWeekListenedMs,
    totalListenedMs: current.totals.listenedMs + (livePlay?.listenedMs ?? 0),
    weekPlayCount,
    totalPlayCount: current.totals.playCount + (livePlay ? 1 : 0),
    weekFavoriteAdds,
    streakDays,
  };
};

/**
 * 取最常播放的曲目
 * @param limit - 条数上限
 * @returns 按次数倒序的曲目
 */
export const getTopTracks = async (limit: number): Promise<TopTrack[]> => {
  const current = await load();
  return [...groupByTrack(playsOf(current)).values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map((entry) => ({ track: entry.track, playCount: entry.count }));
};

/**
 * 取最近播放的曲目
 * @param limit - 条数上限
 * @returns 按最后播放时间倒序去重的曲目
 */
export const getRecentTracks = async (limit: number): Promise<Track[]> => {
  const current = await load();
  return [...groupByTrack(playsOf(current)).values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
    .map((entry) => entry.track);
};

/**
 * 取最近若干天的每日播放次数
 * @param days - 天数，含今天
 * @returns 按日期升序的统计
 */
export const getPlayHistoryDaily = async (days: number): Promise<DailyPlayStats[]> => {
  const current = await load();
  const counts = new Map<string, number>();
  for (const play of playsOf(current)) {
    const key = dayKey(play.startedAt);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const result: DailyPlayStats[] = [];
  const cursor = new Date(startOfDay(Date.now()));
  cursor.setDate(cursor.getDate() - Math.max(0, days - 1));
  for (let i = 0; i < days; i++) {
    const key = dayKey(cursor.getTime());
    result.push({ day: key, playCount: counts.get(key) ?? 0 });
    cursor.setDate(cursor.getDate() + 1);
  }
  return result;
};

/**
 * 取各小时的累计播放次数
 * @returns 24 条按小时排列的统计
 */
export const getPlayHistoryHourly = async (): Promise<HourlyPlayStats[]> => {
  const current = await load();
  const counts = new Array<number>(24).fill(0);
  for (const play of playsOf(current)) {
    const hour = new Date(play.startedAt).getHours();
    counts[hour] += 1;
  }
  return counts.map((playCount, hour) => ({ hour, playCount }));
};

/**
 * 取最常播放的专辑
 * @param limit - 条数上限
 * @returns 按次数倒序的专辑
 */
export const getTopAlbums = async (limit: number): Promise<TopAlbum[]> => {
  const current = await load();
  const entries = [...groupByTrack(playsOf(current)).values()];
  return [...groupByName(entries, (track) => track.album?.name ?? null).values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map((entry) => ({ track: entry.track, playCount: entry.count }));
};

/**
 * 取最常播放的歌手
 * @param limit - 条数上限
 * @returns 按次数倒序的歌手
 */
export const getTopArtists = async (limit: number): Promise<TopArtist[]> => {
  const current = await load();
  const entries = [...groupByTrack(playsOf(current)).values()];
  return [...groupByName(entries, (track) => track.artists[0]?.name ?? null).values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map((entry) => {
      const artist: Artist = entry.track.artists[0] ?? { name: "未知歌手" };
      return { artist, track: entry.track, playCount: entry.count };
    });
};
