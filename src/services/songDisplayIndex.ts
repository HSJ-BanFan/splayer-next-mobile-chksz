import { reactive } from "vue";
import type { Track, TrackSource } from "@shared/types/player";
import type {
  SongDetailResolution,
  SongDisplay,
  SongDisplayPatch,
} from "@shared/types/songDisplay";
import { buildSongDisplay } from "@shared/utils/songDisplay";

/** 展示元数据索引的总条目上限 */
export const SONG_DISPLAY_INDEX_LIMIT = 300;

/** 失败后的首次退避时长（毫秒） */
export const SONG_DISPLAY_RETRY_BASE_MS = 30_000;

/** 失败后的最大退避时长（毫秒） */
export const SONG_DISPLAY_RETRY_MAX_MS = 10 * 60_000;

/** 可异步补全的在线来源 */
const ONLINE_SOURCES: ReadonlySet<TrackSource> = new Set<TrackSource>([
  "netease",
  "qqmusic",
  "kugou",
  "kuwo",
  "migu",
]);

/** 歌曲展示补全请求 */
export interface SongDisplayDetailRequest {
  source: TrackSource;
  id: string;
  /** 专辑详情缺少名称时使用的兜底名称 */
  name?: string;
}

/** 按歌曲或专辑拉取展示补丁的适配器 */
export type SongDisplayDetailFetcher = (
  request: SongDisplayDetailRequest,
) => Promise<SongDetailResolution>;

/** 展示索引可注入的数据源 */
export interface SongDisplayLoaders {
  song?: SongDisplayDetailFetcher;
  album?: SongDisplayDetailFetcher;
}

/** 展示索引创建选项 */
export interface SongDisplayIndexOptions {
  loaders?: SongDisplayLoaders;
  /** 当前时间，测试用于推进失败退避 */
  now?: () => number;
  /** 索引总条目上限，测试可缩小以验证淘汰 */
  maxEntries?: number;
}

/** 补全条目的生命周期状态 */
type DetailStatus = "loading" | "ready" | "failed";

/** 单条补全记录 */
interface DetailEntry {
  patch: SongDisplayPatch;
  status: DetailStatus;
  failures: number;
  retryAt: number;
  token: number;
}

/** 在途请求记录 */
interface InFlightRequest {
  token: number;
  promise: Promise<void>;
}

/** 进行补全所需的歌曲身份字段 */
export type SongDisplaySongIdentity = Pick<Track, "id" | "source"> &
  Partial<Pick<Track, "serverId" | "serverRevision" | "plugin">>;

/** 进行补全所需的专辑身份字段 */
export type SongDisplayAlbumIdentity = Pick<Track, "source"> &
  Partial<Pick<Track, "serverId" | "serverRevision" | "album">>;

/**
 * 生成歌曲级展示缓存键，流媒体还包含服务器与修订代次
 * @param track - 目标曲目
 * @returns 来源隔离后的歌曲缓存键
 */
export const songDisplayKey = (track: SongDisplaySongIdentity): string => {
  const base = `${track.source}:${track.id}`;
  if (track.source === "streaming") {
    return `${base}@${track.serverId ?? ""}:${track.serverRevision ?? 0}`;
  }
  if (track.source === "plugin") {
    return `${base}@${track.plugin?.pluginId ?? ""}:${track.plugin?.source ?? ""}`;
  }
  return base;
};

/**
 * 生成专辑级展示缓存键，与歌曲缓存命名空间隔离
 * @param track - 目标曲目
 * @returns 带专辑命名空间且来源隔离的缓存键，缺少专辑 ID 时为空串
 */
export const albumDisplayKey = (track: SongDisplayAlbumIdentity): string => {
  const albumId = track.album?.id?.trim();
  if (!albumId) return "";
  const base = `album:${track.source}:${albumId}`;
  if (track.source === "streaming") {
    const serverId = track.album?.serverId ?? track.serverId ?? "";
    return `${base}@${serverId}:${track.serverRevision ?? 0}`;
  }
  return base;
};

/**
 * 合并专辑与歌曲详情补丁，歌曲级字段优先
 * @param albumPatch - 专辑详情补丁
 * @param songPatch - 歌曲详情补丁
 * @returns 合并后的补丁，两层都缺失时为 undefined
 */
const mergePatches = (
  albumPatch?: SongDisplayPatch,
  songPatch?: SongDisplayPatch,
): SongDisplayPatch | undefined => {
  if (!albumPatch && !songPatch) return undefined;
  const merged: SongDisplayPatch = { ...albumPatch, ...songPatch };
  if (albumPatch?.album || songPatch?.album) {
    merged.album = mergeDefined(albumPatch?.album, songPatch?.album);
  }
  return merged;
};

/**
 * 合并专辑字段并跳过空值，避免详情中缺省的属性抹掉已有封面或年份
 * @param base - 已有专辑信息
 * @param override - 高优先级补丁专辑
 * @returns 合并后的专辑对象
 */
const mergeDefined = <T extends object>(base: T | undefined, override: T | undefined): T => {
  const result: Record<string, unknown> = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(override ?? {})) {
    if (value !== undefined) result[key] = value;
  }
  return result as T;
};

