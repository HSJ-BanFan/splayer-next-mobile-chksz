/**
 * QQ 音乐专辑详情与歌曲列表
 */

import { PlatformRequestError, type PlatformModule } from "../../http";
import { qmRequest } from "../request";
import { asNumber, asRecord, asText, qmFail, qmOk } from "../response";
import { normalizeQMSong, type QMAudioInfo } from "../song";

/**
 * 查询官方专辑
 * @param params - `mid` 为专辑 MID
 * @returns 专辑基本信息与完整歌曲列表
 */
export const qqAlbum: PlatformModule = async (params) => {
  const mid = asText(params.mid ?? params.albumMid).trim();
  if (!mid) return qmFail(400, "mid required");
  const data = asRecord(
    await qmRequest<unknown>("music.musichallAlbum.AlbumSongList", "GetAlbumSongList", {
      albumMid: mid,
      albumID: 0,
      begin: 0,
      num: 999,
      order: 2,
    }),
  );
  if (!Array.isArray(data.songList) || data.totalNum === undefined) {
    throw new PlatformRequestError("QQ 音乐专辑响应缺少歌曲列表", 502);
  }
  const songs = data.songList
    .map((item) => (asRecord(asRecord(item).songInfo).mid ? asRecord(item).songInfo : item))
    .map((item) => normalizeQMSong(asRecord(item) as unknown as QMAudioInfo, mid))
    .filter((song) => song.mid || song.id);
  return qmOk({
    mid: asText(data.albumMid) || mid,
    total: asNumber(data.totalNum, songs.length),
    songs,
  });
};
