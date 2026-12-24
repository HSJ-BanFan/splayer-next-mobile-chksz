import { Capacitor } from "@capacitor/core";
import type { TrackSource } from "@shared/types/player";
import { resolveStreamingPlaybackSource } from "../adapters/streaming";
import { httpPlugin } from "../plugins/http";
import { storePlugin } from "../plugins/store";
import type { CacheApi } from "../types";
import { removePath } from "./json-file";
import { readJsonStorage, writeJsonStorage } from "./local-storage";
import { cachePath } from "./paths";

/** 索引在 localStorage 中的键 */
const INDEX_KEY = "splayer:song-cache";

/** 歌曲缓存子目录 */
const SONG_DIR = "songs";

/** 索引最多保留的条目数，超出按最后访问时间淘汰 */
const MAX_ENTRIES = 400;

/** 从地址推断文件后缀时的候选集合，避免把查询串当成后缀 */
const AUDIO_SUFFIXES = [".mp3", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".wav"];

/** 单条缓存记录 */
interface SongCacheEntry {
  /** 落盘后的绝对路径 */
  path: string;
  /** 文件字节数 */
  size: number;
  /** 最后访问时间戳 */
  at: number;
}

/** 缓存索引，键为渲染层给出的 cacheKey */
type SongCacheIndex = Record<string, SongCacheEntry>;

/** 已请求取消的 cacheKey，请求返回后即清理 */
const cancelled = new Set<string>();

/**
 * 把 cacheKey 压成短文件名，避免非法字符与过长路径
 * @param key - 缓存键
 * @returns base36 哈希串
 */
const hashKey = (key: string): string => {
  let hash = 5381;
  for (let index = 0; index < key.length; index++) {
    hash = ((hash << 5) + hash + key.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
};

/**
 * 从音频地址推断后缀
 * @param url - 音频地址
 * @returns 命中的后缀，未命中时为空串
 */
const audioSuffix = (url: string): string => {
  const path = url.split("?")[0].toLowerCase();
  return AUDIO_SUFFIXES.find((suffix) => path.endsWith(suffix)) ?? "";
};

/**
 * 读取缓存索引
 * @returns 索引对象
 */
const readIndex = (): SongCacheIndex => readJsonStorage<SongCacheIndex>(INDEX_KEY) ?? {};

/**
 * 写入缓存索引
 * @param index - 索引对象
 */
const writeIndex = (index: SongCacheIndex): void => writeJsonStorage(INDEX_KEY, index);

/**
 * 按最后访问时间淘汰超量条目
 * @param index - 索引对象，会被原地修改
 */
const trimIndex = (index: SongCacheIndex): void => {
  const keys = Object.keys(index);
  if (keys.length <= MAX_ENTRIES) return;
  keys
    .sort((a, b) => index[a].at - index[b].at)
    .slice(0, keys.length - MAX_ENTRIES)
    .forEach((key) => {
      void removePath(index[key].path);
      delete index[key];
    });
};

/**
 * 查询歌曲缓存
 * @param cacheKey - 渲染层给出的缓存键
 * @returns 可被 WebView 播放的同源地址，未命中时为 null
 */
const lookup = async (cacheKey: string): Promise<string | null> => {
  const index = readIndex();
  const entry = index[cacheKey];
  if (!entry) return null;
  const { exists } = await storePlugin.exists({ path: entry.path });
  if (!exists) {
    delete index[cacheKey];
    writeIndex(index);
    return null;
  }
  entry.at = Date.now();
  writeIndex(index);
  return Capacitor.convertFileSrc(entry.path);
};

/**
 * 拉取并落盘歌曲
 *
 * 第三方地址必须经原生 HTTP 插件，落盘后由 `convertFileSrc` 换成本地可播放地址
 * @param cacheKey - 渲染层给出的缓存键
 * @param _source - 曲目来源，仅用于未来按来源分目录
 * @param streamUrl - 音频地址
 * @returns 可播放地址，失败或取消时为 null
 */
const fetchToCache = async (
  cacheKey: string,
  _source: TrackSource,
  streamUrl: string,
): Promise<string | null> => {
  const cached = await lookup(cacheKey);
  if (cached) return cached;
  cancelled.delete(cacheKey);
  try {
    let url = streamUrl;
    let headers: Record<string, string> | undefined;
    // 流媒体占位地址必须先换成带鉴权的真实地址，原生 HTTP 插件不认识 streaming:// 协议
    if (streamUrl.startsWith("streaming://")) {
      const resolved = await resolveStreamingPlaybackSource(streamUrl);
      url = resolved.url;
      if (Object.keys(resolved.headers).length > 0) headers = resolved.headers;
    }
    const response = await httpPlugin.request({
      url,
      ...(headers ? { headers } : {}),
      saveTo: { filename: `song-${hashKey(cacheKey)}`, suffix: audioSuffix(url) },
    });
    const savedPath = response.savedPath;
    if (!savedPath) return null;
    // 仅允许 2xx 且非文本/HTML/JSON/XML 错误页入库，避免 403/404/500 响应永久污染歌曲缓存
    const contentType = String(
      Object.entries(response.headers ?? {}).find(
        ([key]) => key.toLowerCase() === "content-type",
      )?.[1] ?? "",
    ).toLowerCase();
    const isErrorPayload =
      contentType.startsWith("text/") ||
      contentType.includes("json") ||
      contentType.includes("xml") ||
      contentType.includes("html");
    if (response.status < 200 || response.status >= 300 || isErrorPayload) {
      await removePath(savedPath);
      return null;
    }
    if (cancelled.has(cacheKey)) {
      await removePath(savedPath);
      return null;
    }
    const index = readIndex();
    index[cacheKey] = { path: savedPath, size: 0, at: Date.now() };
    trimIndex(index);
    writeIndex(index);
    return Capacitor.convertFileSrc(savedPath);
  } catch (error) {
    console.warn("[android] 缓存歌曲失败", error);
    return null;
  } finally {
    cancelled.delete(cacheKey);
  }
};

/**
 * 请求取消某次缓存拉取
 *
 * 原生请求无法中断，这里只做标记，响应返回后丢弃已落盘的文件
 * @param cacheKey - 渲染层给出的缓存键
 */
const cancelFetch = async (cacheKey: string): Promise<void> => {
  cancelled.add(cacheKey);
};

/**
 * 清空歌曲缓存
 */
const clearSongCache = async (): Promise<void> => {
  const index = readIndex();
  await Promise.all(Object.values(index).map((entry) => removePath(entry.path)));
  writeIndex({});
  await removePath(await cachePath(SONG_DIR));
};

/**
 * 歌曲缓存分组
 */
export const songCache: CacheApi["song"] = {
  lookup,
  fetch: fetchToCache,
  cancel: cancelFetch,
};

export { clearSongCache };
