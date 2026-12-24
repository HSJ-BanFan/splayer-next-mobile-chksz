import type { NeteaseSong } from "@shared/types/platform/netease";
import type { KGSong } from "@shared/types/platform/kugou";
import type { QMSong } from "@shared/types/platform/qqmusic";
import type { MgRawSong } from "@shared/types/platform/migu";
import type { KwRawSong } from "@shared/types/platform/kuwo";
import type { SongDetailResolution, SongDisplayPatch } from "@shared/types/songDisplay";
import type { Track } from "@shared/types/player";
import { normalizeSongFacets } from "@shared/utils/songDisplay";
import { netease } from "@/apis/netease";
import { songToTrack } from "@/utils/format/netease";
import { kgSongToTrack } from "@/utils/format/kugou";
import { qqArtistCover, qqSongToTrack } from "@/utils/format/qqmusic";
import { kwSongToTrack } from "@/utils/format/kuwo";
import { mgSongToTrack } from "@/utils/format/migu";
import { callPluginPlatform } from "@/platform/android/online/plugin/provider";
import type { PluginPlatform } from "@/platform/android/online/plugin/types";

/** 非网易云展示补全请求来源 */
export type SongDisplayPluginSource = "qqmusic" | "kugou" | "kuwo" | "migu";

/** 网易云歌曲详情中可能携带的原始分面字段 */
const NETEASE_FACET_FIELDS = [
  "genre",
  "language",
  "region",
  "mood",
  "scene",
  "tags",
  "decade",
  "label",
] as const;

/** 酷我插件返回的歌曲字段，兼容官方网页字段与搜索字段 */
interface KuwoPluginSong {
  rid?: number | string;
  MUSICRID?: string;
  SONGNAME?: string;
  NAME?: string;
  ARTIST?: string;
  artist?: string;
  album?: string;
  ALBUM?: string;
  albumid?: number | string;
  ALBUMID?: string;
  releaseDate?: string;
  pic?: string;
  albumpic?: string;
  pic120?: string;
  web_albumpic_short?: string;
  score100?: number | string;
  lang?: string;
}

/** 插件接口返回的通用歌曲详情响应体 */
interface PluginSongDisplayBody {
  code?: unknown;
  song?: unknown;
  data?: unknown;
  track?: unknown;
  tracks?: unknown;
}

/**
 * 把未知标量整理成非空文本
 * @param value - 接口返回的原始字段
 * @returns 去首尾空白后的文本，缺失时为 undefined
 */
const displayText = (value: unknown): string | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || undefined;
};

/**
 * 解析发行日期中的年份
 * @param value - 形如 2020-01-01 的发行日期
 * @returns 有效年份，缺失或非法时为 undefined
 */
const displayYear = (value: string | undefined): number | undefined => {
  const text = displayText(value);
  const match = text?.match(/^(\d{4})/);
  if (!match) return undefined;
  const year = Number(match[1]);
  return year >= 1800 && year <= 9999 ? year : undefined;
};

/**
 * 把统一曲目转换成展示补丁
 * @param track - 已归一化的曲目
 * @returns 仅包含真实字段的补丁，缺失时为 undefined
 */
const trackToDisplayPatch = (track: Track | undefined): SongDisplayPatch | undefined => {
  if (!track) return undefined;
  const patch: SongDisplayPatch = {};
  if (track.cover) patch.cover = track.cover;
  if (track.coverOriginal) patch.coverOriginal = track.coverOriginal;
  if (track.album) patch.album = track.album;
  if (track.year !== undefined) patch.year = track.year;
  const artists = (track.artists ?? [])
    .map((artist) => artist.avatar?.trim())
    .filter((avatar): avatar is string => !!avatar)
    .map((avatar) => ({ avatar }));
  if (artists.length > 0) patch.artists = artists;
  return Object.keys(patch).length > 0 ? patch : undefined;
};

/**
 * 把网易云原始歌曲转换为列表展示补丁，仅保留接口真实返回的字段
 * @param song - 原始歌曲详情
 * @returns 展示补丁，无可补全字段时为 undefined
 */
