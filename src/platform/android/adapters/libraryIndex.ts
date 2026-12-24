import { ErrorCode } from "@shared/types/errors";
import type {
  AlbumSummary,
  ArtistSummary,
  LibraryQuickSearchResult,
  ScanProgress,
} from "@shared/types/library";
import type { Album, Artist, AudioQuality, Track } from "@shared/types/player";
import type { TagEditRequest, TagWriteOutcome, TrackTags } from "@shared/types/tagEditor";
import { hasOwnTrackCover, resolveTrackCover } from "@shared/utils/track";
import type { FolderTreeSource } from "@/utils/folderTree";
import {
  describeStorageDir,
  isTreeUri,
  listStorageDir,
  pickStorageDirectory,
  probeStorageAudio,
  type StorageEntry,
} from "../core/storage-dir";
import { httpPlugin, requestJson } from "../plugins/http";
import { libraryPlugin, onScanProgress, type NativeMediaTrack } from "../plugins/library";
import { playerPlugin, type NativeTrackMeta } from "../plugins/player";
import { joinPath, storePlugin } from "../plugins/store";
import { appPaths, dataFilePath, readDataJson, renderablePath, writeDataJson } from "./dataStore";
import {
  isMediaDirCoveredByTree,
  isTreeFileCoveredByMedia,
  isTreeRootCoveredByMedia,
  isTreeRootNested,
  shadowedTrackIds,
  treeOverlapsMediaDirs,
  treeVolumePath,
  treesOverlap,
  type TrackOwnership,
} from "./libraryScope";

/** 索引快照结构版本，字段变化时递增以丢弃旧快照 */
const SNAPSHOT_VERSION = 2;

/** 专辑封面缓存条目上限，超出后整体重置避免长期占用内存 */
const COVER_CACHE_LIMIT = 1024;

/** 并发解析专辑封面的上限，避免一次拉起过多插件调用 */
const COVER_CONCURRENCY = 6;

/** 头像预取并发数，与桌面 MusicBrainz 预取一致 */
const PREFETCH_CONCURRENCY = 2;

/** 头像查不到时的标记有效期 */
const AVATAR_MISS_TTL = 7 * 24 * 60 * 60 * 1000;

/** 单次选择封面的体积上限，与桌面一致 */
const MAX_COVER_BYTES = 5 * 1024 * 1024;

/** 标签覆盖表中内联封面的体积上限，超出则拒绝写入 */
const MAX_OVERRIDE_COVER = 512 * 1024;

/** 随机曲目单次返回上限 */
const RANDOM_LIMIT = 500;

/** 无法从索引推断时使用的默认扫描目录 */
const DEFAULT_SCAN_DIR = "Music";

/** 树目录递归扫描的深度上限，超出后不再向下展开 */
const TREE_SCAN_DEPTH = 8;

/** 树目录可收录的音频扩展名，比较时统一小写 */
const AUDIO_EXTENSIONS = new Set([
  "mp3",
  "flac",
  "wav",
  "m4a",
  "aac",
  "ogg",
  "opus",
  "ape",
  "wma",
  "alac",
  "aiff",
  "dsf",
  "dff",
]);

/** 多艺术家分隔规则，与 electron/main/utils/metadata.ts 保持一致 */
const ARTIST_SEPARATOR = /\s*(?:\bfeat\.?|\bft\.?)\s+|\s*[/&;,×|、，]\s*/i;

/** MusicBrainz 要求可识别的 UA，否则会被限流 */
const HTTP_HEADERS = {
  "User-Agent": "SPlayer-Next/1.0 (https://github.com/SPlayer-Dev/SPlayer-Next)",
};

/** 被单独排除的目录，用于文件夹菜单只移除某个子目录 */
interface ExcludedDir {
  /** 所属根，MediaStore 顶层目录名或 SAF 树 uri */
  root: string;
  /** 相对根的目录路径，空串表示根本身 */
  dir: string;
}

/** 文件夹菜单条目，交给渲染层展示与移除 */
export interface ScanDirEntry {
  /** 列表键与稳定标识 */
  id: string;
  /** 展示用的相对路径，根目录自身显示目录名 */
  label: string;
  /** 所属根，MediaStore 顶层目录名或 SAF 树 uri */
  root: string;
  /** 相对根的目录路径，空串表示根本身 */
  dir: string;
  /** 根的类型，树目录来自系统选择器 */
  kind: "mediaStore" | "tree";
}

/** 添加目录弹窗的候选条目 */
export interface ScanDirCandidate {
  /** 列表键 */
  id: string;
  /** 展示名 */
  label: string;
  /** 添加时传给 addScanDir 的目录地址 */
  uri: string;
  /** 是否已在曲库中，渲染层据此标记并禁用 */
  added: boolean;
}

/** 索引快照，落盘为 library.json */
interface LibrarySnapshot {
  /** 结构版本 */
  version: number;
  /** 写入时间毫秒 */
  updatedAt: number;
  /** MediaStore 顶层目录名过滤条件 */
  scanDirs: string[];
  /** SAF 树目录 uri，与 MediaStore 目录并存作为曲库来源 */
  treeDirs?: string[];
  /** 被单独排除的子目录 */
  excludedDirs?: ExcludedDir[];
  /** 归一化后的曲目 */
  tracks: Track[];
  /** 曲目 id → MediaStore 相对路径，用于目录过滤 */
  relativePaths: Record<string, string>;
  /** 曲目 id → 归属根，旧快照缺失时按相对路径首段推断 */
  trackRoots?: Record<string, string>;
  /** 是否已写入过默认根目录，用户清空后不再自动补回 */
  rootsInitialized?: boolean;
  /** 最近一次扫描在设备上见过的 MediaStore 顶层目录，作为添加目录时的候选 */
  observedDirs?: string[];
}

/** 标签覆盖记录，Android 无 TagLib，写入只落在本地覆盖表 */
interface TagOverride {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  year?: number;
  genre?: string;
  trackNumber?: number;
  discNumber?: number;
  lyrics?: string;
  cover?: string;
}

/** MusicBrainz 搜索响应中需要的字段 */
interface MusicBrainzSearch {
  artists?: Array<{ id?: string }>;
}

/** TheAudioDB 响应中需要的字段 */
interface TheAudioDbResponse {
  artists?: Array<{ strArtistThumb?: string | null; strArtistFanart?: string | null }> | null;
}

let tracks: Track[] = [];
let scanDirs: string[] = [];
let treeDirs: string[] = [];
let observedDirs: string[] = [];
let excludedDirs: ExcludedDir[] = [];
let rootsInitialized = false;
let loaded = false;
let loading: Promise<void> | null = null;
let scanning = false;
let cancelRequested = false;
let albumCache: AlbumSummary[] | null = null;
let artistCache: ArtistSummary[] | null = null;
let overrideRecords: Record<string, TagOverride> = {};
let persistChain: Promise<void> = Promise.resolve();
let nativeProgressBound = false;

const trackById = new Map<string, Track>();
const relativePathById = new Map<string, string>();
const trackRootById = new Map<string, string>();
const coverByAlbum = new Map<string, string>();
const albumCoverPending = new Map<string, Promise<string | null | undefined>>();
const coverByTrack = new Map<string, string>();
const trackCoverPending = new Map<string, Promise<string | null | undefined>>();
const avatarInFlight = new Map<string, Promise<string | null>>();
const pendingCoverUploads = new Map<string, string>();
const scanListeners = new Set<(progress: ScanProgress) => void>();

/**
 * 生成稳定的 16 位十六进制指纹
 * 渲染层没有 node:crypto，用双种子 FNV-1a 折叠路径，保证跨扫描稳定
 * @param value - 待散列文本，通常是媒体 URI
 * @returns 16 位十六进制字符串
 */
export const fingerprint = (value: string): string => {
  let head = 0x811c9dc5;
  let tail = 0x01000193;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    head = Math.imul(head ^ code, 0x01000193) >>> 0;
    tail = Math.imul(tail ^ code, 0x85ebca77) >>> 0;
  }
  const mixed = Math.imul(head ^ tail, 0xc2b2ae35) >>> 0;
  return `${head.toString(16).padStart(8, "0")}${mixed.toString(16).padStart(8, "0")}`;
};

