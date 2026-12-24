/**
 * QQ 音乐官方榜单详情
 */

import { PlatformRequestError, type PlatformModule } from "../../http";
import { secureUrl } from "../config";
import { qmRequest } from "../request";
import { asRecord, asText, positiveInt, qmFail, qmOk } from "../response";
import { normalizeQMSong, type QMAudioInfo } from "../song";

/**
 * 查询榜单信息与歌曲
 * @param params - `topid` 为榜单 ID，支持 `page`、`limit`、`period`
 * @returns 榜单元数据与当前页歌曲
 */
export const qqLeaderboard: PlatformModule = async (params) => {
  const rawTopid = asText(params.topid).trim();
  if (!rawTopid) return qmFail(400, "topid required");
  if (!/^\d+$/.test(rawTopid)) return qmFail(400, "topid must be numeric");
  const topid = Number(rawTopid);
  const limit = positiveInt(params.limit, 50);
  const page = positiveInt(params.page, 1);
  const offset = (page - 1) * limit;
  const data = asRecord(
    await qmRequest<unknown>("musicToplist.ToplistInfoServer", "GetDetail", {
      topid,
      num: limit,
      offset,
      period: asText(params.period),
    }),
  );
  const info = asRecord(data.data ?? data);
  if (!Array.isArray(data.songInfoList) && !Array.isArray(info.songInfoList)) {
    throw new PlatformRequestError("QQ 音乐榜单响应缺少歌曲列表", 502);
  }
  const rawSongs = Array.isArray(data.songInfoList) ? data.songInfoList : info.songInfoList;
  const songs = (rawSongs as unknown[])
    .map((entry) => {
      const outer = asRecord(entry);
      return normalizeQMSong(asRecord(outer.songInfo ?? entry) as unknown as QMAudioInfo);
    })
    .filter((song) => song.mid || song.id);
  return qmOk({
    title: asText(info.title),
    subTitle: asText(info.titleDetail ?? info.titleSub),
    updateTime: asText(info.updateTime ?? data.updateTime),
    cover: secureUrl(asText(info.headPicUrl ?? info.frontPicUrl ?? data.headPicUrl)),
    songs,
  });
};
