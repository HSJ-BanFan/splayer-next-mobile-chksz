/**
 * QQ 音乐 LRC、QRC、翻译与音译歌词
 */

import { PlatformRequestError, type PlatformModule } from "../../http";
import { decryptQQMusicLyric } from "../qrc";
import { qmRequest } from "../request";
import { asNumber, asRecord, asText, encodeBase64, qmFail, qmOk } from "../response";

/** crypt=1 时官方返回的加密字段 */
interface EncryptedLyric {
  lyric?: string;
  trans?: string;
  roma?: string;
  qrc_t?: number;
}

/**
 * 解密非空的加密歌词字段
 * @param hex - 十六进制密文
 * @param field - 字段名，用于错误说明
 * @returns 明文歌词，空字段返回 undefined
 */
const decryptField = async (hex: unknown, field: string): Promise<string | undefined> => {
  const value = asText(hex);
  if (!value) return undefined;
  try {
    return await decryptQQMusicLyric(value);
  } catch {
    throw new PlatformRequestError(`QQ 音乐歌词解密失败：${field}`, 502, { field });
  }
};

/**
 * 查询并解密官方歌词
 * @param params - 歌曲 `id`、`mid`、`name`、`artist`、`album`、`duration`（毫秒）
 * @returns LRC、QRC 及可用的翻译、音译
 */
export const qqLyric: PlatformModule = async (params) => {
  const id = asText(params.id).trim();
  if (!id) return qmFail(400, "id required");
  if (!/^\d+$/.test(id)) return qmFail(400, "id must be numeric");
  const base = {
    albumName: encodeBase64(asText(params.album)),
    crypt: 1,
    ct: 19,
    cv: 2111,
    interval: asNumber(params.duration),
    lrc_t: 0,
    qrc: 1,
    qrc_t: 0,
    roma: 1,
    roma_t: 0,
    singerName: encodeBase64(asText(params.artist)),
    songID: Number(id),
    songName: encodeBase64(asText(params.name)),
    trans: 1,
    trans_t: 0,
    type: 0,
  };
  let encrypted = asRecord(
    await qmRequest<unknown>("music.musichallSong.PlayLyricInfo", "GetPlayLyricInfo", base),
  ) as EncryptedLyric;
  if (!encrypted.lyric) return qmFail(404, "暂无歌词");
  let lrc = asNumber(encrypted.qrc_t) === 0 ? await decryptField(encrypted.lyric, "lrc") : "";
  const qrc =
    asNumber(encrypted.qrc_t) === 0 ? undefined : await decryptField(encrypted.lyric, "qrc");
  const transHex = encrypted.trans;
  const romaHex = encrypted.roma;
  if (!lrc && qrc) {
    encrypted = asRecord(
      await qmRequest<unknown>("music.musichallSong.PlayLyricInfo", "GetPlayLyricInfo", {
        ...base,
        qrc: 0,
        qrc_t: 0,
      }),
    ) as EncryptedLyric;
    lrc = await decryptField(encrypted.lyric, "lrc");
  }
  const trans = await decryptField(transHex, "trans");
  const roma = await decryptField(romaHex, "roma");
  return qmOk({
    ...(lrc ? { lrc } : {}),
    ...(qrc ? { qrc } : {}),
    ...(trans ? { trans } : {}),
    ...(roma ? { roma } : {}),
  });
};