/** 响应式展示元数据索引 */
export interface SongDisplayIndex {
  /** 同步读取当前曲目的展示模型，并在索引命中时刷新 LRU */
  getDisplay: (track: Track | null | undefined, variant?: "thumbnail" | "original") => SongDisplay;
  /** 当缺失字段时异步补全歌曲与专辑信息，永不 reject */
  ensure: (track: Track | null | undefined, force?: boolean) => Promise<void>;
  /** 忽略缓存与退避，重新拉取当前曲目的展示信息 */
  refresh: (track: Track | null | undefined) => Promise<void>;
  /** 查询歌曲或专辑详情是否正在加载 */
  isLoading: (track: Track | null | undefined, kind?: "song" | "album") => boolean;
  /** 查询当前曲目是否有等待重试的失败补全 */
  hasFailure: (track: Track | null | undefined) => boolean;
  /** 当前缓存条目总数 */
  size: () => number;
}

/**
 * 创建独立的展示元数据索引，便于测试隔离
 * @param options - 数据源与测试时钟等选项
 * @returns 展示元数据索引
 */
export const createSongDisplayIndex = (options: SongDisplayIndexOptions = {}): SongDisplayIndex => {
  const loaders = options.loaders ?? {};
  const now = options.now ?? Date.now;
  const maxEntries = Math.max(1, options.maxEntries ?? SONG_DISPLAY_INDEX_LIMIT);

  const songEntries = reactive(new Map<string, DetailEntry>());
  const albumEntries = reactive(new Map<string, DetailEntry>());
  const inFlight = new Map<string, InFlightRequest>();
  const accessOrder = new Map<string, number>();
  let accessTick = 0;
  let requestSequence = 0;

  /**
   * 记录一次缓存访问，驱动 LRU 淘汰
   * @param orderKey - 带命名空间的缓存键
   */
  const touch = (orderKey: string): void => {
    accessOrder.set(orderKey, ++accessTick);
  };

  /**
   * 在新增缓存条目前淘汰最久未访问的条目
   * 在途请求完成后会通过 token 校验发现自己已被淘汰，不会覆盖新条目
   */
  const evictIfNeeded = (): void => {
    while (songEntries.size + albumEntries.size >= maxEntries) {
      let oldestKey = "";
      let oldestTick = Number.POSITIVE_INFINITY;
      for (const [orderKey, tick] of accessOrder) {
        if (tick < oldestTick) {
          oldestKey = orderKey;
          oldestTick = tick;
        }
      }
      if (!oldestKey) return;
      accessOrder.delete(oldestKey);
      const separator = oldestKey.indexOf(":");
      const kind = oldestKey.slice(0, separator);
      const key = oldestKey.slice(separator + 1);
      if (kind === "song") songEntries.delete(key);
      else albumEntries.delete(key);
    }
  };

  /**
   * 执行单次详情请求，只把结果写入仍是同一代次 token 的条目
   * @param kind - 歌曲或专辑命名空间
   * @param key - 对应缓存键
   * @param token - 本次请求代次
   * @param loader - 数据源适配器
   * @param request - 请求参数
   */
  const runRequest = async (
    kind: "song" | "album",
    key: string,
    token: number,
    loader: SongDisplayDetailFetcher,
    request: SongDisplayDetailRequest,
  ): Promise<void> => {
    const entries = kind === "song" ? songEntries : albumEntries;
    let result: SongDetailResolution | undefined;
    try {
      result = await loader(request);
    } catch {
      result = undefined;
    }
    const current = entries.get(key);
    if (!current || current.token !== token) return;
    if (result && !result.failed && result.patch) {
      current.patch = result.patch;
      current.status = "ready";
      current.failures = 0;
      current.retryAt = 0;
    } else {
      current.failures += 1;
      current.status = "failed";
      const delay = Math.min(
        SONG_DISPLAY_RETRY_MAX_MS,
        SONG_DISPLAY_RETRY_BASE_MS * 2 ** (current.failures - 1),
      );
      current.retryAt = now() + delay;
    }
    touch(`${kind}:${key}`);
  };

  /**
   * 补全某一命名空间的详情，负责并发去重、失败退避与代次保护
   * @param kind - 歌曲或专辑命名空间
   * @param key - 对应缓存键
   * @param loader - 数据源适配器
   * @param request - 请求参数
   * @param force - 是否忽略已有成功缓存与失败退避
   * @returns 本次或已在途请求的完成 Promise
   */
  const ensureDetail = (
    kind: "song" | "album",
    key: string,
    loader: SongDisplayDetailFetcher,
    request: SongDisplayDetailRequest,
    force: boolean,
  ): Promise<void> => {
    if (!key) return Promise.resolve();
    const entries = kind === "song" ? songEntries : albumEntries;
    const orderKey = `${kind}:${key}`;
    const existing = entries.get(key);
    if (existing) {
      touch(orderKey);
      if (existing.status === "loading") {
        const flight = inFlight.get(orderKey);
        if (flight && flight.token === existing.token) return flight.promise;
      } else if (!force) {
        if (existing.status === "ready") return Promise.resolve();
        if (now() < existing.retryAt) return Promise.resolve();
      }
    } else {
      evictIfNeeded();
    }

    const token = ++requestSequence;
    let entry: DetailEntry;
    if (existing) {
      existing.token = token;
      existing.status = "loading";
      entry = existing;
    } else {
      entry = { patch: {}, status: "loading", failures: 0, retryAt: 0, token };
      entries.set(key, entry);
      touch(orderKey);
    }

    const promise = runRequest(kind, key, token, loader, request)
      .catch(() => undefined)
      .finally(() => {
        const flight = inFlight.get(orderKey);
        if (flight && flight.token === token) inFlight.delete(orderKey);
      });
    inFlight.set(orderKey, { token, promise });
    return promise;
  };

  /**
   * 判断曲目是否缺少评分或分面，需要歌曲详情
   * @param track - 当前曲目
   * @returns 是否需要拉取歌曲详情
   */
  const needsSongDetail = (track: Track): boolean => {
    const display = buildSongDisplay(track, undefined, "thumbnail");
    return !display.rating || display.facets.length === 0;
  };

  /**
   * 判断曲目是否缺少专辑封面，需要专辑详情补齐候选
   * @param track - 当前曲目
   * @returns 是否需要拉取专辑详情
   */
  const needsAlbumDetail = (track: Track): boolean => {
    const album = track.album;
    if (!album?.id || !albumDisplayKey(track)) return false;
    return !album.cover && !album.coverOriginal;
  };

  /**
   * 按当前曲目缺失字段触发所需补全
   * @param track - 当前曲目
   * @param force - 是否强制刷新已有缓存
   * @returns 所有被触发补全完成的 Promise，永不 reject
   */
  const ensure = (track: Track | null | undefined, force = false): Promise<void> => {
    if (!track || !ONLINE_SOURCES.has(track.source)) return Promise.resolve();
    const tasks: Promise<void>[] = [];
    if (loaders.song && needsSongDetail(track)) {
      tasks.push(
        ensureDetail(
          "song",
          songDisplayKey(track),
          loaders.song,
          { source: track.source, id: track.id },
          force,
        ),
      );
    }
    if (loaders.album && needsAlbumDetail(track)) {
      const album = track.album;
      if (album) {
        tasks.push(
          ensureDetail(
            "album",
            albumDisplayKey(track),
            loaders.album,
            { source: track.source, id: album.id ?? "", name: album.name },
            force,
          ),
        );
      }
    }
    return tasks.length > 0 ? Promise.all(tasks).then(() => undefined) : Promise.resolve();
  };

  /**
   * 读取歌曲与专辑补丁并派生统一展示模型
   * @param track - 当前曲目，允许为空
   * @param variant - 展示尺寸
   * @returns 共享展示模型，缺失字段由共享函数给出占位
   */
  const getDisplay: SongDisplayIndex["getDisplay"] = (track, variant = "thumbnail") => {
    if (!track) return buildSongDisplay(undefined, undefined, variant);
    const songKey = songDisplayKey(track);
    const songEntry = songEntries.get(songKey);
    if (songEntry) touch(`song:${songKey}`);
    const albumKey = albumDisplayKey(track);
    const albumEntry = albumKey ? albumEntries.get(albumKey) : undefined;
    if (albumEntry) touch(`album:${albumKey}`);
    const patch = mergePatches(albumEntry?.patch, songEntry?.patch);
    const resolvedPatch = patch?.album
      ? { ...patch, album: mergeDefined(track.album, patch.album) }
      : patch;
    return buildSongDisplay(track, resolvedPatch, variant);
  };

  /**
   * 查询指定曲目是否有在途详情请求
   * @param track - 当前曲目
   * @param kind - 限定的命名空间，缺省表示任一
   * @returns 是否正在加载
   */
  const isLoading: SongDisplayIndex["isLoading"] = (track, kind) => {
    if (!track) return false;
    if (kind !== "album" && songEntries.get(songDisplayKey(track))?.status === "loading") {
      return true;
    }
    if (kind !== "song") {
      const albumKey = albumDisplayKey(track);
      if (albumKey && albumEntries.get(albumKey)?.status === "loading") return true;
    }
    return false;
  };

  /**
   * 判断当前曲目的歌曲或专辑补全是否处于失败状态
   * @param track - 当前曲目
   * @returns 是否存在失败缓存，手动刷新可忽略退避立即重试
   */
  const hasFailure: SongDisplayIndex["hasFailure"] = (track) => {
    if (!track) return false;
    if (songEntries.get(songDisplayKey(track))?.status === "failed") return true;
    const albumKey = albumDisplayKey(track);
    return Boolean(albumKey && albumEntries.get(albumKey)?.status === "failed");
  };

  return {
    getDisplay,
    ensure,
    refresh: (track) => ensure(track, true),
    isLoading,
    hasFailure,
    size: () => songEntries.size + albumEntries.size,
  };
};
