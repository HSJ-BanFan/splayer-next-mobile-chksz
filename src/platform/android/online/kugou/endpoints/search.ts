/**
 * 酷狗多分类搜索
 *
 * 单曲走 mobilecdn 的公开接口（字段带封面与音质分级），失败兜底 songsearch；
 * 专辑、歌手、歌单走网关 complexsearch，需要 Android 签名与 x-router 路由头
 */

import type {
  KGAlbumItem,
  KGArtistItem,
  KGPlaylistItem,
  KGSong,
  Quality,
} from "@shared/types/platform/kugou";
import { isExplicitLabel, stripExplicitLabel } from "@shared/utils/explicit";
import type { PlatformModule } from "../../http";
import {
  KG_MOBILE_CDN_URL,
  KG_SEARCH_URL,
  decodeName,
  fillCover,
  formatMobileArtist,
  formatSingerName,
} from "../config";
import { safeErrorSummary } from "../../safeLog";
import { kgGatewayRequest, kgRequest } from "../request";

/** mobilecdn 单曲字段 */
export interface MobileSong {
  hash?: string;
  audio_id?: number;
  album_audio_id?: number;
  songname?: string;
  filename?: string;
  singername?: string;
  album_id?: string | number;
  album_name?: string;
  duration?: number;
  filesize?: number;
  "320hash"?: string;
  "320filesize"?: number;
  sqhash?: string;
  sqfilesize?: number;
  hires_hash?: string;
  hires_filesize?: number;
  reshash?: string;
  resfilesize?: number;
  pay_type?: number;
  privilege?: number;
  feetype?: number;
  pkg_price?: number;
  price?: number;
  group?: MobileSong[];
  trans_param?: { union_cover?: string; songname_suffix?: string };
}

/** mobilecdn 响应 */
interface MobileResponse {
  data?: { total?: number; info?: MobileSong[] };
}

/** songsearch 单曲字段 */
export interface LegacySong {
  Audioid: number;
  MixSongID?: number;
  AlbumAudioId?: number;
  SongName: string;
  Singers?: Array<{ id?: number | string; name?: string }>;
  AlbumName?: string;
  AlbumID?: number | string;
  Duration: number;
  FileHash: string;
  FileSize: number;
  HQFileHash?: string;
  HQFileSize?: number;
  SQFileHash?: string;
  SQFileSize?: number;
  ResFileHash?: string;
  ResFileSize?: number;
  PayType?: number;
  Privilege?: number;
  PkgPrice?: number;
  Price?: number;
  Grp?: LegacySong[];
}

/** songsearch 响应 */
interface LegacyResponse {
  data?: { total?: number; lists?: LegacySong[] };
}

/** 网关搜索响应 */
interface GatewaySearchResponse<T> {
  data?: { total?: number; lists?: T[]; info?: T[] };
}

/** 网关专辑字段 */
interface RawAlbum {
  albumid?: number | string;
  albumname?: string;
  singer?: string;
  singers?: Array<{ id?: number; name?: string }>;
  singerid?: number | string;
  singerids?: Array<number | string>;
  img?: string;
  songcount?: number;
  publish_time?: string;
  intro?: string;
}

/** 网关歌手字段 */
interface RawAuthor {
  AuthorId?: number | string;
  AuthorName?: string;
  Avatar?: string;
  FirstFrameImage?: string;
  AlbumCount?: number;
  AudioCount?: number;
  FansNum?: number;
}

/** 网关歌单字段 */
interface RawSpecial {
  specialid?: number | string;
  gid?: string;
  specialname?: string;
  img?: string;
  nickname?: string;
  song_count?: number;
  play_count?: number | string;
  total_play_count?: number | string;
}

/**
 * 由各档 hash 与大小拼出可用音质
 * @param hashes - 音质到 hash 的映射
 * @returns 音质列表
 */
const qualitiesOf = (hashes: Partial<Record<Quality, string>>): Quality[] =>
  Object.keys(hashes) as Quality[];

/**
 * 归一化 mobilecdn 单曲
 * @param raw - 上游字段
 * @returns 跨平台歌曲结构
 */
