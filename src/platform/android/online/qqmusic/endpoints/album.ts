/**
 * QQ 音乐专辑曲目列表
 *
 * 与 electron/main/apis/qqmusic/modules/album.ts 协议对齐
 */

import { qmRequest } from "../request";
import { normalizeQMSong, type QMAudioInfo } from "../song";
import type { PlatformModule } from "../../http";

/** 专辑曲目响应 */
interface AlbumResponse {
  songList?: Array<{ songInfo?: QMAudioInfo }>;
  totalNum?: number;
  albumMid?: string;
}

/**
 * 获取专辑曲目
 * @param params - `{ mid }`
 * @returns `{ code: 200, mid, total, songs }`
 */
export const qqAlbum: PlatformModule = async (params) => {
  const mid = String(params.mid ?? "");
  if (!mid) return { status: 200, body: { code: 400, message: "mid required" } };

  const data = await qmRequest<AlbumResponse>(
    "music.musichallAlbum.AlbumSongList",
    "GetAlbumSongList",
    { albumMid: mid, albumID: 0, begin: 0, num: 999, order: 2 },
  );
  const songs = (data.songList ?? []).flatMap((entry) => {
    const song = entry.songInfo;
    if (!song?.mid) return [];
    return [normalizeQMSong(song, mid)];
  });
  return {
    status: 200,
    body: {
      code: 200,
      mid: data.albumMid ?? mid,
      total: data.totalNum ?? songs.length,
      songs,
    },
  };
};
