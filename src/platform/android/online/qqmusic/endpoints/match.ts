/**
 * QQ 音乐歌词匹配，复用同目录搜索与歌词实现
 */

import { PlatformRequestError, type PlatformModule } from "../../http";
import { qqLyric } from "./lyric";
import { qqSearch } from "./search";
import { asRecord, qmFail, qmOk } from "../response";

/**
 * 以歌名和歌手搜索首条结果并获取歌词
 * @param params - `keyword`，可选 `id`、`mid`、`duration`、`album`
 * @returns 命中的歌曲与解密歌词
 */
export const qqMatch: PlatformModule = async (params) => {
  const keyword = String(params.keyword ?? params.key ?? "").trim();
  if (!keyword) return qmFail(400, "keyword required");
  const searched = await qqSearch({ ...params, keywords: keyword, page: 1, limit: 1 });
  const result = asRecord(searched.body);
  if (searched.status >= 400 || result.code !== 200) {
    throw new PlatformRequestError(
      String(result.message ?? "QQ 音乐歌词匹配搜索失败"),
      searched.status ?? 502,
      result,
    );
  }
  const song = asRecord(Array.isArray(result.songs) ? result.songs[0] : undefined);
  if (!song.id) return qmFail(404, "未找到匹配歌曲");
  const duration = Number(params.duration ?? song.duration);
  const lyric = await qqLyric({
    id: song.id,
    mid: song.mid,
    name: song.name,
    artist: song.artist,
    album: song.album,
    duration: Number.isFinite(duration) ? duration : 0,
  });
  if (lyric.body.code !== 200) return lyric;
  const { code: _code, ...lyrics } = asRecord(lyric.body);
  return qmOk({ song, ...lyrics });
};
