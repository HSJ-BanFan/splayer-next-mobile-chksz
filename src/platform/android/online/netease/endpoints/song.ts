/**
 * 歌曲相关接口（详情、播放地址、歌词、播放日志、心动模式）
 */

import type { NeteaseModule } from "../types";
import { numberParam, stringParam } from "../types";

/**
 * 歌曲详情
 * @param query - ids，逗号分隔
 * @param request - 请求函数
 * @returns 歌曲列表与权限信息
 */
const songDetail: NeteaseModule = (query, request) => {
  const ids = stringParam(query.ids)
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  return request(
    "/api/v3/song/detail",
    { c: `[${ids.map((id) => `{"id":${id}}`).join(",")}]` },
    { crypto: "eapi" },
  );
};

/**
 * 播放地址
 *
 * 桌面端走 xeapi（客户端专属签名），渲染层无法复刻那套握手，改用等价的 eapi；
 * level 为 sky / vivid 时需要额外的沉浸声字段
 * @param query - id / ids / level / immerseType
 * @param request - 请求函数
 * @returns 播放地址列表，url 为空表示无版权或需要 VIP
 */
const songUrl: NeteaseModule = (query, request) => {
  const ids = query.id ?? query.ids ?? "";
  const level = stringParam(query.level, "exhigh");
  const data: Record<string, unknown> = {
    ids: `[${stringParam(ids)
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
      .join(",")}]`,
    level,
    encodeType: "flac",
  };
  if (level === "sky") {
    data.immerseType = stringParam(query.immerseType, "c51");
  }
  if (level === "vivid") {
    data.encodeType = "mp3";
  }
  return request("/api/song/enhance/player/url/v1", data, { crypto: "eapi" });
};

/**
 * 下载地址
 * @param query - id / level
 * @param request - 请求函数
 * @returns 下载地址
 */
const songDownloadUrl: NeteaseModule = (query, request) =>
  request(
    "/api/song/enhance/download/url/v1",
    { id: query.id, level: stringParam(query.level, "exhigh") },
    { crypto: "eapi" },
  );

/**
 * 歌词（旧版，含翻译与罗马音）
 * @param query - id
 * @param request - 请求函数
 * @returns 歌词
 */
const lyric: NeteaseModule = (query, request) =>
  request(
    "/api/song/lyric",
    { id: query.id, tv: -1, lv: -1, rv: -1, kv: -1, _nmclfl: 1 },
    { crypto: "eapi" },
  );

/**
 * 歌词（新版，含逐字歌词）
 * @param query - id
 * @param request - 请求函数
 * @returns 歌词
 */
const lyricNew: NeteaseModule = (query, request) =>
  request(
    "/api/song/lyric/v1",
    { id: query.id, cp: false, tv: 0, lv: 0, rv: 0, kv: 0, yv: 0, ytv: 0, yrv: 0 },
    { crypto: "eapi" },
  );

/**
 * 播放日志上报
 *
 * 桌面端走网页 SDK 的日志出口，Android 用客户端 eapi 的同一端点，字段保持一致
 * @param query - id / action(startPlay|play) / time / resourceType
 * @param request - 请求函数
 * @returns 上报结果
 */
const scrobble: NeteaseModule = async (query, request) => {
  const id = stringParam(query.id);
  if (!/^\d+$/.test(id) || id === "0") {
    return { status: 400, body: { code: 400, msg: "缺少有效的资源 ID" }, setCookie: [] };
  }
  const action = stringParam(query.action, "play");
  if (action !== "startPlay" && action !== "play") {
    return { status: 400, body: { code: 400, msg: "播放日志动作无效" }, setCookie: [] };
  }
  const time = numberParam(query.time, 0);
  if (action === "play" && time <= 0) {
    return { status: 400, body: { code: 400, msg: "缺少有效的播放时长" }, setCookie: [] };
  }
  const json: Record<string, unknown> = {
    mainSite: "2",
    mainSiteWeb: "2",
    id,
    type: query.resourceType === "dj" ? "dj" : "song",
    content: "",
  };
  if (action === "play") {
    json.time = time;
    json.wifi = 0;
    json.download = 0;
  }
  return request("/api/feedback/weblog", { logs: JSON.stringify([{ action, json }]) });
};

/**
 * 心动模式 / 智能播放列表
 * @param query - id / type / pid / sid / count
 * @param request - 请求函数
 * @returns 推荐歌曲列表
 */
const playmodeIntelligence: NeteaseModule = (query, request) =>
  request(
    "/api/playmode/intelligence/list",
    {
      songId: query.id,
      type: query.type ?? "fromPlayOne",
      playlistId: query.pid,
      startMusicId: query.sid ?? query.id,
      count: numberParam(query.count, 1),
    },
    { crypto: "weapi" },
  );

/**
 * 心动模式「更多推荐」
 * @param query - songIds / currentPlaySongId / source
 * @param request - 请求函数
 * @returns 续推歌曲列表与算法映射
 */
const homepageMoreRcmdSong: NeteaseModule = (query, request) =>
  request(
    "/api/homepage/more/rcmd/song",
    {
      songIds: query.songIds,
      currentPlaySongId: query.currentPlaySongId,
      source: query.source ?? "curlist_more_rcmd",
    },
    { crypto: "weapi" },
  );

/** 歌曲相关接口表 */
export const songModules: Record<string, NeteaseModule> = {
  song_detail: songDetail,
  song_url: songUrl,
  song_url_v1: songUrl,
  song_download_url: songDownloadUrl,
  lyric,
  lyric_new: lyricNew,
  scrobble,
  playmode_intelligence: playmodeIntelligence,
  homepage_more_rcmd_song: homepageMoreRcmdSong,
};
