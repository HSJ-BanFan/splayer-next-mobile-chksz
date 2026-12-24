/**
 * QQ 音乐封面地址，由官方歌曲或歌手 MID 派生
 */

import type { PlatformModule } from "../../http";
import { asRecord, asText, qmFail, qmOk } from "../response";
import { qmPictureUrl } from "../song";

/**
 * 解析封面 MID 并给出官方 CDN 地址，不发起网络请求
 * @param params - `albumMid`、`artistMid`、`mid` 或官方 `song`
 * @returns 300 与 800 像素封面地址
 */
export const qqCover: PlatformModule = async (params) => {
  const song = asRecord(params.song);
  const kind =
    params.type === "artist" || params.kind === "artist" || params.artistMid ? "T001" : "T002";
  const mid =
    kind === "T001"
      ? asText(params.artistMid ?? params.mid).trim()
      : asText(
          params.albumMid ??
            song.albumMid ??
            asRecord(song.album).mid ??
            (kind === "T002" ? params.mid : ""),
        ).trim();
  if (!mid) return qmFail(400, "mid required");
  return qmOk({
    type: kind === "T001" ? "artist" : "album",
    mid,
    cover: qmPictureUrl(mid, 300, kind),
    coverOriginal: qmPictureUrl(mid, 800, kind),
  });
};
