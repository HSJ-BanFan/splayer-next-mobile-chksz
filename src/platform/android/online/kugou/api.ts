/**
 * 酷狗接口名到实现的映射
 *
 * 只覆盖渲染层实际调用的接口，未注册的名字直接报错，
 * 与酷我、网易云的 api.ts 保持同一种失败语义
 */

import { kgAlbum } from "./endpoints/album";
import { kgArtist } from "./endpoints/artist";
import { kgPlaylist } from "./endpoints/playlist";
import { kgSearch } from "./endpoints/search";
import { kgSongUrl } from "./endpoints/songUrl";
import type { PlatformModule, PlatformResponse } from "../http";

/** 全部已实现接口 */
const modules: Record<string, PlatformModule> = {
  search: kgSearch,
  song_url: kgSongUrl,
  artist: kgArtist,
  album: kgAlbum,
  playlist: kgPlaylist,
};

/**
 * 调用酷狗接口
 * @param name - 接口名
 * @param params - 接口参数
 * @returns 状态码与响应体
 */
export const callKugou = async (
  name: string,
  params: Record<string, unknown> = {},
): Promise<PlatformResponse> => {
  const module = Object.prototype.hasOwnProperty.call(modules, name) ? modules[name] : undefined;
  if (!module) throw new Error(`Android 暂不支持该接口：${name}`);
  return module(params);
};
