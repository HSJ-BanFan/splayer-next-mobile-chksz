/**
 * QQ 音乐歌单详情
 */

import type { QMSong } from "@shared/types/platform/qqmusic";
import { isExplicitLabel, stripExplicitLabel } from "@shared/utils/explicit";
import { httpPlugin } from "../../../plugins/http";
import { PlatformRequestError, type PlatformModule } from "../../http";
import { formatSingerName, QM_HEADERS, secureUrl, stripHighlight } from "../config";
import { asNumber, asRecord, asText, qmFail, qmOk } from "../response";
import { qmPictureUrl } from "../song";

/** 歌单接口超时，与原生其他 QQ 请求一致 */
const REQUEST_TIMEOUT_MS = 20000;

/**
 * 去除官方 JSONP 回调外壳
 * @param body - 原始响应文本
 * @returns JSON 文本
 */
const unwrapJsonp = (body: string): string => {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) return trimmed;
  if (!/^[A-Za-z_$][\w$]*\s*\(/.test(trimmed)) throw new Error("不是 JSONP");
  return trimmed.replace(/^[A-Za-z_$][\w$]*\s*\(/, "").replace(/\)\s*;?$/, "");
};

/**
 * 归一化歌单歌曲，保留官方大小与付费字段
 * @param value - 上游歌单歌曲
 * @returns 渲染层歌曲结构
 */
const normalizePlaylistSong = (value: unknown): QMSong => {
  const item = asRecord(value);
  const file = asRecord(item.file);
  const pay = asRecord(item.pay);
  const payAlbum = asNumber(pay.payalbum);
  const payPlay = asNumber(pay.payplay);
  const singers = Array.isArray(item.singer) ? (item.singer as Array<{ name?: string }>) : [];
  const albumMid = asText(item.albummid);
  const rawName = asText(item.songname ?? item.name);
  const explicit = isExplicitLabel(asText(item.title_extra)) || isExplicitLabel(rawName);
  return {
    id: asText(item.songid ?? item.id),
    mid: asText(item.songmid ?? item.mid),
    name: explicit ? stripExplicitLabel(rawName) : rawName,
    explicit: explicit || undefined,
    artist: formatSingerName(singers),
    artists: singers,
    album: asText(item.albumname ?? asRecord(item.album).name),
    albumMid,
    duration: asNumber(item.interval) * 1000,
    mediaMid: asText(item.strMediaMid ?? file.media_mid),
    pay: {
      payalbum:
        payAlbum || (asNumber(pay.pay_month) === 0 && asNumber(pay.price_album) > 0 ? 1 : 0),
      payplay: payPlay || asNumber(pay.pay_play),
    },
    size128: asNumber(item.size128 ?? file.size_128mp3),
    size320: asNumber(item.size320 ?? file.size_320mp3),
    sizeApe: asNumber(item.sizeape ?? file.size_ape),
    sizeFlac: asNumber(item.sizeflac ?? file.size_flac),
    sizeOgg: asNumber(item.size192ogg ?? file.size_192ogg),
    sizeHiRes: asNumber(item.sizehires ?? file.size_hires),
    cover: qmPictureUrl(albumMid),
    coverOriginal: qmPictureUrl(albumMid, 800),
  };
};

/**
 * 查询公开歌单详情
 * @param params - `id` 为歌单 ID；私有歌单由原生 cookie 罐提供访问权
 * @returns 歌单元数据与歌曲
 */
export const qqSongList: PlatformModule = async (params) => {
  const rawId = asText(params.id).trim();
  if (!rawId) return qmFail(400, "id required");
  const url =
    "https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg" +
    `?type=1&json=1&utf8=1&onlysonglist=0&platform=yqq&needNewCode=0&disstid=${encodeURIComponent(rawId)}`;
  const response = await httpPlugin.request({
    url,
    method: "GET",
    headers: { ...QM_HEADERS, Referer: "https://y.qq.com/" },
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (response.status >= 400) {
    throw new PlatformRequestError(`QQ 音乐歌单接口返回 ${response.status}`, response.status);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(unwrapJsonp(String(response.body ?? ""))) as unknown;
  } catch {
    throw new PlatformRequestError("QQ 音乐歌单接口响应不是有效 JSONP", response.status, {
      text: String(response.body ?? "").slice(0, 200),
    });
  }
  const body = asRecord(payload);
  const code = asNumber(body.code, -1);
  if (code !== 0) {
    throw new PlatformRequestError(`QQ 音乐歌单接口错误：code=${code}`, response.status, { code });
  }
  const playlist = asRecord(Array.isArray(body.cdlist) ? body.cdlist[0] : undefined);
  if (!Object.keys(playlist).length) return qmFail(404, "歌单不存在");
  if (!Array.isArray(playlist.songlist)) {
    throw new PlatformRequestError("QQ 音乐歌单响应缺少歌曲列表", 502);
  }
  const songs = playlist.songlist.map(normalizePlaylistSong).filter((song) => song.mid || song.id);
  return qmOk({
    id: asText(playlist.disstid) || rawId,
    name: stripHighlight(asText(playlist.dissname)),
    description: asText(playlist.desc),
    creator: asText(playlist.nickname),
    cover: secureUrl(asText(playlist.logo)),
    playCount: asNumber(playlist.visitnum),
    total: asNumber(playlist.songnum, songs.length),
    songs,
  });
};
