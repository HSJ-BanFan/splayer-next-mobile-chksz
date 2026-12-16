/**
 * 酷狗资源歌曲归一化
 *
 * 与 electron/main/apis/kugou/core/song.ts 的字段规则保持一致，
 * 把专辑、歌手等列表接口返回的扁平歌曲结构转成渲染层使用的 KGSong
 */

import type { KGSong, Quality } from "@shared/types/platform/kugou";
import { isExplicitLabel, stripExplicitLabel } from "@shared/utils/explicit";
import { decodeName, fillCover } from "./config";

/** 酷狗音频信息，含音质 hash 与大小 */
export interface KGAudioInfo {
  hash?: string;
  hash_128?: string;
  hash_320?: string;
  hash_flac?: string;
  hash_high?: string;
  filesize?: number;
  filesize_128?: number;
  filesize_320?: number;
  filesize_flac?: number;
  filesize_high?: number;
  duration?: number;
  duration_128?: number;
  duration_320?: number;
  duration_flac?: number;
  duration_high?: number;
  timelength?: number;
  timelength_128?: number;
  timelength_320?: number;
  timelength_flac?: number;
  timelength_high?: number;
}

/** 列表接口的歌曲结构 */
export interface KGResourceSong {
  base?: {
    audio_id?: number;
    audio_name?: string;
    album_id?: string | number;
    author_name?: string;
    album_audio_id?: number;
  };
  audio_info?: KGAudioInfo;
  authors?: Array<{ author_id?: string | number; author_name?: string }>;
  album_info?: { album_name?: string; cover?: string };
  /** 碟片信息，disc 从 1 开始 */
  extend?: { disc?: number; cd_name?: string };
  trans_param?: { union_cover?: string; songname_suffix?: string };
  deprecated?: {
    pay_type?: number;
    pkg_price?: number;
    price?: number;
    feetype?: number;
  };
  copyright?: { privilege?: number };
}

/** 集合接口已知的专辑补充字段 */
interface SongDefaults {
  albumId?: string;
  albumName?: string;
  albumArtist?: string;
  cover?: string;
  year?: number;
  track?: number;
}

/**
 * 把资源歌曲归一化为统一的 KGSong
 * @param raw - 适配后的歌曲结构
 * @param defaults - 集合中已知的专辑信息
 * @returns 时长为毫秒的酷狗歌曲
 */
export const normalizeKGSong = (raw: KGResourceSong, defaults: SongDefaults = {}): KGSong => {
  const base = raw.base ?? {};
  const audio = raw.audio_info ?? {};
  const cover = raw.album_info?.cover || raw.trans_param?.union_cover || defaults.cover;
  const duration =
    audio.timelength_128 ||
    audio.timelength ||
    audio.timelength_320 ||
    audio.timelength_flac ||
    audio.timelength_high ||
    audio.duration_128 ||
    audio.duration ||
    audio.duration_320 ||
    audio.duration_flac ||
    audio.duration_high ||
    0;
  const hashes: Partial<Record<Quality, string>> = {};
  const sizes: Partial<Record<Quality, number>> = {};
  const variants: Array<[Quality, string | undefined, number | undefined]> = [
    ["128k", audio.hash_128 || audio.hash, audio.filesize_128 || audio.filesize],
    ["320k", audio.hash_320, audio.filesize_320],
    ["flac", audio.hash_flac, audio.filesize_flac],
    ["flac24bit", audio.hash_high, audio.filesize_high],
  ];
  for (const [quality, hash, size] of variants) {
    if (hash && size) {
      hashes[quality] = hash;
      sizes[quality] = size;
    }
  }

  const authors = raw.authors?.filter((author) => author.author_name);
  const artists = authors?.length
    ? authors.map((author) => ({
        id: author.author_id || undefined,
        name: decodeName(author.author_name),
      }))
    : (base.author_name || "")
        .split("、")
        .filter(Boolean)
        .map((name) => ({ id: undefined, name: decodeName(name.trim()) }));
  const hash = audio.hash_128 || audio.hash || "";
  const rawName = decodeName(base.audio_name);
  const explicit = isExplicitLabel(raw.trans_param?.songname_suffix) || isExplicitLabel(rawName);

  return {
    id: String(base.audio_id || hash),
    audioId: base.audio_id ?? 0,
    albumAudioId: base.album_audio_id,
    hash,
    name: explicit ? stripExplicitLabel(rawName) : rawName,
    explicit: explicit || undefined,
    artist: artists.map((artist) => artist.name).join(" / "),
    artistId: artists[0]?.id,
    artists,
    album: decodeName(raw.album_info?.album_name || defaults.albumName),
    albumId: Number(base.album_id) > 0 ? String(base.album_id) : (defaults.albumId ?? ""),
    disc: raw.extend?.disc || undefined,
    discTitle: decodeName(raw.extend?.cd_name) || undefined,
    track: defaults.track && defaults.track > 0 ? defaults.track : undefined,
    year: defaults.year,
    albumArtist: defaults.albumArtist || undefined,
    cover: fillCover(cover, 300),
    coverOriginal: fillCover(cover, 480),
    interval: duration / 1000,
    duration,
    qualities: Object.keys(hashes) as Quality[],
    hashes,
    sizes,
    pay: {
      payplay: raw.deprecated?.pay_type ?? 0,
      privilege: raw.copyright?.privilege,
      pkg_price: raw.deprecated?.pkg_price,
      price: raw.deprecated?.price,
      feetype: raw.deprecated?.feetype,
    },
  };
};
