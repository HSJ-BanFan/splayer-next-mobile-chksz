import { describe, expect, it } from "vitest";
import { hasOwnTrackCover, resolveTrackCover, type CoverTrack } from "@shared/utils/track";

const SONG_COVER = "https://img.example.com/song-300.jpg";
const SONG_COVER_ORIGINAL = "https://img.example.com/song-1500.jpg";
const ALBUM_COVER = "https://img.example.com/album-300.jpg";
const ALBUM_COVER_ORIGINAL = "https://img.example.com/album-1500.jpg";

/**
 * 创建封面解析样本
 * @param patch - 覆盖样本中的部分字段
 * @returns 测试用曲目
 */
const coverTrack = (patch: Partial<CoverTrack> = {}): CoverTrack => ({
  cover: SONG_COVER,
  coverOriginal: SONG_COVER_ORIGINAL,
  album: { cover: ALBUM_COVER, coverOriginal: ALBUM_COVER_ORIGINAL },
  ...patch,
});

describe("曲目封面来源", () => {
  it("同时存在两种封面时缩略图与原图都优先使用单曲封面", () => {
    const track = coverTrack();

    expect(hasOwnTrackCover(track)).toBe(true);
    expect(resolveTrackCover(track)).toBe(SONG_COVER);
    expect(resolveTrackCover(track, "original")).toBe(SONG_COVER_ORIGINAL);
  });

  it("原图缺失时仍使用单曲缩略图，不把专辑原图当成单曲封面", () => {
    const track = coverTrack({ coverOriginal: undefined });

    expect(resolveTrackCover(track)).toBe(SONG_COVER);
    expect(resolveTrackCover(track, "original")).toBe(SONG_COVER);
  });

  it("只有单曲原图没有单曲缩略图时按展示尺寸复用单曲原图", () => {
    const track = coverTrack({ cover: undefined });

    expect(hasOwnTrackCover(track)).toBe(true);
    expect(resolveTrackCover(track)).toBe(SONG_COVER_ORIGINAL);
    expect(resolveTrackCover(track, "original")).toBe(SONG_COVER_ORIGINAL);
  });

  it("单曲没有自己的封面时才回退所属专辑封面", () => {
    const track = coverTrack({ cover: undefined, coverOriginal: undefined });

    expect(hasOwnTrackCover(track)).toBe(false);
    expect(resolveTrackCover(track)).toBe(ALBUM_COVER);
    expect(resolveTrackCover(track, "original")).toBe(ALBUM_COVER_ORIGINAL);
  });

  it("空字符串和空白不算单曲封面，仍回退专辑", () => {
    const track = coverTrack({ cover: "  ", coverOriginal: "\t" });

    expect(hasOwnTrackCover(track)).toBe(false);
    expect(resolveTrackCover(track)).toBe(ALBUM_COVER);
  });

  it("专辑只有缩略图时原图请求复用该缩略图", () => {
    const track = coverTrack({
      cover: undefined,
      coverOriginal: undefined,
      album: { cover: ` ${ALBUM_COVER} ` },
    });

    expect(resolveTrackCover(track, "original")).toBe(ALBUM_COVER);
  });

  it("单曲与专辑都没有封面或缺少曲目时返回空", () => {
    const track = coverTrack({
      cover: undefined,
      coverOriginal: undefined,
      album: { cover: undefined, coverOriginal: " " },
    });

    expect(hasOwnTrackCover(track)).toBe(false);
    expect(resolveTrackCover(track)).toBeUndefined();
    expect(resolveTrackCover(track, "original")).toBeUndefined();
    expect(resolveTrackCover(null)).toBeUndefined();
  });
});