/** 去掉文件扩展名 */
const stripExtension = (name: string): string => name.replace(/\.[^./]+$/, "");

/**
 * 按桌面规则拆分多艺术家文本
 * @param raw - 标签中的艺术家文本
 * @returns 艺术家数组，空文本返回空数组
 */
const parseArtists = (raw: string): Artist[] =>
  raw
    .split(ARTIST_SEPARATOR)
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => ({ name }));

/** 艺术家数组拼成展示文本，与桌面 album.artist 的 join(" / ") 一致 */
const artistLine = (artists: Artist[]): string =>
  artists
    .map((artist) => artist.name)
    .filter(Boolean)
    .join(" / ");

/**
 * 从扩展名推断编码格式
 * @param displayName - MediaStore 显示名
 * @returns 小写扩展名，未知为空串
 */
const codecOf = (displayName: string): string => {
  const segments = displayName.split(".");
  return segments.length > 1 ? segments[segments.length - 1].toLowerCase() : "";
};

/**
 * 构造音质信息，字段缺失时返回 undefined
 * @param native - MediaStore 曲目
 * @returns 音质或 undefined
 */
const buildQuality = (native: NativeMediaTrack): AudioQuality | undefined => {
  if (!native.bitrate && !native.sampleRate) return undefined;
  return {
    codec: codecOf(native.displayName),
    sampleRate: native.sampleRate || 0,
    channels: native.channels || 0,
    bitsPerSample: 0,
    bitRate: native.bitrate || 0,
  };
};

/**
 * 把 MediaStore 曲目归一化为桌面 Track
 * @param native - 插件返回的曲目
 * @returns 桌面结构的曲目
 */
const buildTrack = (native: NativeMediaTrack): Track => {
  const albumName = native.album?.trim() ?? "";
  const album: Album | undefined = albumName
    ? { id: native.albumId || undefined, name: albumName }
    : undefined;
  return {
    id: fingerprint(native.uri),
    source: "local",
    path: native.uri,
    title: native.title?.trim() || stripExtension(native.displayName) || native.uri,
    artists: parseArtists(native.artist ?? ""),
    album,
    duration: Math.max(0, Math.round(native.duration || 0)),
    fileSize: native.size > 0 ? native.size : undefined,
    mtime: native.dateModified > 0 ? native.dateModified : undefined,
    quality: buildQuality(native),
  };
};

/** 判断插件返回值是否是可用的曲目对象 */
const isNativeTrack = (value: unknown): value is NativeMediaTrack => {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<NativeMediaTrack>;
  return typeof record.uri === "string" && record.uri.length > 0;
};

/** 解析扫描 JSON 文本 */
const parseNativeTracks = (text: string): NativeMediaTrack[] => {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter(isNativeTrack) : [];
  } catch {
    return [];
  }
};

/** 判断相对路径是否位于某目录下 */
const isUnderDir = (relativePath: string, dir: string): boolean =>
  relativePath === dir || relativePath.startsWith(`${dir}/`);

/** 取相对路径的顶层目录名 */
const topSegment = (relativePath: string): string =>
  relativePath.split("/").filter(Boolean)[0] ?? "";

/** 已配置的全部根目录，MediaStore 目录名与 SAF 树 uri 并存 */
const allRoots = (): string[] => [...scanDirs, ...treeDirs];

/**
 * 取曲目相对所属根的路径
 * MediaStore 的相对路径带根名前缀，树目录返回的条目本身就相对根
 * @param root - 所属根
 * @param relativePath - 索引中记录的相对路径
 * @returns 相对根的路径
 */
const innerOf = (root: string, relativePath: string): string => {
  if (relativePath === root) return "";
  return relativePath.startsWith(`${root}/`) ? relativePath.slice(root.length + 1) : relativePath;
};

/**
 * 判断曲目是否落在被单独排除的子目录内
 * @param root - 所属根
 * @param relativePath - 索引中记录的相对路径
 * @returns 是否被排除
 */
const isExcluded = (root: string, relativePath: string): boolean => {
  const inner = innerOf(root, relativePath);
  return excludedDirs.some((item) => item.root === root && isUnderDir(inner, item.dir));
};

/** 判断曲目是否仍归属已配置且未被排除的根 */
const ownedByRoot = (trackId: string): boolean => {
  const root = trackRootById.get(trackId);
  if (!root || !allRoots().includes(root)) return false;
  return !isExcluded(root, relativePathById.get(trackId) ?? "");
};

/** 判断 MediaStore 曲目是否落在已配置且未被排除的目录内 */
const inScanScope = (native: NativeMediaTrack): boolean => {
  const relative = native.relativePath ?? "";
  const root = topSegment(relative);
  return scanDirs.includes(root) && !isExcluded(root, relative);
};

/**
 * 收集设备上出现过音频的 MediaStore 顶层目录
 * 未纳入扫描的目录同样保留，否则用户无法从应用内添加这些目录
 * @param natives - 原生扫描返回的全部曲目
 * @returns 去重排序后的顶层目录名
 */
const collectObservedDirs = (natives: NativeMediaTrack[]): string[] => {
  const dirs = new Set<string>();
  for (const native of natives) {
    const root = topSegment(native.relativePath ?? "");
    if (root) dirs.add(root);
  }
  return [...dirs].sort((left, right) => left.localeCompare(right));
};

/** 裁掉不再归属任何根或被排除的曲目 */
const pruneTracks = (): void => {
  tracks = tracks.filter((track) => {
    if (ownedByRoot(track.id)) return true;
    relativePathById.delete(track.id);
    trackRootById.delete(track.id);
    return false;
  });
  rebuildIndex();
};

/** 树目录文件的原生探测结果 */
type StorageProbe = Awaited<ReturnType<typeof probeStorageAudio>>;

/** 树目录扫描出的一条曲目 */
interface TreeScanned {
  /** 归一化曲目 */
  track: Track;
  /** 相对树根的路径 */
  relativePath: string;
}

/** 判断文件名是否为可收录的音频 */
const isAudioName = (name: string): boolean => AUDIO_EXTENSIONS.has(codecOf(name));

/**
 * 把树目录文件归一化为桌面 Track
 * 树目录曲目没有 MediaStore albumId，专辑不携带 id，封面留空
 * @param entry - 目录条目
 * @param probe - 原生探测到的元信息
 * @returns 桌面结构的曲目
 */
const buildStorageTrack = (entry: StorageEntry, probe: StorageProbe): Track =>
  buildTrack({
    uri: entry.uri,
    title: probe.title ?? "",
    artist: probe.artist ?? "",
    album: probe.album ?? "",
    albumId: "",
    duration: probe.duration ?? 0,
    size: probe.size ?? entry.size,
    dateModified: entry.modifiedAt,
    sampleRate: probe.sampleRate ?? 0,
    channels: probe.channels ?? 0,
    bitrate: probe.bitrate ?? 0,
    relativePath: entry.relativePath,
    displayName: entry.name,
    isMusic: true,
  });

/**
 * 递归列举树目录中的音频文件并探测元信息
 * @param root - SAF 树 uri
 * @param isCovered - 判断文件是否已被 MediaStore 目录收录，命中时跳过探测
 * @returns 曲目列表，超出深度上限的分支不再展开
 */
const scanTreeRoot = async (
  root: string,
  isCovered: (relativePath: string) => boolean,
): Promise<TreeScanned[]> => {
  const found: TreeScanned[] = [];
  const pending: Array<{ dir: string; depth: number }> = [{ dir: "", depth: 0 }];
  for (let index = 0; index < pending.length; index += 1) {
    if (cancelRequested) break;
    const { dir, depth } = pending[index];
    const entries = await listStorageDir(root, dir || undefined);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const relativePath = dir ? `${dir}/${entry.name}` : entry.name;
      if (isExcluded(root, relativePath)) continue;
      if (entry.isDirectory) {
        if (depth < TREE_SCAN_DEPTH) pending.push({ dir: relativePath, depth: depth + 1 });
        continue;
      }
      if (!isAudioName(entry.name)) continue;
      if (isCovered(relativePath)) continue;
      const probe = await probeStorageAudio(entry.uri);
      found.push({ track: buildStorageTrack(entry, probe), relativePath });
    }
    emitScanProgress({ phase: "scanning", total: 0, scanned: found.length });
  }
  return found;
};

