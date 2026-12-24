import type { Artist, Track } from "@shared/types/player";

/** 可由详情接口补全的轻量展示字段，与 Wave 3B 的共享补丁结构兼容 */
export type SongDisplayPatch = Omit<Partial<Track>, "artists"> & {
  artists?: Array<Pick<Artist, "avatar">>;
};

/**
 * 清理展示字段中的空文本
 * @param value - 接口字段
 * @returns 去除首尾空白后的文本，空值时为 undefined
 */
export const displayText = (value: unknown): string | undefined => {
  if (typeof value === "number" && !Number.isFinite(value)) return undefined;
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).trim();
  return text || undefined;
};

/**
 * 从发行日期提取四位年份
 * @param value - 官方日期文本
 * @returns 有效年份，缺失或格式不符时为 undefined
 */
export const displayYear = (value: unknown): number | undefined => {
  const text = displayText(value);
  const match = text ? /^(\d{4})(?:\D|$)/.exec(text) : null;
  const year = Number(match?.[1]);
  return Number.isInteger(year) && year >= 1000 && year <= 9999 ? year : undefined;
};

/**
 * 解析官方统计数量
 * @param value - 数字或数字文本
 * @returns 非负整数，无法解析时为 undefined
 */
export const displayCount = (value: unknown): number | undefined => {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  if (typeof value === "string" && !value.trim()) return undefined;
  const count = Number(value);
  return Number.isInteger(count) && count >= 0 ? count : undefined;
};

/**
 * 从归一化曲目提取仅包含真实字段的展示补丁
 * @param track - 平台详情转换后的 Track
 * @returns 可合并的展示补丁，没有可补字段时为 undefined
 */
export const trackToDisplayPatch = (track?: Track): SongDisplayPatch | undefined => {
  if (!track) return undefined;
  const patch: SongDisplayPatch = {};
  const album = track.album ? { ...track.album } : undefined;
  if (album) {
    album.cover = displayText(album.cover);
    album.coverOriginal = displayText(album.coverOriginal);
    album.artist = displayText(album.artist);
    if (album.id || displayText(album.name) || album.cover || album.coverOriginal) {
      patch.album = album;
    }
  }
  const cover = displayText(track.cover);
  if (cover) patch.cover = cover;
  const coverOriginal = displayText(track.coverOriginal);
  if (coverOriginal) patch.coverOriginal = coverOriginal;
  if (Number.isInteger(track.year) && Number(track.year) > 0) patch.year = track.year;
  const genre = displayText(track.genre);
  if (genre) patch.genre = genre;
  const artists = track.artists
    .map((artist) => ({ avatar: displayText(artist.avatar) }))
    .filter((artist): artist is { avatar: string } => !!artist.avatar);
  if (artists.length) patch.artists = artists;
  return Object.keys(patch).length ? patch : undefined;
};
