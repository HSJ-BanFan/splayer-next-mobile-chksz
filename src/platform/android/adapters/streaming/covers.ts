import { Capacitor } from "@capacitor/core";
import { httpPlugin } from "../../plugins/http";
import { storePlugin } from "../../plugins/store";

/** 封面缓存目录，位于应用缓存根目录下，由原生插件创建 */
const COVER_DIR = "streaming-covers";
/**
 * 内存缓存上限，需容纳启动快照同时补齐的歌曲、专辑、歌单与歌手封面
 * 补齐会连续写入多个列表，上限低于同时存活的地址数会立即删掉刚返回的本地文件
 */
const MAX_COVER_CACHE = 2048;
/** 单次返回最多补齐的封面数量，避免大媒体库一次性下载过多图片 */
const MAX_COVERS_PER_VIEW = 300;
/** 并发下载数，避免同时打开过多连接 */
const COVER_CONCURRENCY = 6;

/** 封面引用，解析自 `streaming-cover://` 地址 */
export interface StreamingCoverRef {
  /** 服务器 ID */
  serverId: string;
  /** 服务端封面 ID */
  coverId: string;
  /** 目标尺寸 */
  size: number;
  /** 封面版本标识，服务端封面变更后地址随之变化 */
  tag?: string;
}

/** 已缓存的封面 */
interface CachedCover {
  /** 本地文件路径 */
  path: string;
  /** WebView 可加载的同源地址 */
  url: string;
}

/** `streaming-cover://` 地址到本地封面的缓存，按插入顺序淘汰 */
const coverCache = new Map<string, CachedCover>();
/** 正在下载的封面，同一地址只下载一次 */
const pendingCovers = new Map<string, Promise<string | undefined>>();
/** 磁盘上现存封面文件，按调用顺序维护，重启后以文件时间为初始顺序 */
const knownCoverPaths = new Map<string, true>();
/** 封面缓存目录的绝对路径，首次访问时解析 */
let coverCacheRoot = "";
/** 封面目录扫描成功后复用，失败时清空以允许下次调用重试 */
let coverDiskReady: Promise<void> | null = null;

/**
 * 生成封面占位地址
 *
 * 与桌面主进程的协议保持一致，Android 侧由本模块换成缓存文件地址
 * @param serverId - 服务器 ID
 * @param coverId - 服务端封面 ID
 * @param size - 目标尺寸
 * @param tag - 封面版本标识
 * @returns 占位地址，缺少封面 ID 时为 undefined
 */
export const streamingCoverUrl = (
  serverId: string,
  coverId: string | undefined,
  size: number,
  tag?: string,
): string | undefined => {
  if (!coverId) return undefined;
  const params = new URLSearchParams({ serverId, coverId, size: String(size) });
  if (tag) params.set("tag", tag);
  return `streaming-cover://image?${params.toString()}`;
};

/**
 * 解析封面占位地址
 * @param source - 占位地址
 * @returns 封面引用，非占位地址时为 null
 */
export const parseStreamingCoverUrl = (source: string): StreamingCoverRef | null => {
  try {
    const url = new URL(source);
    if (url.protocol !== "streaming-cover:") return null;
    const serverId = url.searchParams.get("serverId");
    const coverId = url.searchParams.get("coverId");
    const size = Number(url.searchParams.get("size") ?? 0);
    if (!serverId || !coverId || !Number.isFinite(size) || size <= 0) return null;
    const tag = url.searchParams.get("tag") ?? undefined;
    return { serverId, coverId, size, tag };
  } catch {
    return null;
  }
};

/**
 * 生成稳定的封面文件名，避免不同服务器或尺寸互相覆盖
 * @param source - 封面占位地址
 * @returns 不含后缀的文件名
 */
const coverFileName = (source: string): string => {
  let hash = 5381;
  for (let index = 0; index < source.length; index++)
    hash = (hash * 33 + source.charCodeAt(index)) | 0;
  return `${(hash >>> 0).toString(36)}-${source.length}`;
};

/**
 * 删除一张封面及其内存索引
 * @param path - 封面文件的绝对路径
 */
const removeCoverPath = (path: string): void => {
  knownCoverPaths.delete(path);
  for (const [source, entry] of coverCache) {
    if (entry.path === path) {
      coverCache.delete(source);
      break;
    }
  }
  void storePlugin.remove({ path }).catch((error: unknown) => {
    console.warn(`[android] 封面缓存删除失败 ${path}`, error);
  });
};

/**
 * 按上限淘汰最久未使用的封面，内存与磁盘使用同一顺序
 */
const pruneCovers = (): void => {
  while (coverCache.size > MAX_COVER_CACHE) {
    const oldest = coverCache.keys().next();
    if (oldest.done) break;
    const entry = coverCache.get(oldest.value);
    coverCache.delete(oldest.value);
    if (entry) removeCoverPath(entry.path);
  }
  while (knownCoverPaths.size > MAX_COVER_CACHE) {
    const oldest = knownCoverPaths.keys().next();
    if (oldest.done) break;
    removeCoverPath(oldest.value);
  }
};

/**
 * 扫描缓存目录并登记磁盘上的封面，启动后立即收敛历史遗留文件
 */