/**
 * 取出索引里确实收录了曲目的 MediaStore 顶层目录
 * 只有扫到了文件的目录才会遮挡树目录，权限受限时不会把树目录的曲目误判成重复
 * @returns 目录名列表
 */
const collectCoveredMediaDirs = (): string[] => {
  const dirs = new Set<string>();
  for (const root of trackRootById.values()) {
    if (!isTreeUri(root)) dirs.add(root);
  }
  return [...dirs];
};

/**
 * 判断是否存在落在某个树根内的 MediaStore 目录排除规则
 * 排除规则按根记录、树目录不受它约束，因此这类树根不能整个跳过
 * @param root - 已配置的树目录 uri
 * @returns 存在排除规则时为 true
 */
const hasExcludedMediaDir = (root: string): boolean =>
  excludedDirs.some((item) => !isTreeUri(item.root) && isTreeRootCoveredByMedia(root, [item.root]));

/**
 * 判断树根是否整个落在已被收录的根内
 * 这类根扫出的每个文件都已有归属，再走一遍只会按另一个 uri 重复入库
 * @param root - 已配置的树目录 uri
 * @param mediaDirs - 索引里已有曲目的 MediaStore 顶层目录
 * @returns 被其他根完整覆盖时为 true
 */
const isShadowedTreeRoot = (root: string, mediaDirs: readonly string[]): boolean =>
  isTreeRootNested(root, treeDirs) ||
  (isTreeRootCoveredByMedia(root, mediaDirs) && !hasExcludedMediaDir(root));

/**
 * 同步取扫描根的展示名，树 uri 用卷内路径的末段
 * @param root - MediaStore 顶层目录名或 SAF 树 uri
 * @returns 展示名
 */
const folderRootLabel = (root: string): string => {
  if (!isTreeUri(root)) return root;
  const segments = (treeVolumePath(root).split(":").pop() ?? "").split("/").filter(Boolean);
  return segments[segments.length - 1] ?? root;
};

/** 重建 id 索引并失效聚合缓存 */
const rebuildIndex = (): void => {
  trackById.clear();
  for (const track of tracks) trackById.set(track.id, track);
  albumCache = null;
  artistCache = null;
};

/** 按路径查找曲目 */
const findByPath = (path: string): Track | undefined => tracks.find((item) => item.path === path);

/** 读取标签覆盖记录 */
const loadOverrides = async (): Promise<Record<string, TagOverride>> => {
  const loadedTable = await readDataJson<Record<string, TagOverride>>(
    await dataFilePath("tags.json"),
  );
  return loadedTable && typeof loadedTable === "object" ? loadedTable : {};
};

/** 保存标签覆盖记录 */
const persistOverrides = async (): Promise<void> => {
  try {
    await writeDataJson(await dataFilePath("tags.json"), overrideRecords);
  } catch (error) {
    console.warn("[library] 标签覆盖保存失败", error);
  }
};

/**
 * 把标签覆盖应用到曲目对象上
 * @param track - 目标曲目，就地修改
 * @param override - 覆盖记录
 */
const applyOverride = (track: Track, override: TagOverride): void => {
  if (override.title !== undefined) track.title = override.title;
  if (override.artist !== undefined) track.artists = parseArtists(override.artist);
  if (override.album !== undefined) {
    track.album = override.album ? { id: track.album?.id, name: override.album } : undefined;
  }
  if (override.year !== undefined) track.year = override.year;
  if (override.genre !== undefined) track.genre = override.genre;
  if (override.trackNumber !== undefined) track.track = override.trackNumber;
  if (override.discNumber !== undefined) track.disc = override.discNumber;
  if (override.cover !== undefined) {
    track.cover = override.cover || undefined;
    track.coverOriginal = undefined;
  }
};

/**
 * 记住专辑封面地址，超出上限时整体重置
 * @param albumId - MediaStore 专辑 id
 * @param url - 可渲染地址，未找到传 null
 */
const rememberCover = (albumId: string, url: string | null): void => {
  if (coverByAlbum.size >= COVER_CACHE_LIMIT) coverByAlbum.clear();
  coverByAlbum.set(albumId, url ?? "");
};

/**
 * 解析专辑封面，同一专辑的并发请求共享一次插件调用
 * 系统媒体库没有封面时，退回读取该专辑首曲的内嵌封面
 * @param albumId - MediaStore 专辑 id
 * @param samplePath - 该专辑任一曲目路径，用于回退提取内嵌封面
 * @returns 可渲染地址，确认无图为 null，读取失败为 undefined
 */
const resolveAlbumCover = async (
  albumId: string,
  samplePath: string,
): Promise<string | null | undefined> => {
  const pending = albumCoverPending.get(albumId);
  if (pending) return pending;
  const task = (async (): Promise<string | null | undefined> => {
    try {
      const cover = await libraryPlugin.albumCover({ albumId });
      if (cover.path) return renderablePath(cover.path);
    } catch {
      // 交给内嵌封面回退
    }
    if (!samplePath) return null;
    const meta = await extractMeta(samplePath);
    if (!meta) return undefined;
    return meta.coverPath ? renderablePath(meta.coverPath) : null;
  })();
  albumCoverPending.set(albumId, task);
  try {
    return await task;
  } finally {
    albumCoverPending.delete(albumId);
  }
};

/**
 * 为一批曲目补齐专辑封面
 * @param list - 曲目列表
 * @returns 本批曲目实际使用的专辑封面结果，缓存淘汰不影响这批结果
 */
const ensureCovers = async (list: Track[]): Promise<Map<string, string | null>> => {
  const results = new Map<string, string | null>();
  const missing = new Map<string, string>();
  for (const track of list) {
    const albumId = track.album?.id;
    if (!albumId || results.has(albumId)) continue;
    const cached = coverByAlbum.get(albumId);
    if (cached !== undefined) {
      results.set(albumId, cached || null);
      continue;
    }
    if (!missing.has(albumId)) {
      missing.set(albumId, track.path ?? "");
    }
  }
  if (!missing.size) return results;
  const pendingIds = [...missing.keys()];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < pendingIds.length) {
      const albumId = pendingIds[cursor];
      cursor += 1;
      const cover = await resolveAlbumCover(albumId, missing.get(albumId) ?? "");
      results.set(albumId, cover ?? null);
      if (cover !== undefined) rememberCover(albumId, cover);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(COVER_CONCURRENCY, pendingIds.length) }, () => worker()),
  );
  return results;
};

/**
 * 记住歌曲自身封面，超出上限时整体重置
 * @param path - 曲目路径
 * @param url - 可渲染地址，未找到传 null
 */
const rememberTrackCover = (path: string, url: string | null): void => {
  if (coverByTrack.size >= COVER_CACHE_LIMIT) coverByTrack.clear();
  coverByTrack.set(path, url ?? "");
};

/**
 * 读取歌曲自身封面，明确不含专辑聚合图
 * @param track - 曲目
 * @returns 用户覆盖或已解析的自身封面
 */
const ownCoverOf = (track: Track): string | undefined => {
  const path = track.path ?? "";
  const override = overrideRecords[path];
  if (override && Object.hasOwn(override, "cover")) return override.cover?.trim() || undefined;
  return track.cover?.trim() || track.coverOriginal?.trim() || coverByTrack.get(path) || undefined;
};

/**
 * 读取歌曲所属专辑的封面，不包含单曲自己的封面
 * @param track - 曲目
 * @returns 专辑聚合封面
 */
const albumCoverOf = (track: Track): string | undefined => {
  const albumId = track.album?.id;
  if (albumId) {
    const cached = coverByAlbum.get(albumId);
    if (cached !== undefined) return cached || undefined;
  }
  return track.album?.cover?.trim() || track.album?.coverOriginal?.trim() || undefined;
};

/**
 * 解析歌曲文件内嵌的自身封面，用户清除封面后不再读取文件图
 * @param track - 曲目
 * @returns 自身封面地址，确认无图为 null，读取失败为 undefined 且不写负缓存
 */