export const normalizeMobile = (raw: MobileSong): KGSong => {
  const sizes: Partial<Record<Quality, number>> = {};
  const hashes: Partial<Record<Quality, string>> = {};
  if (raw.filesize && raw.hash) {
    sizes["128k"] = raw.filesize;
    hashes["128k"] = raw.hash;
  }
  if (raw["320filesize"] && raw["320hash"]) {
    sizes["320k"] = raw["320filesize"];
    hashes["320k"] = raw["320hash"];
  }
  if (raw.sqfilesize && raw.sqhash) {
    sizes.flac = raw.sqfilesize;
    hashes.flac = raw.sqhash;
  }
  const hiResSize = raw.hires_filesize ?? raw.resfilesize;
  const hiResHash = raw.hires_hash ?? raw.reshash;
  if (hiResSize && hiResHash) {
    sizes.flac24bit = hiResSize;
    hashes.flac24bit = hiResHash;
  }

  const interval = raw.duration ?? 0;
  const artist = formatMobileArtist(raw.singername);
  const rawName = decodeName(raw.songname || raw.filename || "");
  const explicit = isExplicitLabel(raw.trans_param?.songname_suffix) || isExplicitLabel(rawName);

  return {
    id: String(raw.audio_id || raw.hash || ""),
    audioId: raw.audio_id ?? 0,
    albumAudioId: raw.album_audio_id,
    hash: raw.hash ?? "",
    name: explicit ? stripExplicitLabel(rawName) : rawName,
    explicit: explicit || undefined,
    artist,
    artists: artist ? artist.split(" / ").map((name) => ({ id: name, name })) : [],
    album: decodeName(raw.album_name ?? ""),
    albumId: raw.album_id ?? "",
    albumCover: fillCover(raw.trans_param?.union_cover, 300),
    albumCoverOriginal: fillCover(raw.trans_param?.union_cover, 480),
    cover: fillCover(raw.trans_param?.union_cover, 300),
    coverOriginal: fillCover(raw.trans_param?.union_cover, 480),
    interval,
    duration: interval * 1000,
    qualities: qualitiesOf(hashes),
    hashes,
    sizes,
    pay: {
      payplay: raw.pay_type ?? 0,
      privilege: raw.privilege ?? 0,
      feetype: raw.feetype ?? 0,
      pkg_price: raw.pkg_price ?? 0,
      price: raw.price ?? 0,
    },
  };
};

/**
 * 归一化 songsearch 单曲
 * @param raw - 上游字段
 * @returns 跨平台歌曲结构
 */
export const normalizeLegacy = (raw: LegacySong): KGSong => {
  const sizes: Partial<Record<Quality, number>> = {};
  const hashes: Partial<Record<Quality, string>> = {};
  if (raw.FileSize && raw.FileHash) {
    sizes["128k"] = raw.FileSize;
    hashes["128k"] = raw.FileHash;
  }
  if (raw.HQFileSize && raw.HQFileHash) {
    sizes["320k"] = raw.HQFileSize;
    hashes["320k"] = raw.HQFileHash;
  }
  if (raw.SQFileSize && raw.SQFileHash) {
    sizes.flac = raw.SQFileSize;
    hashes.flac = raw.SQFileHash;
  }
  if (raw.ResFileSize && raw.ResFileHash) {
    sizes.flac24bit = raw.ResFileSize;
    hashes.flac24bit = raw.ResFileHash;
  }

  const singers = raw.Singers ?? [];
  const artist = formatSingerName(singers);
  const rawName = decodeName(raw.SongName);
  const explicit = isExplicitLabel(rawName);

  return {
    id: String(raw.Audioid || raw.FileHash || ""),
    audioId: raw.Audioid,
    albumAudioId: raw.MixSongID ?? raw.AlbumAudioId,
    hash: raw.FileHash,
    name: explicit ? stripExplicitLabel(rawName) : rawName,
    explicit: explicit || undefined,
    artist,
    artists: singers.length
      ? singers.map((singer) => ({
          id: singer.id !== undefined ? String(singer.id) : singer.name || undefined,
          name: decodeName(singer.name || ""),
        }))
      : artist
        ? [{ id: artist, name: artist }]
        : [],
    album: decodeName(raw.AlbumName ?? ""),
    albumId: raw.AlbumID ?? "",
    cover: undefined,
    interval: raw.Duration,
    duration: raw.Duration * 1000,
    qualities: qualitiesOf(hashes),
    hashes,
    sizes,
    pay: {
      payplay: raw.PayType ?? 0,
      privilege: raw.Privilege ?? 0,
      pkg_price: raw.PkgPrice ?? 0,
      price: raw.Price ?? 0,
    },
  };
};

