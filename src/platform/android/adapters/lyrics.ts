import type { LyricsApi } from "@shared/types/lyrics";
import type { OpenccApi } from "@shared/types/opencc";
import { androidLyricsApi } from "../lyrics";

/** 歌词分组，读取音频标签内嵌歌词、外挂歌词文件与网易云在线歌词 */
export const createLyricsApi = (): LyricsApi => androidLyricsApi;

/** 繁简转换分组 */
export const createOpenccApi = (): OpenccApi => {
  const unsupported = (): Promise<never> =>
    Promise.reject(new Error("Android 暂未实现 OpenCC 中文简繁转换"));
  return {
    convert: unsupported,
    convertBatch: unsupported,
  };
};
