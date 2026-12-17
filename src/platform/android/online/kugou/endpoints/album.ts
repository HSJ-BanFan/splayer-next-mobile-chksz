/**
 * 酷狗专辑详情与曲目
 *
 * 与 electron/main/apis/kugou/modules/album.ts 协议对齐：
 * 专辑名或 ID 先解析为专辑 ID，再并行拉取详情与全量曲目
 */

import type { PlatformModule } from "../../http";
import { decodeName, fillCover } from "../config";
import { fetchAllPages } from "../pagination";
import { kgGatewayRequest } from "../request";
import { normalizeKGSong, type KGResourceSong } from "../song";

/** 每页条数，与桌面版一致 */
const PAGE_SIZE = 50;

/** 专辑详情 */
interface RawAlbumDetail {
  album_id?: string | number;
  album_name?: string;
  publish_date?: string;
  sizable_cover?: string;
  intro?: string;
  author_name?: string;
  authors?: Array<{ author_id?: string | number; author_name?: string }>;
}

/** 专辑曲目分页响应 */
interface AlbumPageResponse {
  data?: KGResourceSong[] | { songs?: KGResourceSong[]; total?: number };
  total?: number;
}

/**
 * 把专辑名称解析为接口所需的专辑 ID
 * @param idOrName - 专辑 ID 或名称
 * @returns 专辑 ID
 */
const resolveAlbumId = async (idOrName: string): Promise<string> => {
  if (/^[1-9]\d*$/.test(idOrName)) return idOrName;
  const response = await kgGatewayRequest<{
    data?: { lists?: Array<{ albumid?: string | number }> };
  }>("/v1/search/album", {
    params: {
      keyword: idOrName,
      page: 1,
      pagesize: 1,
      platform: "AndroidFilter",
      iscorrection: 1,
      nocollect: 0,
    },
    headers: { "x-router": "complexsearch.kugou.com" },
  });
  const id = response.data?.lists?.[0]?.albumid;
  if (!id) throw new Error("KG 专辑不存在或不可访问");
  return String(id);
};

/**
 * 获取专辑详情与完整曲目
 * @param params - `{ id }`，支持专辑 ID 或名称
 * @returns `{ code: 200, id, name, cover, artist, songs, ... }`
 */
export const kgAlbum: PlatformModule = async (params) => {
  const rawId = String(params.id ?? params.album_id ?? "").trim();
  if (!rawId) return { status: 200, body: { code: 400, message: "id required" } };
  const id = await resolveAlbumId(rawId);

  const [detailResponse, result] = await Promise.all([
    kgGatewayRequest<{ data?: RawAlbumDetail[] }>("/kmr/v2/albums", {
      method: "POST",
      data: {
        data: [{ album_id: id }],
        fields: "album_id,album_name,publish_date,sizable_cover,intro,authors,author_name",
      },
      headers: { "x-router": "openapi.kugou.com", "kg-tid": "255" },
    }),
    fetchAllPages(async (page) => {
      const response = await kgGatewayRequest<AlbumPageResponse>("/v1/album_audio/lite", {
        method: "POST",
        data: { album_id: id, is_buy: "", page, pagesize: PAGE_SIZE },
        headers: { "x-router": "openapi.kugou.com", "kg-tid": "255" },
      });
      const data = response.data;
      if (Array.isArray(data)) {
        return { items: data, total: response.total };
      }
      return {
        items: data?.songs ?? [],
        total: data?.total ?? response.total,
      };
    }, PAGE_SIZE),
  ]);

  const detail = detailResponse.data?.[0];
  if (!detail) throw new Error("KG 专辑不存在或不可访问");
  const rawYear = detail.publish_date ? parseInt(detail.publish_date.slice(0, 4), 10) : NaN;
  const year = Number.isFinite(rawYear) && rawYear >= 1800 && rawYear <= 9999 ? rawYear : undefined;
  const albumArtist = decodeName(detail.author_name) || undefined;
  const discTrackCounters = new Map<number, number>();
  const songs = result.items.map((song) => {
    const discKey = song.extend?.disc || 1;
    const track = (discTrackCounters.get(discKey) ?? 0) + 1;
    discTrackCounters.set(discKey, track);
    return normalizeKGSong(song, {
      albumId: id,
      albumName: detail.album_name,
      albumArtist,
      cover: detail.sizable_cover,
      year,
      track,
    });
  });

  return {
    status: 200,
    body: {
      code: 200,
      id,
      name: decodeName(detail.album_name),
      cover: fillCover(detail.sizable_cover, 300),
      coverOriginal: fillCover(detail.sizable_cover, 480),
      artist: decodeName(detail.author_name) || songs[0]?.artist || "",
      artists: detail.authors?.map((author) => ({
        id: author.author_id !== undefined ? String(author.author_id) : undefined,
        name: decodeName(author.author_name),
      })),
      publishTime: detail.publish_date,
      description: detail.intro,
      total: result.total,
      songs,
    },
  };
};
