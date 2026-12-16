/**
 * 酷狗歌手详情、歌曲与专辑
 *
 * 与 electron/main/apis/kugou/modules/artist.ts 协议对齐：
 * 数字 ID 直接使用，歌手名先走网关搜索换 ID，再并行拉取资料、全量歌曲与专辑
 */

import type { KGAlbumItem, KGArtistItem, KGSong } from "@shared/types/platform/kugou";
import type { PlatformModule } from "../../http";
import { decodeName, fillCover } from "../config";
import { signParamsKey } from "../crypto";
import { fetchAllPages } from "../pagination";
import { kgGatewayRequest } from "../request";
import { normalizeKGSong, type KGAudioInfo } from "../song";

/** 每页条数，与桌面版一致 */
const PAGE_SIZE = 300;

/** 歌手资料 */
interface RawArtistDetail {
  author_id?: number | string;
  author_name?: string;
  sizable_avatar?: string;
  album_count?: number;
  mv_count?: number;
  fansnums?: number;
  intro?: string;
  birthday?: string;
  long_intro?: Array<{ content?: string }>;
}

/** 歌手歌曲原始字段，音质字段落在 audio_info 同层 */
interface RawArtistAudio extends KGAudioInfo {
  audio_id?: number;
  album_audio_id?: number;
  audio_name?: string;
  album_id?: number | string;
  album_name?: string;
  author_name?: string;
  authors?: Array<{ author_id?: number | string; author_name?: string }>;
  trans_param?: { union_cover?: string; pay_block_tpl?: number };
  pay_type?: number;
}

/** 歌手专辑原始字段 */
interface RawArtistAlbum {
  album_id?: number | string;
  album_name?: string;
  sizable_cover?: string;
  author_name?: string;
  publish_date?: string;
  song_count?: number;
  grade_count?: number;
}

/** 歌手搜索响应 */
interface AuthorSearchResponse {
  data?: { lists?: Array<{ AuthorId?: string | number }> };
}

/**
 * 把歌手歌曲适配为统一的资源歌曲结构
 * @param raw - 歌手歌曲上游字段
 * @param currentArtistId - 当前歌手 ID
 * @returns 统一资源歌曲
 */
const normalizeArtistSong = (raw: RawArtistAudio, currentArtistId: string): KGSong =>
  normalizeKGSong({
    base: {
      audio_id: raw.audio_id,
      album_audio_id: raw.album_audio_id,
      audio_name: raw.audio_name,
      album_id: raw.album_id,
      author_name: raw.author_name,
    },
    audio_info: raw,
    authors: raw.authors?.length
      ? raw.authors.map((author) => ({
          author_id: author.author_id,
          author_name: author.author_name,
        }))
      : [{ author_id: currentArtistId, author_name: raw.author_name }],
    album_info: { album_name: raw.album_name },
    trans_param: raw.trans_param,
    deprecated: { pay_type: raw.pay_type },
  });

/**
 * 把歌手 ID 或名称解析为接口所需的数字 ID
 * @param idOrName - 歌手 ID 或名称
 * @returns 歌手 ID
 */
const resolveAuthorId = async (idOrName: string): Promise<string> => {
  if (/^\d+$/.test(idOrName)) return idOrName;
  const response = await kgGatewayRequest<AuthorSearchResponse>("/v1/search/author", {
    params: {
      keyword: idOrName,
      page: 1,
      pagesize: 1,
      platform: "AndroidFilter",
      iscorrection: 1,
    },
    headers: { "x-router": "complexsearch.kugou.com" },
  });
  const id = response.data?.lists?.[0]?.AuthorId;
  if (!id) throw new Error("KG 歌手不存在或不可访问");
  return String(id);
};

/**
 * 获取歌手资料、完整歌曲与专辑
 * @param params - `{ id }`，支持歌手 ID 或名称
 * @returns `{ code: 200, artist, songs, albums }`
 */
export const kgArtist: PlatformModule = async (params) => {
  const rawId = String(params.id ?? params.author_id ?? params.artist_id ?? "").trim();
  if (!rawId) return { status: 200, body: { code: 400, message: "id required" } };

  const id = await resolveAuthorId(rawId);
  const clienttime = Math.floor(Date.now() / 1000);

  const [detailRes, songsRes, albumsRes] = await Promise.all([
    kgGatewayRequest<{ data?: RawArtistDetail }>("/kmr/v3/author", {
      method: "POST",
      data: { author_id: id },
      headers: { "x-router": "openapi.kugou.com", "kg-tid": "36" },
    }),
    fetchAllPages(async (page) => {
      const response = await kgGatewayRequest<{
        data?: RawArtistAudio[];
        total?: number;
      }>("/kmr/v1/audio_group/author", {
        method: "POST",
        baseURL: "https://openapi.kugou.com",
        data: {
          author_id: id,
          pagesize: PAGE_SIZE,
          page,
          sort: 1,
          area_code: "all",
          clienttime,
          key: signParamsKey(clienttime),
        },
        headers: { "x-router": "openapi.kugou.com", "kg-tid": "220" },
      });
      return {
        items: (response.data ?? []).map((song) => normalizeArtistSong(song, id)),
        total: response.total,
      };
    }, PAGE_SIZE),
    fetchAllPages(async (page) => {
      const response = await kgGatewayRequest<{ data?: RawArtistAlbum[]; total?: number }>(
        "/kmr/v1/author/albums",
        {
          method: "POST",
          data: {
            author_id: id,
            pagesize: PAGE_SIZE,
            page,
            sort: 3,
            category: 1,
            area_code: "all",
          },
          headers: { "x-router": "openapi.kugou.com", "kg-tid": "36" },
        },
      );
      return { items: response.data ?? [], total: response.total };
    }, PAGE_SIZE),
  ]);

  const detail = detailRes.data ?? {};
  const songs = songsRes.items;
  const rawAlbums = albumsRes.items;

  const avatar = fillCover(detail.sizable_avatar, 300);
  const albums: KGAlbumItem[] = rawAlbums.map((album) => ({
    id: String(album.album_id ?? ""),
    name: decodeName(album.album_name || ""),
    cover: fillCover(album.sizable_cover, 300),
    artist: decodeName(album.author_name || detail.author_name || ""),
    artistId: id,
    trackCount: album.song_count ?? 0,
    publishTime: album.publish_date,
  }));

  const introText =
    detail.intro ||
    (detail.long_intro &&
      detail.long_intro
        .map((item) => item.content)
        .filter(Boolean)
        .join("\n\n"));

  const artistInfo: KGArtistItem & { intro?: string; avatar?: string } = {
    id: String(detail.author_id || id),
    name: decodeName(detail.author_name || rawId),
    cover: avatar,
    avatar,
    songCount: songsRes.total,
    albumCount: albumsRes.total,
    fansCount: detail.fansnums,
    intro: introText || undefined,
  };

  return {
    status: 200,
    body: { code: 200, artist: artistInfo, songs, albums },
  };
};
