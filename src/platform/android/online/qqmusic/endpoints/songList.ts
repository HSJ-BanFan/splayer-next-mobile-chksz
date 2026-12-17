/**
 * QQ 音乐歌单详情与曲目
 *
 * 与 electron/main/apis/qqmusic/modules/song_list.ts 协议对齐：
 * 走 c.y.qq.com 的 JSONP GET 接口，解析回调包裹后转换为共享歌曲结构
 */

import type { QMSong } from "@shared/types/platform/qqmusic";
import { isExplicitLabel, stripExplicitLabel } from "@shared/utils/explicit";
import { fetchText, type PlatformModule } from "../../http";
import { QM_HEADERS, formatSingerName } from "../config";

/** 歌单曲目原始字段 */
interface CdSongItem {
  songid?: number;
  songmid?: string;
  songname?: string;
  interval?: number;
  singer?: Array<{ name?: string; mid?: string }>;
  albumname?: string;
  albummid?: string;
  strMediaMid?: string;
  pay?: {
    payalbum?: number;
    payplay?: number;
  };
  size128?: number;
  size320?: number;
  sizeape?: number;
  sizeflac?: number;
  sizeogg?: number;
}

/** 歌单响应 */
interface CdListResp {
  code?: number;
  cdlist?: Array<{
    disstid?: string | number;
    dissname?: string;
    desc?: string;
    nickname?: string;
    logo?: string;
    visitnum?: number;
    songnum?: number;
    songlist?: CdSongItem[];
  }>;
}

/** 歌单接口固定查询参数 */
const SONGLIST_URL =
  "https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysonglist=0&platform=yqq&needNewCode=0";

/**
 * 获取歌单详情与曲目
 * @param params - `{ id }`，歌单 disstid
 * @returns `{ code: 200, id, name, description, creator, cover, playCount, total, songs }`
 */
export const qqSongList: PlatformModule = async (params) => {
  const id = String(params.id ?? params.disstid ?? "").trim();
  if (!id) return { status: 200, body: { code: 400, message: "id required" } };
  const url = `${SONGLIST_URL}&disstid=${encodeURIComponent(id)}`;
  const { text } = await fetchText(url, { ...QM_HEADERS, Referer: "https://y.qq.com/" });
  const json = text
    .trim()
    .replace(/^jsonCallback\s*\(/, "")
    .replace(/\)\s*;?$/, "");
  const data = JSON.parse(json) as CdListResp;

  const cd = data.cdlist?.[0];
  if (!cd) {
    return { status: 200, body: { code: 404, message: "歌单不存在" } };
  }

  const songs: QMSong[] = (cd.songlist ?? []).map((item) => {
    const rawName = item.songname ?? "";
    const explicit = isExplicitLabel(rawName);
    return {
      id: String(item.songid ?? ""),
      mid: item.songmid ?? "",
      name: explicit ? stripExplicitLabel(rawName) : rawName,
      explicit: explicit || undefined,
      artist: formatSingerName(item.singer),
      artists: item.singer ?? [],
      album: item.albumname ?? "",
      albumMid: item.albummid ?? "",
      duration: (item.interval ?? 0) * 1000,
      mediaMid: item.strMediaMid ?? "",
      pay: item.pay,
      size128: item.size128 ?? 0,
      size320: item.size320 ?? 0,
      sizeApe: item.sizeape ?? 0,
      sizeFlac: item.sizeflac ?? 0,
      sizeOgg: item.sizeogg ?? 0,
    };
  });

  return {
    status: 200,
    body: {
      code: 200,
      id: cd.disstid,
      name: cd.dissname ?? "",
      description: cd.desc ?? "",
      creator: cd.nickname ?? "",
      cover: cd.logo ?? "",
      playCount: cd.visitnum ?? 0,
      total: cd.songnum ?? songs.length,
      songs,
    },
  };
};