const resolveOwnCover = async (track: Track): Promise<string | null | undefined> => {
  const path = track.path ?? "";
  const override = overrideRecords[path];
  if (override && Object.hasOwn(override, "cover")) return override.cover || null;
  if (hasOwnTrackCover(track)) return ownCoverOf(track) ?? null;
  if (!path) return null;
  const cached = coverByTrack.get(path);
  if (cached !== undefined) return cached || null;
  const pending = trackCoverPending.get(path);
  if (pending) return pending;
  const task = (async (): Promise<string | null | undefined> => {
    const meta = await extractMeta(path);
    if (!meta) return undefined;
    return meta.coverPath ? renderablePath(meta.coverPath) : null;
  })();
  trackCoverPending.set(path, task);
  try {
    return await task;
  } finally {
    trackCoverPending.delete(path);
  }
};

/**
 * 为一批曲目读取各自的内嵌封面，不与同专辑其他曲目共享
 * @param list - 曲目列表
 * @returns 本批曲目实际使用的自身封面结果，缓存淘汰不影响这批结果
 */
const ensureOwnCovers = async (list: Track[]): Promise<Map<string, string | null>> => {
  const results = new Map<string, string | null>();
  const missing = new Map<string, Track>();
  for (const track of list) {
    const path = track.path;
    if (!path || results.has(path)) continue;
    const override = overrideRecords[path ?? ""];
    if (override && Object.hasOwn(override, "cover")) {
      results.set(path, override.cover?.trim() || null);
      continue;
    }
    if (hasOwnTrackCover(track)) {
      results.set(path, ownCoverOf(track) ?? null);
      continue;
    }
    const cached = coverByTrack.get(path);
    if (cached !== undefined) {
      results.set(path, cached || null);
      continue;
    }
    if (!missing.has(path)) {
      missing.set(path, track);
    }
  }
  if (!missing.size) return results;
  const entries = [...missing.entries()];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < entries.length) {
      const [path, track] = entries[cursor];
      cursor += 1;
      const cover = await resolveOwnCover(track);
      results.set(path, cover ?? null);
      if (cover !== undefined) rememberTrackCover(path, cover);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(COVER_CONCURRENCY, entries.length) }, () => worker()),
  );
  return results;
};

/**
 * 计算曲目用于展示的封面，仅该层执行单曲优先后回退专辑
 * @param track - 曲目
 * @param albumCovers - 本批已解析的专辑封面，优先于可能被淘汰的全局缓存
 * @returns 展示封面地址
 */
const trackCover = (track: Track, albumCovers?: Map<string, string | null>): string | undefined => {
  const albumId = track.album?.id;
  const album =
    albumCovers && albumId && albumCovers.has(albumId)
      ? (albumCovers.get(albumId) ?? undefined)
      : albumCoverOf(track);
  return resolveTrackCover({
    cover: ownCoverOf(track),
    album: track.album
      ? {
          ...track.album,
          cover: album,
          coverOriginal: album,
        }
      : undefined,
  });
};

/**
 * 给曲目补上独立保存的自身封面与专辑封面
 * @param track - 曲目
 * @param ownCovers - 本批已解析的自身封面
 * @param albumCovers - 本批已解析的专辑封面
 * @returns 补齐封面后的轻量拷贝
 */
const attachCover = (
  track: Track,
  ownCovers?: Map<string, string | null>,
  albumCovers?: Map<string, string | null>,
): Track => {
  const path = track.path ?? "";
  const albumId = track.album?.id;
  const override = overrideRecords[path];
  const own =
    override && Object.hasOwn(override, "cover")
      ? override.cover?.trim() || undefined
      : ownCovers && ownCovers.has(path)
        ? (ownCovers.get(path) ?? undefined)
        : ownCoverOf(track);
  const album =
    albumCovers && albumId && albumCovers.has(albumId)
      ? (albumCovers.get(albumId) ?? undefined)
      : albumCoverOf(track);
  return {
    ...track,
    cover: own,
    coverOriginal: own,
    ...(track.album ? { album: { ...track.album, cover: album, coverOriginal: album } } : {}),
  };
};

/**
 * 为一批曲目补齐自身封面与专辑封面
 * @param list - 曲目列表
 * @returns 带封面的曲目
 */
export const withCovers = async (list: Track[]): Promise<Track[]> => {
  const albumCovers = await ensureCovers(list);
  const ownCovers = await ensureOwnCovers(list);
  return list.map((track) => attachCover(track, ownCovers, albumCovers));
};

/**
 * 序列化前剔除内联封面，避免 library.json 被 dataUrl 撑爆
 * @param track - 曲目
 * @returns 可落盘的曲目
 */
const withoutRuntimeCover = (track: Track): Track => {
  if (!track.cover?.startsWith("data:") && !track.coverOriginal?.startsWith("data:")) {
    return track;
  }
  const copy: Track = { ...track };
  if (copy.cover?.startsWith("data:")) delete copy.cover;
  if (copy.coverOriginal?.startsWith("data:")) delete copy.coverOriginal;
  return copy;
};

/** 把索引写入 library.json，串行排队避免并发覆盖 */
const persistLibrary = (): void => {
  const snapshot: LibrarySnapshot = {
    version: SNAPSHOT_VERSION,
    updatedAt: Date.now(),
    scanDirs,
    treeDirs,
    excludedDirs,
    tracks: tracks.map(withoutRuntimeCover),
    relativePaths: Object.fromEntries(relativePathById),
    trackRoots: Object.fromEntries(trackRootById),
    rootsInitialized,
    observedDirs,
  };
  persistChain = persistChain
    .then(async () => writeDataJson(await dataFilePath("library.json"), snapshot))
    .catch((error: unknown) => {
      console.warn("[library] 索引保存失败", error);
    });
};

/**
 * 裁掉被另一个根重复收录的曲目
 *
 * 公共 Music 目录可以既作为 MediaStore 顶层目录、又被目录选择器加成 SAF 树目录，
 * 同一批文件按两个 uri 各算一个 id 就会在库里出现两条一模一样的歌；
 * 旧的快照里已经并存了这类重复，加载时按物理归属清理，用户不必手动清库
 * @returns 裁掉的曲目数量
 */
const dropShadowedTracks = (): number => {
  const ownerships: TrackOwnership[] = [];
  for (const track of tracks) {
    const root = trackRootById.get(track.id);
    if (!root) continue;
    ownerships.push({ id: track.id, root, relativePath: relativePathById.get(track.id) ?? "" });
  }
  const shadowed = shadowedTrackIds(ownerships, treeDirs, (dir, path) => isExcluded(dir, path));
  if (shadowed.size === 0) return 0;
  tracks = tracks.filter((track) => !shadowed.has(track.id));
  for (const id of shadowed) {
    relativePathById.delete(id);
    trackRootById.delete(id);
  }
  return shadowed.size;
};

/** 从快照恢复索引并重放标签覆盖 */
const loadLibrary = async (): Promise<void> => {
  const snapshot = await readDataJson<LibrarySnapshot>(await dataFilePath("library.json"));
  if (snapshot && (snapshot.version === 1 || snapshot.version === SNAPSHOT_VERSION)) {
    tracks = Array.isArray(snapshot.tracks) ? snapshot.tracks : [];
    if (snapshot.version === 1) {
      // 旧快照把专辑聚合图写进 Track.cover，无法区分真实单曲图，交由覆盖表和内嵌元数据重建
      tracks = tracks.map((track) => {
        const migrated = { ...track };
        delete migrated.cover;
        delete migrated.coverOriginal;
        return migrated;
      });
    }
    scanDirs = Array.isArray(snapshot.scanDirs) ? [...new Set(snapshot.scanDirs)] : [];
    treeDirs = Array.isArray(snapshot.treeDirs) ? [...new Set(snapshot.treeDirs)] : [];
    excludedDirs = Array.isArray(snapshot.excludedDirs) ? snapshot.excludedDirs : [];
    observedDirs = Array.isArray(snapshot.observedDirs) ? snapshot.observedDirs : [];
    rootsInitialized = snapshot.rootsInitialized === true;
    relativePathById.clear();
    for (const [id, relative] of Object.entries(snapshot.relativePaths ?? {})) {
      relativePathById.set(id, relative);
    }
    trackRootById.clear();
    for (const [id, root] of Object.entries(snapshot.trackRoots ?? {})) {
      trackRootById.set(id, root);
    }
    for (const [id, relative] of relativePathById) {
      if (!trackRootById.has(id)) trackRootById.set(id, topSegment(relative));
    }
  }
  const dropped = dropShadowedTracks();
  const initializeRoots = !rootsInitialized;
  if (initializeRoots) {
    rootsInitialized = true;
    if (scanDirs.length === 0 && treeDirs.length === 0) scanDirs = [DEFAULT_SCAN_DIR];
  }
  if (dropped > 0) console.info(`[library] 已清理重复收录的曲目 ${dropped} 首`);
  if (initializeRoots || dropped > 0) persistLibrary();
  overrideRecords = await loadOverrides();
  for (const track of tracks) {
    const override = overrideRecords[track.path ?? ""];
    if (override) applyOverride(track, override);
  }
  rebuildIndex();
  loaded = true;
};