/**
 * 用 mobilecdn 搜索单曲
 * @param keywords - 搜索关键词
 * @param page - 页码
 * @param limit - 每页条数
 * @returns 歌曲列表与总数
 */
const searchSongsByMobile = async (keywords: string, page: number, limit: number) => {
  const url = `${KG_MOBILE_CDN_URL}?keyword=${encodeURIComponent(keywords)}&page=${page}&pagesize=${limit}&format=json&showtype=1`;
  const body = await kgRequest<MobileResponse>(url);
  const songs: KGSong[] = [];
  const seen = new Set<string>();
  for (const item of body.data?.info ?? []) {
    for (const raw of [item, ...(item.group ?? [])]) {
      const key = `${raw.audio_id ?? ""}_${raw.hash ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      songs.push(normalizeMobile(raw));
    }
  }
  return { total: body.data?.total ?? songs.length, songs };
};

/**
 * 用 songsearch 兜底搜索单曲
 * @param keywords - 搜索关键词
 * @param page - 页码
 * @param limit - 每页条数
 * @returns 歌曲列表与总数
 */
const searchSongsByLegacy = async (keywords: string, page: number, limit: number) => {
  const url =
    `${KG_SEARCH_URL}?keyword=${encodeURIComponent(keywords)}&page=${page}&pagesize=${limit}` +
    "&userid=0&clientver=&platform=WebFilter&filter=2&iscorrection=1&privilege_filter=0&area_code=1";
  const body = await kgRequest<LegacyResponse>(url);
  const songs: KGSong[] = [];
  const seen = new Set<string>();
  for (const item of body.data?.lists ?? []) {
    for (const raw of [item, ...(item.Grp ?? [])]) {
      const key = `${raw.Audioid}_${raw.FileHash}`;
      if (seen.has(key)) continue;
      seen.add(key);
      songs.push(normalizeLegacy(raw));
    }
  }
  return { total: body.data?.total ?? songs.length, songs };
};

/**
 * 搜索单曲，mobilecdn 拿不到结果时换 songsearch
 * @param keywords - 搜索关键词
 * @param page - 页码
 * @param limit - 每页条数
 * @returns 歌曲列表与总数
 */
const searchSongs = async (keywords: string, page: number, limit: number) => {
  try {
    const result = await searchSongsByMobile(keywords, page, limit);
    if (result.songs.length > 0) return result;
  } catch (error) {
    console.warn("[kugou] mobilecdn 搜索失败，改用 songsearch", safeErrorSummary(error));
  }
  return searchSongsByLegacy(keywords, page, limit);
};

/**
 * 搜索专辑
 * @param keywords - 搜索关键词
 * @param page - 页码
 * @param limit - 每页条数
 * @returns 专辑列表与总数
 */
const searchAlbums = async (keywords: string, page: number, limit: number) => {
  const response = await kgGatewayRequest<GatewaySearchResponse<RawAlbum>>("/v1/search/album", {
    params: {
      keyword: keywords,
      page,
      pagesize: limit,
      platform: "AndroidFilter",
      iscorrection: 1,
      albumhide: 0,
      nocollect: 0,
    },
    headers: { "x-router": "complexsearch.kugou.com" },
  });
  const rawList = response.data?.lists ?? response.data?.info ?? [];
  const albums: KGAlbumItem[] = rawList.map((raw) => {
    const singer =
      raw.singer ||
      (raw.singers ?? [])
        .map((item) => item.name)
        .filter(Boolean)
        .join(" / ");
    const artistId = raw.singerid || raw.singerids?.[0];
    return {
      id: String(raw.albumid ?? ""),
      name: decodeName(raw.albumname),
      cover: fillCover(raw.img, 300),
      artist: decodeName(singer),
      artistId: artistId !== undefined ? String(artistId) : undefined,
      trackCount: raw.songcount ?? 0,
      publishTime: raw.publish_time,
      intro: raw.intro,
    };
  });
  return { total: response.data?.total ?? albums.length, albums };
};

/**
 * 搜索歌手
 * @param keywords - 搜索关键词
 * @param page - 页码
 * @param limit - 每页条数
 * @returns 歌手列表与总数
 */
const searchArtists = async (keywords: string, page: number, limit: number) => {
  const response = await kgGatewayRequest<GatewaySearchResponse<RawAuthor>>("/v1/search/author", {
    params: {
      keyword: keywords,
      page,
      pagesize: limit,
      platform: "AndroidFilter",
      iscorrection: 1,
    },
    headers: { "x-router": "complexsearch.kugou.com" },
  });
  const rawList = response.data?.lists ?? response.data?.info ?? [];
  const artists: KGArtistItem[] = rawList.map((raw) => ({
    id: String(raw.AuthorId ?? ""),
    name: decodeName(raw.AuthorName),
    cover: fillCover(raw.Avatar || raw.FirstFrameImage, 300),
    albumCount: raw.AlbumCount ?? 0,
    songCount: raw.AudioCount ?? 0,
    fansCount: raw.FansNum ?? 0,
  }));
  return { total: response.data?.total ?? artists.length, artists };
};

/**
 * 搜索歌单
 * @param keywords - 搜索关键词
 * @param page - 页码
 * @param limit - 每页条数
 * @returns 歌单列表与总数
 */
const searchPlaylists = async (keywords: string, page: number, limit: number) => {
  const response = await kgGatewayRequest<GatewaySearchResponse<RawSpecial>>("/v1/search/special", {
    params: {
      keyword: keywords,
      page,
      pagesize: limit,
      platform: "AndroidFilter",
      iscorrection: 1,
    },
    headers: { "x-router": "complexsearch.kugou.com" },
  });
  const rawList = response.data?.lists ?? response.data?.info ?? [];
  const playlists: KGPlaylistItem[] = rawList.map((raw) => ({
    id: String(raw.gid || raw.specialid || ""),
    name: decodeName(raw.specialname),
    cover: fillCover(raw.img, 300),
    creator: decodeName(raw.nickname),
    trackCount: raw.song_count ?? 0,
    playCount: Number(raw.play_count || raw.total_play_count || 0),
  }));
  return { total: response.data?.total ?? playlists.length, playlists };
};

/**
 * 搜索入口
 * @param params - `{ keywords, type = 0, page = 1, limit = 30 }`，type 与主进程一致
 * @returns `{ total, songs | albums | artists | playlists }`
 */
export const kgSearch: PlatformModule = async (params) => {
  const {
    keywords = "",
    page = 1,
    limit = 30,
    type = 0,
  } = params as { keywords?: string; page?: number; limit?: number; type?: number | string };
  if (!keywords)
    return { status: 200, body: { code: 400, total: 0, message: "keywords required" } };

  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.max(1, Number(limit) || 30);
  const query = String(keywords);
  const result =
    type === 0 || type === "song"
      ? await searchSongs(query, pageNum, limitNum)
      : type === 8 || type === "album"
        ? await searchAlbums(query, pageNum, limitNum)
        : type === 9 || type === "artist" || type === "author"
          ? await searchArtists(query, pageNum, limitNum)
          : type === 2 || type === "playlist" || type === "special"
            ? await searchPlaylists(query, pageNum, limitNum)
            : null;
  if (!result) {
    return { status: 200, body: { code: 400, total: 0, message: `不支持的搜索类型：${type}` } };
  }
  return { status: 200, body: { code: 200, ...result } };
};