export const toNeteaseDisplayPatch = (song: NeteaseSong): SongDisplayPatch | undefined => {
  const base = songToTrack(song);
  const patch: SongDisplayPatch = {};
  if (base.album) patch.album = base.album;
  if (base.year !== undefined) patch.year = base.year;
  if (
    typeof song.pop === "number" &&
    Number.isFinite(song.pop) &&
    song.pop >= 0 &&
    song.pop <= 100
  ) {
    patch.rating = { score: song.pop, max: 100, source: "netease" };
  }
  const raw = song as unknown as Record<string, unknown>;
  const facetSource: Record<string, unknown> = {};
  for (const key of NETEASE_FACET_FIELDS) {
    if (raw[key] !== undefined && raw[key] !== null) facetSource[key] = raw[key];
  }
  if (base.year !== undefined) facetSource.year = base.year;
  const facets = normalizeSongFacets(facetSource);
  if (facets.length > 0) patch.facets = facets;
  return Object.keys(patch).length > 0 ? patch : undefined;
};

/**
 * 按歌曲 ID 拉取网易云展示元数据补丁，失败时逐项返回失败标记而不抛出
 * @param ids - 网易云 songId 列表
 * @returns 以 songId 为键的补全结果
 */
export const fetchNeteaseSongDisplay = async (
  ids: Array<string | number>,
): Promise<Record<string, SongDetailResolution>> => {
  const cleaned = Array.from(new Set(ids.map((value) => String(value).trim()).filter(Boolean)));
  const result: Record<string, SongDetailResolution> = {};
  if (cleaned.length === 0) return result;
  try {
    const body = await netease.song_detail<{ songs?: NeteaseSong[] }>({
      ids: cleaned.join(","),
    });
    const songs = Array.isArray(body?.songs) ? body.songs : [];
    const byId = new Map<string, NeteaseSong>();
    for (const song of songs) {
      if (song && song.id != null) byId.set(String(song.id), song);
    }
    for (const id of cleaned) {
      const song = byId.get(id);
      const patch = song ? toNeteaseDisplayPatch(song) : undefined;
      result[id] = patch ? { patch } : { failed: true };
    }
  } catch {
    for (const id of cleaned) result[id] = { failed: true };
  }
  return result;
};

/**
 * 从 QQ 官方曲目构造歌词外展示补丁
 * @param song - 原生 song_info 返回的归一化曲目
 * @returns 专辑、封面与可推导的歌手头像补丁
 */
export const toQQMusicDisplayPatch = (song: QMSong): SongDisplayPatch | undefined => {
  const patch = trackToDisplayPatch(qqSongToTrack(song)) ?? {};
  const artists = (song.artists ?? [])
    .map((artist) => artist.mid?.trim())
    .filter((mid): mid is string => !!mid)
    .map((mid) => ({ avatar: qqArtistCover(mid) }));
  if (artists.length > 0) patch.artists = artists;
  return Object.keys(patch).length > 0 ? patch : undefined;
};

/**
 * 从酷狗官方曲目构造歌词外展示补丁
 * @param song - 原生 song_detail 返回的归一化曲目
 * @returns 专辑与封面补丁，没有可用字段时为 undefined
 */
export const toKugouDisplayPatch = (song: KGSong): SongDisplayPatch | undefined =>
  trackToDisplayPatch(kgSongToTrack(song));

/**
 * 把咪咕相对资源路径补成绝对地址
 * @param value - 接口给出的地址
 * @returns 可访问的地址，空值时为 undefined
 */
const mgAssetUrl = (value: string | undefined): string | undefined => {
  const text = displayText(value);
  if (!text) return undefined;
  return /^https?:\/\//i.test(text) ? text : `https://d.musicapp.migu.cn${text}`;
};

/**
 * 从咪咕官方曲目构造歌词外展示补丁
 * @param song - 官方 song_detail 原始曲目
 * @returns 专辑封面与歌手头像补丁，缺失字段不占用原值
 */