/**
 * 保证索引已从磁盘加载，多个调用共享同一次加载
 */
export const ensureLoaded = async (): Promise<void> => {
  if (loaded) return;
  if (!loading) {
    loading = loadLibrary().finally(() => {
      loading = null;
    });
  }
  await loading;
};

/**
 * 确保拥有读取音频的权限
 * @returns 是否已获得授权，拒绝或异常返回 false
 */
const ensurePermission = async (): Promise<boolean> => {
  try {
    const current = await libraryPlugin.checkPermission();
    if (current.granted || current.partial) return true;
    const asked = await libraryPlugin.requestPermission();
    return asked.granted || asked.partial;
  } catch (error) {
    console.warn("[library] 权限查询失败", error);
    return false;
  }
};

/** 广播扫描进度 */
const emitScanProgress = (progress: ScanProgress): void => {
  for (const listener of scanListeners) listener(progress);
};

/** 首次订阅时挂上原生进度事件 */
const ensureNativeProgressBridge = (): void => {
  if (nativeProgressBound) return;
  nativeProgressBound = true;
  onScanProgress((payload) => {
    if (!scanning) return;
    emitScanProgress({
      phase: payload.phase === "done" ? "done" : "scanning",
      total: payload.total,
      scanned: payload.current,
    });
  });
};

/**
 * 订阅扫描进度
 * @param handler - 进度处理
 * @returns 退订函数
 */
export const subscribeScanProgress = (handler: (progress: ScanProgress) => void): (() => void) => {
  ensureNativeProgressBridge();
  scanListeners.add(handler);
  return (): void => {
    scanListeners.delete(handler);
  };
};

/**
 * 扫描一个树目录，把还没有归属的曲目并入索引
 * 已被 MediaStore 目录收录的同一物理文件会跳过，否则两种 uri 形态会各写一条曲目
 * @param root - SAF 树 uri
 * @returns 新增的曲目数量
 */
const indexTreeRoot = async (root: string): Promise<number> => {
  const mediaDirs = collectCoveredMediaDirs();
  if (isShadowedTreeRoot(root, mediaDirs)) return 0;
  const known = new Set(tracks.map((track) => track.id));
  const added: Track[] = [];
  const scannedFiles = await scanTreeRoot(root, (relativePath) =>
    isTreeFileCoveredByMedia(root, relativePath, mediaDirs, isExcluded),
  );
  for (const scanned of scannedFiles) {
    if (known.has(scanned.track.id)) continue;
    known.add(scanned.track.id);
    const override = overrideRecords[scanned.track.path ?? ""];
    if (override) applyOverride(scanned.track, override);
    added.push(scanned.track);
    relativePathById.set(scanned.track.id, scanned.relativePath);
    trackRootById.set(scanned.track.id, root);
  }
  tracks = [...tracks, ...added];
  return added.length;
};

/**
 * 触发一次全量扫描并重建索引
 * @returns 成功标记与失败错误码
 */
export const scanLibrary = async (): Promise<{ ok: boolean; error?: ErrorCode }> => {
  await ensureLoaded();
  if (scanning) return { ok: false, error: ErrorCode.UNKNOWN };
  const granted = await ensurePermission();
  if (!granted) return { ok: false, error: ErrorCode.PERMISSION_DENIED };
  scanning = true;
  cancelRequested = false;
  ensureNativeProgressBridge();
  emitScanProgress({ phase: "scanning", total: 0, scanned: 0 });
  try {
    const result = await libraryPlugin.scan({ refresh: true });
    const { text } = await storePlugin.readText({ path: result.path });
    if (cancelRequested) return { ok: false, error: ErrorCode.UNKNOWN };
    const parsed = parseNativeTracks(text);
    observedDirs = collectObservedDirs(parsed);
    const natives = parsed.filter(inScanScope);
    const next = natives.map(buildTrack);
    relativePathById.clear();
    trackRootById.clear();
    natives.forEach((native, index) => {
      const id = next[index].id;
      const relative = native.relativePath ?? "";
      relativePathById.set(id, relative);
      trackRootById.set(id, topSegment(relative));
    });
    const mediaDirs = collectCoveredMediaDirs();
    for (const root of treeDirs) {
      if (cancelRequested) break;
      if (isShadowedTreeRoot(root, mediaDirs)) continue;
      const scannedFiles = await scanTreeRoot(root, (relativePath) =>
        isTreeFileCoveredByMedia(root, relativePath, mediaDirs, isExcluded),
      );
      for (const scanned of scannedFiles) {
        if (trackRootById.has(scanned.track.id)) continue;
        next.push(scanned.track);
        relativePathById.set(scanned.track.id, scanned.relativePath);
        trackRootById.set(scanned.track.id, root);
      }
    }
    if (cancelRequested) return { ok: false, error: ErrorCode.UNKNOWN };
    for (const track of next) {
      const override = overrideRecords[track.path ?? ""];
      if (override) applyOverride(track, override);
    }
    tracks = next;
    rebuildIndex();
    persistLibrary();
    emitScanProgress({ phase: "done", total: tracks.length, scanned: tracks.length });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[library] 扫描失败", message);
    emitScanProgress({ phase: "error", total: 0, scanned: 0, error: message });
    return { ok: false, error: ErrorCode.UNKNOWN };
  } finally {
    scanning = false;
    cancelRequested = false;
  }
};

/** 请求取消进行中的扫描，原生枚举无法中断，结果会在返回后丢弃 */
export const cancelScan = (): void => {
  if (scanning) cancelRequested = true;
};

/** 当前是否正在扫描 */
export const isScanning = (): boolean => scanning && !cancelRequested;

/** 读取全部已配置的扫描根目录，含 MediaStore 目录名与 SAF 树 uri */
export const getScanDirs = (): string[] => allRoots();

/**
 * 取根目录的展示名，树 uri 用系统给出的人可读目录名
 * @param root - MediaStore 顶层目录名或 SAF 树 uri
 * @returns 展示名
 */
export const scanRootLabel = async (root: string): Promise<string> => {
  if (!isTreeUri(root)) return root;
  const described = await describeStorageDir(root);
  return described.name || root;
};

/**
 * 取文件夹树的数据源
 * 索引里的曲目只记录相对根的位置，渲染层据此按相对路径建树，避免 content uri 被斜杠拆成一串伪目录
 * @returns 曲目位置映射与扫描根展示名
 */
export const getFolderTreeSource = (): FolderTreeSource => {
  const locations: FolderTreeSource["locations"] = {};
  const labels: Record<string, string> = {};
  const used = new Set<string>();
  for (const [id, relative] of relativePathById) {
    const root = trackRootById.get(id);
    if (!root) continue;
    locations[id] = { root, inner: innerOf(root, relative) };
    if (labels[root]) continue;
    // 多个根可能同名（内置存储与 SD 卡都有 Music），用卷路径区分，避免树节点 key 冲突
    const base = folderRootLabel(root);
    const label = used.has(base) ? treeVolumePath(root) || base : base;
    used.add(label);
    labels[root] = label;
  }
  return { locations, labels };
};

