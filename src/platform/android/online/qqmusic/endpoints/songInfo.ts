/**
 * QQ 音乐单曲详情
 */

import { PlatformRequestError, type PlatformModule } from "../../http";
import { qmRequest } from "../request";
import { asRecord, asText, qmFail, qmOk } from "../response";
import { normalizeQMSong, type QMAudioInfo } from "../song";

/**
 * 查询官方歌曲详情
 * @param params - `mid` 为歌曲 MID
 * @returns 归一化的歌曲
 */
export const qqSongInfo: PlatformModule = async (params) => {
  const mid = asText(params.mid).trim();
  if (!mid) return qmFail(400, "mid required");
  const data = await qmRequest<unknown>("music.pf_song_detail_svr", "get_song_detail_yqq", {
    song_mid: mid,
  });
  const track = asRecord(asRecord(data).track_info);
  if (!Object.keys(track).length) throw new PlatformRequestError("QQ 音乐歌曲详情缺失", 404);
  const song = normalizeQMSong(track as unknown as QMAudioInfo);
  if (!song.mid) song.mid = mid;
  if (!song.mid && !song.id) throw new PlatformRequestError("QQ 音乐歌曲详情缺少标识", 502);
  return qmOk({ song });
};
