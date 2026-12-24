import { describe, expect, it } from "vitest";
import {
  SONG_DISPLAY_EMPTY_TEXT,
  buildSongDisplay,
  collectCoverCandidates,
  normalizeSongFacets,
  normalizeSongRating,
} from "@shared/utils/songDisplay";

describe("歌曲展示模型", () => {
  it("封面依次回退歌曲、专辑、歌手头像并去重", () => {
    const candidates = collectCoverCandidates({
      cover: " ",
      coverOriginal: " https://img.test/song.jpg ",
      album: { name: "专辑", cover: "https://img.test/album.jpg" },
      artists: [{ avatar: "https://img.test/artist.jpg" }, { avatar: "https://img.test/song.jpg" }],
    });
    expect(candidates).toEqual([
      "https://img.test/song.jpg",
      "https://img.test/album.jpg",
      "https://img.test/artist.jpg",
    ]);
    expect(
      buildSongDisplay({ album: { name: "专辑", cover: "https://img.test/album.jpg" } }).cover,
    ).toBe("https://img.test/album.jpg");
    expect(buildSongDisplay(null).cover).toBeUndefined();
  });

  it("原图模式优先各层原图", () => {
    expect(
      collectCoverCandidates(
        {
          cover: "small-song",
          coverOriginal: "large-song",
          album: { name: "专辑", cover: "small-album", coverOriginal: "large-album" },
          artists: [{ avatar: "artist" }],
        },
        "original",
      ),
    ).toEqual(["large-song", "small-song", "large-album", "small-album", "artist"]);
  });

  it("归一化数字、字符串和对象评分并拒绝非法值", () => {
    expect(normalizeSongRating(8.66)).toEqual({ score: 8.7, max: 10 });
    expect(normalizeSongRating("87", undefined, 42)).toEqual({ score: 87, max: 100, count: 42 });
    expect(normalizeSongRating({ score: 9.1, max: 10, votes: 3, source: "detail" })).toEqual({
      score: 9.1,
      max: 10,
      count: 3,
      source: "detail",
    });
    expect(normalizeSongRating("")).toBeUndefined();
    expect(normalizeSongRating("abc")).toBeUndefined();
    expect(normalizeSongRating(-1)).toBeUndefined();
    expect(normalizeSongRating(11, 10)).toBeUndefined();
  });

  it("评分缺失或非法显示暂无", () => {
    expect(buildSongDisplay({ title: "x" }).ratingText).toBe(SONG_DISPLAY_EMPTY_TEXT);
    expect(buildSongDisplay({ rating: "NaN" }).ratingText).toBe("暂无");
    expect(buildSongDisplay({ rating: 9.25 }).ratingText).toBe("9.3");
    expect(buildSongDisplay({ rating: 76 }).ratingText).toBe("76%");
  });

  it("兼容对象、数组与旧版标签分面并过滤空值", () => {
    expect(
      normalizeSongFacets({
        facets: { genre: ["流行", "流行", " "], mood: { label: "听感", values: ["治愈"] } },
        language: "华语",
      }),
    ).toEqual([
      { key: "genre", label: "风格", values: ["流行"] },
      { key: "mood", label: "听感", values: ["治愈"] },
      { key: "language", label: "语言", values: ["华语"] },
    ]);
    expect(
      normalizeSongFacets({
        facets: [{ key: "scene", label: "场景", values: [{ name: "夜晚" }, "学习"] }],
        tags: ["OST"],
      }),
    ).toEqual([
      { key: "scene", label: "场景", values: ["夜晚", "学习"] },
      { key: "tags", label: "标签", values: ["OST"] },
    ]);
  });

  it("详情补丁覆盖缺失评分和分面，不丢原封面", () => {
    const display = buildSongDisplay(
      { title: "x", cover: "https://img.test/own.jpg", rating: undefined, tags: ["城市"] },
      { rating: 8.1, facets: { mood: ["松弛"] } },
    );
    expect(display.cover).toBe("https://img.test/own.jpg");
    expect(display.ratingText).toBe("8.1");
    expect(display.facets.map((item) => item.key)).toEqual(["mood", "tags"]);
    expect(display.facetsText).toContain("松弛");
  });

  it("详情补丁的未返回字段不会清空列表已有展示", () => {
    const display = buildSongDisplay(
      { title: "x", cover: "https://img.test/own.jpg", rating: 7.8, facets: { genre: ["民谣"] } },
      { rating: undefined, facets: null, tags: undefined },
    );
    expect(display.cover).toBe("https://img.test/own.jpg");
    expect(display.ratingText).toBe("7.8");
    expect(display.facets).toEqual([{ key: "genre", label: "风格", values: ["民谣"] }]);
  });

  it("缺失分面仍返回空列表与暂无占位", () => {
    const display = buildSongDisplay({ title: "x" });
    expect(display.facets).toEqual([]);
    expect(display.facetsText).toBe("暂无");
  });
});