/**
 * 添加扫描目录
 * 不传地址时拉起系统目录选择器，显式传入 MediaStore 顶层目录名时直接加入
 * 已被其他根完整覆盖的地址只返回错误码，不写入索引，避免同一批文件被两个根各收一次
 * @param target - 已选定的目录地址，缺省时由系统选择器给出
 * @returns 新增的目录地址或错误码
 */
export const addScanDir = async (
  target?: string,
): Promise<{ ok: boolean; dir?: string; error?: ErrorCode }> => {
  await ensureLoaded();
  const picked = target ? { dir: target, canceled: false } : await pickStorageDirectory();
  if (picked.canceled || !picked.dir) return { ok: false, error: ErrorCode.SCAN_DIR_NOT_SELECTED };
  const uri = picked.dir;
  if (allRoots().includes(uri)) return { ok: false, error: ErrorCode.SCAN_DIR_EXISTS };
  if (!isTreeUri(uri)) {
    if (!observedDirs.includes(uri)) return { ok: false, error: ErrorCode.SCAN_DIR_NOT_FOUND };
    if (isMediaDirCoveredByTree(uri, treeDirs)) {
      return { ok: false, error: ErrorCode.SCAN_DIR_EXISTS };
    }
    scanDirs = [...scanDirs, uri];
    persistLibrary();
    return { ok: true, dir: uri };
  }
  if (treesOverlap(uri, treeDirs)) return { ok: false, error: ErrorCode.SCAN_DIR_NESTED };
  if (treeOverlapsMediaDirs(uri, scanDirs)) return { ok: false, error: ErrorCode.SCAN_DIR_NESTED };
  treeDirs = [...treeDirs, uri];
  cancelScan();
  await indexTreeRoot(uri);
  rebuildIndex();
  persistLibrary();
  return { ok: true, dir: uri };
};

/**
 * 列出添加目录弹窗的候选
 * 设备上出现过音频的 MediaStore 顶层目录可添加，已配置的根目录与已被树目录覆盖的目录标记为已添加
 * @returns 候选列表，已添加的排在后面
 */
export const listScanDirCandidates = async (): Promise<ScanDirCandidate[]> => {
  await ensureLoaded();
  const dirs = [...new Set([...scanDirs, ...observedDirs])].sort((left, right) =>
    left.localeCompare(right),
  );
  const candidates: ScanDirCandidate[] = dirs.map((dir) => ({
    id: `mediaStore|${dir}`,
    label: dir,
    uri: dir,
    added: scanDirs.includes(dir) || isMediaDirCoveredByTree(dir, treeDirs),
  }));
  for (const root of treeDirs) {
    candidates.push({
      id: `tree|${root}`,
      label: await scanRootLabel(root),
      uri: root,
      added: true,
    });
  }
  return candidates.sort((left, right) => Number(left.added) - Number(right.added));
};

/**
 * 移除扫描根目录并裁掉该根下的曲目
 * @param root - MediaStore 顶层目录名或 SAF 树 uri
 * @returns 成功标记与失败错误码
 */
export const removeScanDir = async (root: string): Promise<{ ok: boolean; error?: ErrorCode }> => {
  await ensureLoaded();
  if (!allRoots().includes(root)) return { ok: false, error: ErrorCode.SCAN_DIR_NOT_FOUND };
  cancelScan();
  const removedTree = isTreeUri(root);
  scanDirs = scanDirs.filter((item) => item !== root);
  treeDirs = treeDirs.filter((item) => item !== root);
  excludedDirs = excludedDirs.filter((item) => item.root !== root);
  pruneTracks();
  if (!removedTree) {
    // 被移除的 MediaStore 目录可能正遮挡着树目录，补回这些树目录的曲目，避免歌凭空消失
    for (const tree of treeDirs) await indexTreeRoot(tree);
    rebuildIndex();
  }
  persistLibrary();
  return { ok: true };
};

/**
 * 列出一个根下直接含音频文件的目录，供文件夹菜单展示
 * @param root - 所属根
 * @param label - 根目录自身的展示名
 * @param kind - 根的类型
 * @param entries - 收集结果的容器
 */
const collectScanEntries = (
  root: string,
  label: string,
  kind: ScanDirEntry["kind"],
  entries: ScanDirEntry[],
): void => {
  const dirs = new Set<string>();
  for (const [id, relative] of relativePathById) {
    if (trackRootById.get(id) !== root) continue;
    if (isExcluded(root, relative)) continue;
    const inner = innerOf(root, relative);
    dirs.add(inner.includes("/") ? inner.slice(0, inner.lastIndexOf("/")) : "");
  }
  for (const dir of dirs) {
    entries.push({ id: `${root}|${dir}`, label: dir === "" ? label : dir, root, dir, kind });
  }
};

/**
 * 列出文件夹菜单需要的条目，只保留直接含音频文件的目录
 * @returns 条目列表，按展示名排序
 */
export const listScanDirEntries = async (): Promise<ScanDirEntry[]> => {
  await ensureLoaded();
  const entries: ScanDirEntry[] = [];
  for (const root of scanDirs) collectScanEntries(root, root, "mediaStore", entries);
  for (const root of treeDirs) {
    collectScanEntries(root, await scanRootLabel(root), "tree", entries);
  }
  return entries.sort((left, right) => left.label.localeCompare(right.label));
};

/**
 * 移除文件夹菜单里的一个目录，根本身直接移除，子目录写入排除列表
 * @param entry - 待移除的条目
 * @returns 成功标记与失败错误码
 */
export const removeScanDirEntry = async (
  entry: ScanDirEntry,
): Promise<{ ok: boolean; error?: ErrorCode }> => {
  await ensureLoaded();
  if (entry.dir === "") return removeScanDir(entry.root);
  if (!allRoots().includes(entry.root)) return { ok: false, error: ErrorCode.SCAN_DIR_NOT_FOUND };
  excludedDirs = [...excludedDirs, { root: entry.root, dir: entry.dir }];
  pruneTracks();
  persistLibrary();
  return { ok: true };
};

/**
 * 查询树目录曲目在树内的位置，供外挂歌词等需要同目录资源的功能使用
 * @param trackId - 曲目 id
 * @returns 树 uri 与相对根的路径，MediaStore 曲目返回 null
 */
export const lookupStorageLocation = async (
  trackId: string,
): Promise<{ root: string; relativePath: string } | null> => {
  await ensureLoaded();
  const root = trackRootById.get(trackId);
  if (!root || !isTreeUri(root)) return null;
  return { root, relativePath: relativePathById.get(trackId) ?? "" };
};

/** 读取全部曲目 */
export const allTracks = async (): Promise<Track[]> => {
  await ensureLoaded();
  return withCovers([...tracks]);
};

/** 曲目总数 */
export const trackCount = async (): Promise<number> => {
  await ensureLoaded();
  return tracks.length;
};

/**
 * 取全部曲目的轻量快照，不解析封面
 * @returns 曲目数组，供统计等只读聚合使用
 */
export const allTracksLite = async (): Promise<Track[]> => {
  await ensureLoaded();
  return [...tracks];
};

/** 按 id 顺序取曲目，缺失的 id 直接跳过 */
export const tracksByIds = async (ids: string[]): Promise<Track[]> => {
  await ensureLoaded();
  const list = ids
    .map((id) => trackById.get(id))
    .filter((track): track is Track => track !== undefined);
  return withCovers(list);
};

/** 专辑聚合列表，按首次出现顺序 */
export const albumList = async (): Promise<AlbumSummary[]> => {
  await ensureLoaded();
  if (!albumCache) {
    const covers = await ensureCovers(tracks);
    const groups = new Map<string, AlbumSummary>();
    for (const track of tracks) {
      const name = track.album?.name;
      if (!name) continue;
      const cover = trackCover(track, covers);
      const existing = groups.get(name);
      if (!existing) {
        groups.set(name, { name, artist: artistLine(track.artists), cover, trackCount: 1 });
        continue;
      }
      existing.trackCount += 1;
      if (!existing.cover && cover) existing.cover = cover;
    }
    albumCache = [...groups.values()];
  }
  return albumCache;
};

