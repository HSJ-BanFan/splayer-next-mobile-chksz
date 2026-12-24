/**
 * QQ 音乐接口名到实现的映射
 *
 * 只覆盖渲染层实际调用的接口，未注册的名字直接报错，
 * 与酷我、网易云的 api.ts 保持同一种失败语义
 */

import type { PlatformModule, PlatformResponse } from "../http";
import { qqAlbum } from "./endpoints/album";
import { qqArtist } from "./endpoints/artist";
import { qqComment } from "./endpoints/comment";
import { qqCover } from "./endpoints/cover";
import { qqLeaderboard } from "./endpoints/leaderboard";
import { qqLyric } from "./endpoints/lyric";
import { qqMatch } from "./endpoints/match";
import { qqRecommend } from "./endpoints/recommend";
import { qqSearch } from "./endpoints/search";
import { qqSongInfo } from "./endpoints/songInfo";
import { qqSongList } from "./endpoints/songList";
import { qqSongUrl } from "./endpoints/songUrl";
import { qqUserDetail } from "./endpoints/userDetail";

/** 全部已实现接口 */
const modules: Record<string, PlatformModule> = {
  search: qqSearch,
  song_url: qqSongUrl,
  songUrl: qqSongUrl,
  song_info: qqSongInfo,
  songDetail: qqSongInfo,
  lyric: qqLyric,
  comment: qqComment,
  album: qqAlbum,
  artist: qqArtist,
  song_list: qqSongList,
  playlist: qqSongList,
  songList: qqSongList,
  leaderboard: qqLeaderboard,
  match: qqMatch,
  user_detail: qqUserDetail,
  userDetail: qqUserDetail,
  user: qqUserDetail,
  cover: qqCover,
  recommend: qqRecommend,
};

/**
 * 调用 QQ 音乐接口
 * @param name - 接口名
 * @param params - 接口参数
 * @returns 状态码与响应体
 */
export const callQQMusic = async (
  name: string,
  params: Record<string, unknown> = {},
): Promise<PlatformResponse> => {
  const module = Object.prototype.hasOwnProperty.call(modules, name) ? modules[name] : undefined;
  if (!module) throw new Error(`Android 暂不支持该接口：${name}`);
  return module(params);
};