export const toMiguDisplayPatch = (song: MgRawSong): SongDisplayPatch | undefined => {
  const track = mgSongToTrack(song);
  const patch = trackToDisplayPatch(track) ?? {};
  const artists = (song.singerList ?? [])
    .map((singer) => ({ avatar: mgAssetUrl(singer.img) }))
    .filter((artist): artist is { avatar: string } => !!artist.avatar);
  if (artists.length > 0) patch.artists = artists;
  return Object.keys(patch).length > 0 ? patch : undefined;
};

/**
 * 从酷我插件歌曲构造展示补丁
 * @param raw - 插件返回的歌曲原始字段
 * @param track - 已归一化的曲目
 * @returns 专辑、封面、年份、口碑分与语言补丁
 */
export const toKuwoDisplayPatch = (
  raw: KuwoPluginSong | undefined,
  track?: Track,
): SongDisplayPatch | undefined => {
  const patch = trackToDisplayPatch(track) ?? {};
  const cover = displayText(raw?.pic) ?? displayText(raw?.albumpic) ?? displayText(raw?.pic120);
  const year = displayYear(raw?.releaseDate);
  const albumId = displayText(raw?.albumid) ?? displayText(raw?.ALBUMID);
  const albumName = displayText(raw?.album) ?? displayText(raw?.ALBUM);
  const albumArtist = displayText(raw?.artist) ?? displayText(raw?.ARTIST);
  if (cover || albumId || albumName || albumArtist) {
    const existing = patch.album ?? track?.album;
    patch.album = {
      ...existing,
      id: albumId ?? existing?.id,
      name: albumName ?? existing?.name ?? "",
      cover: cover ?? existing?.cover,
      coverOriginal: existing?.coverOriginal,
      artist: albumArtist ?? existing?.artist,
      year: year ?? existing?.year,
    };
  }
  if (cover) patch.cover = cover;
  if (year) patch.year = year;
  if (raw?.score100 !== undefined) {
    const score = Number(raw.score100);
    if (Number.isFinite(score) && score >= 0 && score <= 100) {
      patch.rating = { score: Math.round(score * 10) / 10, max: 100, source: "kuwo" };
    }
  }
  const language = displayText(raw?.lang);
  if (language) patch.facets = [{ key: "language", label: "语言", values: [language] }];
  return Object.keys(patch).length > 0 ? patch : undefined;
};

/**
 * 经实时插件补全非网易云歌曲展示字段，不直连平台官方接口
 * @param source - 非网易云音乐平台
 * @param id - 平台歌曲标识
 * @returns 展示补丁；无提供方、未声明详情能力或响应不可用时明确失败
 */
export const fetchPluginSongDisplay = async (
  source: SongDisplayPluginSource,
  id: string,
): Promise<SongDetailResolution> => {
  const request =
    source === "qqmusic"
      ? { name: "song_info", params: { mid: id } }
      : source === "kugou"
        ? { name: "song_detail", params: { hash: id } }
        : source === "kuwo"
          ? { name: "song_detail", params: { rid: id } }
          : { name: "song_detail", params: { songId: id } };
  try {
    const response = await callPluginPlatform(
      source as PluginPlatform,
      request.name,
      request.params,
    );
    if (response.status >= 400 || !response.body || typeof response.body !== "object") {
      return { failed: true };
    }
    const body = response.body as PluginSongDisplayBody;
    if (Number(body.code) !== 200) return { failed: true };
    let patch: SongDisplayPatch | undefined;
    if (source === "qqmusic") {
      patch = body.song ? toQQMusicDisplayPatch(body.song as QMSong) : undefined;
    } else if (source === "kugou") {
      patch = body.song ? toKugouDisplayPatch(body.song as KGSong) : undefined;
    } else if (source === "kuwo") {
      const tracks = Array.isArray(body.tracks) ? body.tracks : [];
      const rawTrack = (body.track ?? tracks[0]) as KwRawSong | undefined;
      patch = toKuwoDisplayPatch(
        body.data as KuwoPluginSong,
        rawTrack ? kwSongToTrack(rawTrack) : undefined,
      );
    } else {
      patch = Array.isArray(body.data) ? toMiguDisplayPatch(body.data[0] as MgRawSong) : undefined;
    }
    return patch ? { patch } : { failed: true };
  } catch {
    return { failed: true };
  }
};
