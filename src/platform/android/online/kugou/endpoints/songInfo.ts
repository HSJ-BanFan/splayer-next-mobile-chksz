/**
 * 酷狗单曲详情
 *
 * 移动公开详情按 hash 返回歌曲、歌手、封面与各档位体积；
 * 只上报接口确认的字段，不猜测未知音质档位
 */

import type { PlatformModule } from "../../http";
import { normalizeKGSong } from "../core/song";
import { kgRequest } from "../request";

/** 移动公开歌曲详情地址 */
const KG_SONG_DETAIL_URL = "https://m.kugou.com/app/i/getSongInfo.php";

/** 移动公开详情要求的客户端标识 */
const KG_SONG_DETAIL_HEADERS = {
  "User-Agent": "Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi",
};

/** 上游作者字段 */
interface RawSongAuthor {
  author_id?: number | string;
  author_name?: string;
}

/** 上游音质扩展字段，键名含 128、320、sq 与 high 档位 */
type RawSongExtra = Record<string, string | number | undefined>;

/** 上游移动歌曲详情字段 */
interface RawSongDetail {
  status?: number;
  errcode?: number;
  error_code?: number;
  songName?: string;
  author_name?: string;
  singerName?: string;
  authors?: RawSongAuthor[];
  hash?: string;
  audio_id?: number;
  album_audio_id?: number;
  albumid?: number | string;
  album_name?: string;
  albumName?: string;
  album_img?: string;
  extra?: RawSongExtra;
  trans_param?: { union_cover?: string; songname_suffix?: string };
  privilege?: number;
  pay_type?: number;
  pkg_price?: number;
  price?: number;
  feetype?: number;
}

/**
 * 读取上游确认的非零数字
 * @param value - 上游数字或数字字符串
 * @returns 有限正数，未提供或为 0 时返回 undefined
 */
const positiveNumber = (value: unknown): number | undefined => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

/**
 * 读取上游确认的非空字符串
 * @param value - 上游字段值
 * @returns 字符串，未提供时返回 undefined
 */
const nonEmptyText = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/**
 * 按 hash 获取单曲详情
 * @param params - `{ hash }`，可选 albumId/audioId 仅作为上游缺字段时的身份补充
 * @returns 归一化的 KGSong；上游无数据时返回 404 业务码
 */
export const kgSongInfo: PlatformModule = async (params) => {
  const hash = String(params.hash ?? "").trim();
  if (!hash) return { status: 200, body: { code: 400, message: "hash required" } };

  const query = new URLSearchParams({ cmd: "playInfo", hash });
  const response = await kgRequest<RawSongDetail>(
    `${KG_SONG_DETAIL_URL}?${query.toString()}`,
    KG_SONG_DETAIL_HEADERS,
  );
  if (!response.songName) {
    return { status: 200, body: { code: 404, message: "song detail not found" } };
  }

  const extra = response.extra ?? {};
  const hash128 = response.hash || nonEmptyText(extra["128hash"]) || hash;
  const albumId =
    positiveNumber(response.albumid) ?? positiveNumber(params.albumId ?? params.album_id);
  const audioId =
    positiveNumber(response.audio_id) ?? positiveNumber(params.audioId ?? params.album_audio_id);
  const raw = normalizeKGSong({
    base: {
      audio_id: audioId,
      album_audio_id: positiveNumber(response.album_audio_id) ?? audioId,
      album_id: albumId,
      audio_name: response.songName,
      author_name: response.author_name || response.singerName,
    },
    audio_info: {
      hash: hash128,
      hash_128: hash128,
      hash_320: nonEmptyText(extra["320hash"]),
      hash_flac: nonEmptyText(extra.sqhash),
      hash_high: nonEmptyText(extra.highhash),
      filesize_128: positiveNumber(extra["128filesize"]),
      filesize_320: positiveNumber(extra["320filesize"]),
      filesize_flac: positiveNumber(extra.sqfilesize),
      filesize_high: positiveNumber(extra.highfilesize),
      timelength_128: positiveNumber(extra["128timelength"]),
      timelength_320: positiveNumber(extra["320timelength"]),
      timelength_flac: positiveNumber(extra.sqtimelength),
      timelength_high: positiveNumber(extra.hightimelength),
    },
    authors: (response.authors ?? []).map((author) => ({
      author_id: author.author_id,
      author_name: author.author_name,
    })),
    album_info: {
      album_name: response.album_name || response.albumName,
      cover: response.album_img || response.trans_param?.union_cover,
    },
    trans_param: response.trans_param
      ? {
          union_cover: response.trans_param.union_cover,
          songname_suffix: response.trans_param.songname_suffix,
        }
      : undefined,
    deprecated: {
      pay_type: response.pay_type,
      pkg_price: response.pkg_price,
      price: response.price,
      feetype: response.feetype,
    },
    copyright: { privilege: response.privilege },
  });
  return { status: 200, body: { code: 200, song: raw } };
};