/** 歌手聚合列表，按首次出现顺序，同曲重复歌手只计一次 */
export const artistList = async (): Promise<ArtistSummary[]> => {
  await ensureLoaded();
  if (!artistCache) {
    const covers = await ensureCovers(tracks);
    const groups = new Map<string, { cover?: string; ids: Set<string> }>();
    for (const track of tracks) {
      const cover = trackCover(track, covers);
      for (const name of new Set(track.artists.map((artist) => artist.name).filter(Boolean))) {
        const group = groups.get(name) ?? { cover: undefined, ids: new Set<string>() };
        group.ids.add(track.id);
        if (!group.cover && cover) group.cover = cover;
        groups.set(name, group);
      }
    }
    artistCache = [...groups.entries()].map(([name, group]) => ({
      name,
      cover: group.cover,
      trackCount: group.ids.size,
    }));
  }
  return artistCache;
};

/** 按专辑名取曲目，排序与桌面一致：音轨号缺失排后，再按路径 */
export const albumTracks = async (albumName: string): Promise<Track[]> => {
  await ensureLoaded();
  const list = tracks.filter((track) => track.album?.name === albumName);
  list.sort((left, right) => {
    if (left.track === undefined && right.track !== undefined) return 1;
    if (left.track !== undefined && right.track === undefined) return -1;
    const delta = (left.track ?? 0) - (right.track ?? 0);
    return delta !== 0 ? delta : (left.path ?? "").localeCompare(right.path ?? "");
  });
  return withCovers(list);
};

/** 按歌手名取曲目，大小写不敏感 */
export const artistTracks = async (artistName: string): Promise<Track[]> => {
  await ensureLoaded();
  const target = artistName.trim().toLowerCase();
  const list = tracks.filter((track) =>
    track.artists.some((artist) => artist.name.toLowerCase() === target),
  );
  return withCovers(list);
};

/** 文本包含判断，等价于桌面 LIKE '%q%' */
const containsText = (value: string | undefined, query: string): boolean =>
  Boolean(value && value.toLowerCase().includes(query));

/** 曲目是否命中标题 / 歌手 / 专辑 */
const matchesTrack = (track: Track, query: string): boolean =>
  containsText(track.title, query) ||
  track.artists.some((artist) => containsText(artist.name, query)) ||
  containsText(track.album?.name, query);

/**
 * 搜索曲目
 * @param query - 关键字
 * @returns 命中曲目
 */
export const searchTracks = async (query: string): Promise<Track[]> => {
  await ensureLoaded();
  const keyword = query.trim().toLowerCase();
  if (!keyword) return [];
  return withCovers(tracks.filter((track) => matchesTrack(track, keyword)));
};

/**
 * 搜索窗分组搜索，标题命中优先，数量与桌面一致
 * @param keyword - 关键字
 * @returns 歌曲 / 专辑 / 歌手三组结果
 */
export const quickSearch = async (keyword: string): Promise<LibraryQuickSearchResult> => {
  await ensureLoaded();
  const query = keyword.trim().toLowerCase();
  if (!query) return { tracks: [], albums: [], artists: [] };
  const ranked = tracks
    .filter((track) => matchesTrack(track, query))
    .sort(
      (left, right) =>
        Number(containsText(right.title, query)) - Number(containsText(left.title, query)),
    )
    .slice(0, 5);
  const albums = (await albumList()).filter((album) => containsText(album.name, query)).slice(0, 3);
  const artists = (await artistList())
    .filter((artist) => containsText(artist.name, query))
    .slice(0, 3);
  return { tracks: await withCovers(ranked), albums, artists };
};

/**
 * 随机取一首曲目
 * @returns 随机的曲目，索引为空时返回 null
 */
export const randomTrack = async (): Promise<Track | null> => {
  await ensureLoaded();
  if (!tracks.length) return null;
  const picked = tracks[Math.floor(Math.random() * tracks.length)];
  const [track] = await withCovers([picked]);
  return track;
};

/**
 * 随机取多首曲目，数量夹在 0..500
 * @param limit - 期望数量
 * @returns 随机曲目
 */
export const randomTracks = async (limit: number): Promise<Track[]> => {
  await ensureLoaded();
  const count = Math.max(0, Math.min(Math.floor(limit), RANDOM_LIMIT));
  if (!count || !tracks.length) return [];
  const pool = [...tracks];
  const picked: Track[] = [];
  while (picked.length < count && pool.length) {
    const index = Math.floor(Math.random() * pool.length);
    picked.push(pool[index]);
    pool.splice(index, 1);
  }
  return withCovers(picked);
};

/**
 * 删除曲目：申请系统删除并从索引移除
 * @param paths - 曲目路径（MediaStore content:// 或文件路径）
 * @returns 删除成功数与失败数
 */
export const deleteTracks = async (
  paths: string[],
): Promise<{ deleted: number; failed: number }> => {
  await ensureLoaded();
  const unique = [...new Set(paths.filter(Boolean))];
  if (!unique.length) return { deleted: 0, failed: 0 };
  let deleted = 0;
  const removed = new Set<string>();
  for (const path of unique) {
    const track = findByPath(path);
    if (!track) continue;
    try {
      const result = await libraryPlugin.deleteAudio({ uri: path });
      if (!result.deleted) continue;
    } catch {
      continue;
    }
    deleted += 1;
    removed.add(track.id);
  }
  if (removed.size) {
    tracks = tracks.filter((track) => !removed.has(track.id));
    for (const id of removed) {
      relativePathById.delete(id);
      trackRootById.delete(id);
    }
    rebuildIndex();
    persistLibrary();
  }
  return { deleted, failed: unique.length - deleted };
};

/**
 * 读取内嵌元数据，失败返回 null
 * @param path - 曲目路径
 * @returns 内嵌元数据
 */
const extractMeta = async (path: string): Promise<NativeTrackMeta | null> => {
  try {
    return await playerPlugin.extractMetadata({ url: path });
  } catch (error) {
    console.warn("[library] 读取元数据失败", error);
    return null;
  }
};

/** 取第一个非空文本 */
const pickText = (...values: Array<string | null | undefined>): string | undefined => {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
};

/**
 * 读取标签，内嵌元数据打底，本地覆盖表优先
 * @param path - 曲目路径
 * @returns 标签或错误码
 */
export const readTags = async (path: string): Promise<TrackTags | { error: ErrorCode }> => {
  await ensureLoaded();
  const track = findByPath(path);
  if (!track) return { error: ErrorCode.TAG_READ_FAILED };
  const override = overrideRecords[path];
  const meta = await extractMeta(path);
  return {
    title: pickText(override?.title, meta?.title, track.title),
    artist: pickText(override?.artist, meta?.artist, artistLine(track.artists)),
    album: pickText(override?.album, meta?.album, track.album?.name),
    albumArtist: pickText(override?.albumArtist),
    year: override?.year ?? track.year,
    genre: override?.genre ?? track.genre,
    trackNumber: override?.trackNumber ?? track.track,
    discNumber: override?.discNumber ?? track.disc,
    lyrics: pickText(override?.lyrics, meta?.lyrics),
    hasCover: Boolean(override?.cover ?? meta?.coverPath ?? track.cover),
  };
};

/** 把编辑请求合并进覆盖记录，undefined 表示不修改 */
const mergeOverride = (path: string, edit: TagEditRequest): TagOverride => {
  const next: TagOverride = { ...(overrideRecords[path] ?? {}) };
  if (edit.title !== undefined) next.title = edit.title || undefined;
  if (edit.artist !== undefined) next.artist = edit.artist || undefined;
  if (edit.album !== undefined) next.album = edit.album || undefined;
  if (edit.albumArtist !== undefined) next.albumArtist = edit.albumArtist || undefined;
  if (edit.year !== undefined) next.year = edit.year || undefined;
  if (edit.genre !== undefined) next.genre = edit.genre || undefined;
  if (edit.trackNumber !== undefined) next.trackNumber = edit.trackNumber || undefined;
  if (edit.discNumber !== undefined) next.discNumber = edit.discNumber || undefined;
  if (edit.lyrics !== undefined) next.lyrics = edit.lyrics || undefined;
  if (edit.coverPath !== undefined) {
    next.cover = edit.coverPath
      ? (pendingCoverUploads.get(edit.coverPath) ?? next.cover)
      : undefined;
  }
  if (edit.coverUrl) next.cover = edit.coverUrl;
  return next;
};