const initializeCoverDisk = (): Promise<void> => {
  if (coverDiskReady) return coverDiskReady;
  // 延后执行，确保失败分支清空 coverDiskReady 时不会被外层随后写回
  coverDiskReady = Promise.resolve().then(async () => {
    try {
      const paths = await storePlugin.getPaths();
      coverCacheRoot = `${paths.cache.replace(/[/\\]+$/, "")}/${COVER_DIR}`;
      const { entries } = await storePlugin.list({ path: coverCacheRoot });
      const files = entries
        .filter((entry) => !entry.isDirectory)
        .sort((left, right) => left.modifiedAt - right.modifiedAt);
      for (const entry of files) knownCoverPaths.set(entry.path, true);
      pruneCovers();
    } catch (error) {
      console.warn("[android] 封面缓存目录初始化失败", error);
      coverDiskReady = null;
    }
  });
  return coverDiskReady;
};

/**
 * 把命中的封面移到内存与磁盘顺序的末尾
 * @param source - 封面占位地址
 * @param entry - 已缓存封面
 */
const touchCover = (source: string, entry: CachedCover): void => {
  coverCache.delete(source);
  coverCache.set(source, entry);
  knownCoverPaths.delete(entry.path);
  knownCoverPaths.set(entry.path, true);
};

/**
 * 查找上次启动时留下的同源封面
 * @param source - 封面占位地址
 * @returns 可复用的缓存项，不存在时为 undefined
 */
const reuseDiskCover = (source: string): CachedCover | undefined => {
  if (!coverCacheRoot) return undefined;
  const path = `${coverCacheRoot}/${coverFileName(source)}.jpg`;
  if (!knownCoverPaths.has(path)) return undefined;
  const entry: CachedCover = { path, url: Capacitor.convertFileSrc(path) };
  touchCover(source, entry);
  return entry;
};

/**
 * 下载封面到缓存目录
 * @param source - 封面占位地址
 * @param loadRemoteUrl - 生成带鉴权的真实地址
 * @returns 可在 WebView 中加载的地址，失败时为 undefined
 */
const downloadCover = async (
  source: string,
  loadRemoteUrl: () => Promise<string>,
): Promise<string | undefined> => {
  try {
    const remote = await loadRemoteUrl();
    const { savedPath } = await httpPlugin.request({
      url: remote,
      saveTo: { filename: `${COVER_DIR}/${coverFileName(source)}`, suffix: "jpg" },
    });
    if (!savedPath) return undefined;
    const entry: CachedCover = { path: savedPath, url: Capacitor.convertFileSrc(savedPath) };
    touchCover(source, entry);
    pruneCovers();
    return entry.url;
  } catch (error) {
    console.warn(`[android] 流媒体封面下载失败 ${source}`, error);
    return undefined;
  }
};

/**
 * 解析封面占位地址为缓存文件地址
 *
 * 命中内存缓存直接返回，同一地址的并发请求合并为一次下载
 * @param source - 封面占位地址
 * @param loadRemoteUrl - 生成带鉴权的真实地址
 * @returns 可在 WebView 中加载的地址，失败时为 undefined
 */
export const resolveStreamingCover = (
  source: string,
  loadRemoteUrl: () => Promise<string>,
): Promise<string | undefined> => {
  const cached = coverCache.get(source);
  if (cached) {
    touchCover(source, cached);
    return Promise.resolve(cached.url);
  }
  const pending = pendingCovers.get(source);
  if (pending) return pending;
  const task = (async () => {
    await initializeCoverDisk();
    const diskCache = reuseDiskCover(source);
    if (diskCache) return diskCache.url;
    return downloadCover(source, loadRemoteUrl);
  })().finally(() => {
    pendingCovers.delete(source);
  });
  pendingCovers.set(source, task);
  return task;
};

/**
 * 批量补齐列表封面
 *
 * 未命中预算的条目会去掉占位地址，由界面回退到占位图，
 * 避免暴露无法加载的 `streaming-cover://` 地址
 * @param items - 带封面的条目
 * @param resolveRemote - 把占位地址换成可加载地址
 * @param budget - 本次最多补齐的条目数
 * @returns 补齐封面后的条目
 */
export const hydrateStreamingCovers = async <
  T extends {
    cover?: string;
    coverOriginal?: string;
    album?: { cover?: string; coverOriginal?: string };
  },
>(
  items: T[],
  resolveRemote: (source: string) => Promise<string | undefined>,
  budget = MAX_COVERS_PER_VIEW,
): Promise<T[]> => {
  const hydrated: T[] = new Array(items.length);
  let used = 0;
  for (let start = 0; start < items.length; start += COVER_CONCURRENCY) {
    const chunk = items.slice(start, start + COVER_CONCURRENCY);
    await Promise.all(
      chunk.map(async (item, offset) => {
        const index = start + offset;
        /** 在预算内解析一张封面，失败时清掉不可加载的协议地址 */
        const hydrateFields = async (fields: {
          cover?: string;
          coverOriginal?: string;
        }): Promise<{ cover?: string; coverOriginal?: string }> => {
          if (!fields.cover || used >= budget)
            return { cover: undefined, coverOriginal: undefined };
          used += 1;
          const local = await resolveRemote(fields.cover);
          // 大图沿用同一张 300px 缩略图，避免为整页列表额外下载原图
          return local
            ? { cover: local, coverOriginal: local }
            : { cover: undefined, coverOriginal: undefined };
        };
        const own = await hydrateFields(item);
        const next = { ...item, ...own } as T;
        if (item.album) {
          // 歌曲自身封面缺失或下载失败时，列表仍可用独立的专辑封面回退
          next.album = { ...item.album, ...(await hydrateFields(item.album)) };
        }
        hydrated[index] = next;
      }),
    );
  }
  return hydrated;
};
