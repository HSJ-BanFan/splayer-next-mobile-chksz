import type { Album, Artist, Track } from "../types/player";

/** 可供封面解析的最小曲目结构 */
export type CoverTrack = Pick<Track, "cover" | "coverOriginal"> & {
  album?: Pick<Album, "cover" | "coverOriginal">;
};

/** 封面尺寸，列表使用缩略图，全屏可见大图使用原图 */
export type CoverVariant = "thumbnail" | "original";

/**
 * 判断曲目是否真的带有自己的封面
 * @param track - 曲目
 * @returns 存在非空的歌曲自身封面时为 true，不把专辑封面算作自身封面
 */
export const hasOwnTrackCover = (track?: CoverTrack): boolean =>
  Boolean(track?.cover?.trim() || track?.coverOriginal?.trim());

/**
 * 解析用于展示的封面，歌曲自身封面优先，缺失时才回退所属专辑
 * @param track - 曲目
 * @param variant - 缩略图或原图，原图模式同层先选原图
 * @returns 可展示的地址，两种来源都缺失时为 undefined
 */
export const resolveTrackCover = (
  track: CoverTrack | null | undefined,
  variant: CoverVariant = "thumbnail",
): string | undefined => {
  if (!track) return undefined;
  const own =
    variant === "original"
      ? [track.coverOriginal, track.cover]
      : [track.cover, track.coverOriginal];
  const album =
    variant === "original"
      ? [track.album?.coverOriginal, track.album?.cover]
      : [track.album?.cover, track.album?.coverOriginal];
  for (const value of [...own, ...album]) {
    const url = value?.trim();
    if (url) return url;
  }
  return undefined;
};

/**
 * 获取有效的歌手记录
 * @param artists - 歌手数组
 * @returns 过滤掉 name 为空的歌手记录
 */
export const getValidArtists = (artists?: Artist[]): Artist[] =>
  (artists ?? []).filter((artist) => artist.name.trim().length > 0);

/**
 * 格式化歌手名称。
 * @param artists - 歌手数组
 * @param separator - 分隔符，默认 " / "
 * @returns 拼接后的歌手名称字符串
 */
export const formatArtists = (artists?: Artist[], separator = " / "): string =>
  getValidArtists(artists)
    .map((artist) => artist.name.trim())
    .join(separator);