/**
 * 写入标签，Android 无 TagLib，只更新本地覆盖表与内存曲目
 * @param edits - 编辑请求列表
 * @returns 每首曲目的写入结果
 */
export const writeTags = async (edits: TagEditRequest[]): Promise<TagWriteOutcome[]> => {
  await ensureLoaded();
  const outcomes: TagWriteOutcome[] = edits.map((edit) => {
    const track = findByPath(edit.path);
    if (!track) return { path: edit.path, success: false, error: ErrorCode.TAG_WRITE_FAILED };
    const override = mergeOverride(edit.path, edit);
    const cover = override.cover;
    if (cover && cover.length > MAX_OVERRIDE_COVER) {
      return { path: edit.path, success: false, error: ErrorCode.TAG_WRITE_FAILED };
    }
    overrideRecords[edit.path] = override;
    applyOverride(track, override);
    if (edit.coverPath) pendingCoverUploads.delete(edit.coverPath);
    return { path: edit.path, success: true, track };
  });
  await persistOverrides();
  persistLibrary();
  return outcomes;
};

/**
 * 打开系统文件选择器选择封面图片
 * @returns 合成路径与预览 dataUrl，取消或超限返回错误码
 */
export const pickCoverImage = async (): Promise<
  { path: string; dataUrl: string } | { error: ErrorCode }
> => {
  const file = await chooseImageFile();
  if (!file) return { error: ErrorCode.FILE_NOT_SELECTED };
  if (file.size > MAX_COVER_BYTES) return { error: ErrorCode.TAG_WRITE_FAILED };
  try {
    const dataUrl = await readImage(file);
    const path = `upload://${fingerprint(`${file.name}:${file.size}:${file.lastModified}`)}`;
    pendingCoverUploads.set(path, dataUrl);
    return { path, dataUrl };
  } catch (error) {
    console.warn("[library] 封面读取失败", error);
    return { error: ErrorCode.TAG_WRITE_FAILED };
  }
};

/** 弹出隐藏的 file input 并等待用户选择，取消时返回 null */
const chooseImageFile = (): Promise<File | null> =>
  new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.style.display = "none";
    document.body.appendChild(input);
    let settled = false;
    const finish = (file: File | null): void => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", () => finish(input.files?.[0] ?? null), { once: true });
    input.click();
    // 系统选择器关闭后 WebView 重新获得焦点，此时无文件即视为取消
    window.addEventListener(
      "focus",
      () =>
        window.setTimeout(() => {
          if (!settled) finish(input.files?.[0] ?? null);
        }, 400),
      { once: true },
    );
  });

/**
 * 读取图片为 dataUrl
 * @param file - 图片文件
 * @returns base64 dataUrl
 */
const readImage = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("READ_FAILED"));
    reader.readAsDataURL(file);
  });

/** 归一化歌手名，与桌面 MusicBrainz 缓存键一致 */
const normalizeArtistName = (name: string): string => name.trim().toLowerCase();

/** 读取头像索引 */
const readAvatarTable = async (): Promise<Record<string, string>> => {
  const table = await readDataJson<Record<string, string>>(await dataFilePath("avatars.json"));
  return table && typeof table === "object" ? table : {};
};

/** 写入头像索引 */
const persistAvatarTable = async (table: Record<string, string>): Promise<void> => {
  try {
    await writeDataJson(await dataFilePath("avatars.json"), table);
  } catch (error) {
    console.warn("[library] 头像索引保存失败", error);
  }
};

/** 读取头像未命中标记的时间 */
const readMissMarker = async (path: string): Promise<number | null> => {
  const marker = await readDataJson<{ at: number }>(path);
  return marker?.at ?? null;
};

/** 写入头像未命中标记 */
const writeMissMarker = async (path: string): Promise<void> => {
  try {
    await writeDataJson(path, { at: Date.now() });
  } catch (error) {
    console.warn("[library] 头像标记写入失败", error);
  }
};

/**
 * 通过 MusicBrainz + TheAudioDB 查歌手头像 URL
 * @param name - 歌手名
 * @returns 头像图片 URL，未找到为 null
 */
const lookupAvatarUrl = async (name: string): Promise<string | null> => {
  try {
    const search = await requestJson<MusicBrainzSearch>({
      url: `https://musicbrainz.org/ws/2/artist/?query=artist:${encodeURIComponent(name)}&fmt=json&limit=1`,
      headers: HTTP_HEADERS,
    });
    const mbid = search.artists?.[0]?.id;
    if (!mbid) return null;
    const detail = await requestJson<TheAudioDbResponse>({
      url: `https://www.theaudiodb.com/api/v1/json/2/artist-mb.php?i=${encodeURIComponent(mbid)}`,
      headers: HTTP_HEADERS,
    });
    const entry = detail.artists?.[0];
    return entry?.strArtistThumb || entry?.strArtistFanart || null;
  } catch (error) {
    console.warn("[library] 歌手头像查询失败", error);
    return null;
  }
};

/**
 * 拉取并缓存单个歌手头像
 * @param name - 歌手名
 * @param key - 归一化后的缓存键
 * @returns 可渲染地址，未找到为 null
 */
const resolveArtistAvatar = async (name: string, key: string): Promise<string | null> => {
  const markerPath = joinPath(await appPaths(), "artists", `${fingerprint(key)}.miss`);
  const missedAt = await readMissMarker(markerPath);
  if (missedAt !== null && Date.now() - missedAt < AVATAR_MISS_TTL) return null;
  const remote = await lookupAvatarUrl(name);
  if (!remote) {
    await writeMissMarker(markerPath);
    return null;
  }
  try {
    const response = await httpPlugin.request({
      url: remote,
      headers: HTTP_HEADERS,
      saveTo: { filename: `avatar-${fingerprint(key)}`, suffix: ".jpg" },
    });
    if (!response.savedPath) {
      await writeMissMarker(markerPath);
      return null;
    }
    const table = await readAvatarTable();
    table[key] = response.savedPath;
    await persistAvatarTable(table);
    return renderablePath(response.savedPath);
  } catch (error) {
    console.warn("[library] 歌手头像下载失败", error);
    await writeMissMarker(markerPath);
    return null;
  }
};

/**
 * 获取歌手头像，命中磁盘缓存时直接返回
 * @param artistName - 歌手名
 * @returns 可渲染地址，未找到为 null
 */
export const fetchArtistAvatar = async (artistName: string): Promise<string | null> => {
  const name = artistName.trim();
  if (!name) return null;
  const key = normalizeArtistName(name);
  const table = await readAvatarTable();
  const cachedPath = table[key];
  if (cachedPath) {
    const { exists } = await storePlugin.exists({ path: cachedPath });
    if (exists) return renderablePath(cachedPath);
    delete table[key];
    await persistAvatarTable(table);
  }
  const pending = avatarInFlight.get(key);
  if (pending) return pending;
  const task = resolveArtistAvatar(name, key);
  avatarInFlight.set(key, task);
  try {
    return await task;
  } finally {
    avatarInFlight.delete(key);
  }
};

/**
 * 批量预取歌手头像
 * @param artistNames - 歌手名列表
 * @returns 归一化歌手名到可渲染地址的映射
 */
export const prefetchArtistAvatars = async (
  artistNames: string[],
): Promise<Record<string, string>> => {
  const names = [...new Set(artistNames.map((name) => name.trim()).filter(Boolean))];
  const result: Record<string, string> = {};
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < names.length) {
      const name = names[cursor];
      cursor += 1;
      const url = await fetchArtistAvatar(name).catch(() => null);
      if (url) result[normalizeArtistName(name)] = url;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PREFETCH_CONCURRENCY, names.length) }, () => worker()),
  );
  return result;
};

/**
 * 判断曲目是否仍在索引中
 * @param trackId - 曲目 id
 * @returns 是否存在
 */
export const hasTrack = (trackId: string): boolean => trackById.has(trackId);
