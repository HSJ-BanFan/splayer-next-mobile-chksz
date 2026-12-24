/**
 * 酷狗公共归一化与分页的单元测试
 *
 * 固定集合字段映射、完整性校验及 KRC 解压解析行为
 */

import { describe, expect, it, vi } from "vitest";
import { kgSongToTrack } from "@/utils/format/kugou";
import { normalizeKugouComment, normalizeKugouCommentPage } from "./core/comment";
import { decryptKrc, decodeKrc, parseKrcText } from "./core/krc";
import { fetchAllPages } from "./core/pagination";
import { normalizeKGSong } from "./core/song";

/** KRC 固定循环密钥，与实现独立地固定在测试中 */
const KRC_KEY = Uint8Array.from([
  0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
]);

/**
 * 生成与酷狗格式一致的 KRC 密文
 * @param text - 期望的明文
 * @returns base64 密文
 */
const encodeKrc = async (text: string): Promise<string> => {
  const compressed = new Uint8Array(
    await new Response(
      new Blob([new TextEncoder().encode(text)])
        .stream()
        .pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer(),
  );
  const encrypted = new Uint8Array(4 + compressed.length);
  encrypted.set([0xde, 0xad, 0xbe, 0xef]);
  for (let index = 0; index < compressed.length; index += 1) {
    encrypted[4 + index] = compressed[index] ^ KRC_KEY[index % KRC_KEY.length];
  }
  return btoa(String.fromCharCode(...encrypted));
};

describe("酷狗资源归一化", () => {
  it("补全歌曲身份、音质、时长与集合级专辑字段", () => {
    const song = normalizeKGSong(
      {
        base: {
          audio_id: 11,
          album_audio_id: 22,
          audio_name: "歌曲",
          author_name: "备用歌手",
          album_id: 0,
        },
        audio_info: {
          hash: "base",
          filesize: 500,
          hash_320: "high320",
          filesize_320: 1500,
          hash_flac: "lossless",
          filesize_flac: 5000,
          timelength: 240000,
        },
        authors: [
          { author_id: "7", author_name: "歌手&nbsp;甲" },
          { author_name: "歌手乙" },
          { author_name: "" },
        ],
        album_info: { album_name: "专辑&amp;名" },
        trans_param: { union_cover: "http://cover.test/{size}.jpg" },
        extend: { disc: 2, cd_name: "第二碟" },
        deprecated: { pay_type: 3, price: 1, pkg_price: 18, feetype: 1 },
        copyright: { privilege: 8 },
      },
      {
        albumId: "99",
        albumArtist: "合集歌手",
        cover: "http://fallback.test/{size}.jpg",
        year: 2024,
        track: 5,
      },
    );

    expect(song).toMatchObject({
      id: "11",
      audioId: 11,
      albumAudioId: 22,
      hash: "base",
      name: "歌曲",
      artist: "歌手 甲 / 歌手乙",
      artists: [
        { id: "7", name: "歌手 甲" },
        { id: undefined, name: "歌手乙" },
      ],
      artistId: "7",
      album: "专辑&名",
      albumId: "99",
      albumArtist: "合集歌手",
      disc: 2,
      discTitle: "第二碟",
      track: 5,
      year: 2024,
      albumCover: "https://cover.test/300.jpg",
      albumCoverOriginal: "https://cover.test/480.jpg",
      cover: "https://cover.test/300.jpg",
      coverOriginal: "https://cover.test/480.jpg",
      duration: 240000,
      interval: 240,
      qualities: ["128k", "320k", "flac"],
      hashes: { "128k": "base", "320k": "high320", flac: "lossless" },
      sizes: { "128k": 500, "320k": 1500, flac: 5000 },
      pay: { payplay: 3, privilege: 8, price: 1, pkg_price: 18, feetype: 1 },
    });
  });

  it("无音质体积时不虚构可用档位，缺歌手数组时按顿号拆分", () => {
    const song = normalizeKGSong({
      base: { audio_name: "纯音频", author_name: "甲、乙", album_id: "12" },
      audio_info: { hash: "unknown-quality", duration: 125000 },
    });

    expect(song.hash).toBe("unknown-quality");
    expect(song.qualities).toEqual([]);
    expect(song.hashes).toEqual({});
    expect(song.sizes).toEqual({});
    expect(song.artists).toEqual([
      { id: undefined, name: "甲" },
      { id: undefined, name: "乙" },
    ]);
    expect(song.albumId).toBe("12");
    expect(song.duration).toBe(125000);
  });

  it("归一化歌曲可由现有格式化器直接转换为含专辑封面的播放曲目", () => {
    const song = normalizeKGSong({
      base: {
        audio_id: 11,
        album_audio_id: 22,
        audio_name: "歌曲",
        author_name: "歌手甲",
        album_id: 99,
      },
      audio_info: {
        hash_128: "hash-128",
        filesize_128: 500,
        timelength_128: 240000,
        hash_320: "hash-320",
        filesize_320: 1500,
        timelength_320: 240000,
      },
      authors: [{ author_id: "7", author_name: "歌手甲" }],
      album_info: { album_name: "专辑", cover: "http://cover.test/{size}.jpg" },
      deprecated: { pay_type: 0 },
    });

    const track = kgSongToTrack(song);
    expect(track).toMatchObject({
      id: "hash-128",
      extId: "22",
      source: "kugou",
      title: "歌曲",
      artists: [{ id: "7", name: "歌手甲" }],
      album: {
        id: "99",
        name: "专辑",
        cover: "https://cover.test/300.jpg",
        coverOriginal: "https://cover.test/480.jpg",
      },
      duration: 240000,
      cover: "https://cover.test/300.jpg",
      coverOriginal: "https://cover.test/480.jpg",
      fee: 0,
    });
    expect(track.quality).toMatchObject({ codec: "mp3", bitRate: 320000 });
  });
});

describe("酷狗全量分页", () => {
  it("有总数时并发拉取剩余页并保持页序", async () => {
    const active = new Set<number>();
    let maxConcurrency = 0;
    const requestPage = vi.fn(async (page: number) => {
      active.add(page);
      maxConcurrency = Math.max(maxConcurrency, active.size);
      await Promise.resolve();
      active.delete(page);
      return {
        items: [page * 10 + 1, page * 10 + 2],
        total: 5,
      };
    });

    const result = await fetchAllPages(requestPage, 2);

    expect(result).toEqual({ items: [11, 12, 21, 22, 31], total: 5 });
    expect(requestPage.mock.calls.map(([page]) => page)).toEqual([1, 2, 3]);
    expect(maxConcurrency).toBe(2);
  });

  it("缺总数时顺序拉到首个不足一页的结果", async () => {
    const pages = [[1, 2], [3, 4], [5]];
    const requestPage = vi.fn(async (page: number) => ({ items: [...pages[page - 1]] }));

    await expect(fetchAllPages(requestPage, 2)).resolves.toEqual({
      items: [1, 2, 3, 4, 5],
      total: 5,
    });
    expect(requestPage.mock.calls.map(([page]) => page)).toEqual([1, 2, 3]);
  });

  it("实际条目少于服务端总数时拒绝返回残缺列表", async () => {
    const requestPage = async (page: number) => ({ items: page === 1 ? [1, 2] : [3], total: 5 });
    await expect(fetchAllPages(requestPage, 2)).rejects.toThrow("KG 列表数据不完整");
  });

  it("任一分页失败时向调用方传播错误", async () => {
    const failure = new Error("page failed");
    const requestPage = vi.fn(async (page: number) => {
      if (page === 2) throw failure;
      return { items: [1], total: 3 };
    });
    await expect(fetchAllPages(requestPage, 1)).rejects.toBe(failure);
  });
});

describe("酷狗评论归一化", () => {
  it("映射用户、时间、点赞、回复、位置与图片", () => {
    const comment = normalizeKugouComment({
      id: 101,
      content: " 好听 ",
      addtime: "2024-01-02 03:04:05",
      user_id: 88,
      user_name: "听众",
      user_pic: "http://avatar.test/a.jpg",
      location: "上海",
      like: { count: 12 },
      reply_num: 3,
      images: [{ url: "http://image.test/1.jpg" }, { url: " " }],
    });

    expect(comment).toMatchObject({
      id: "101",
      text: "好听",
      userId: "88",
      userName: "听众",
      avatar: "http://avatar.test/a.jpg",
      location: "上海",
      likedCount: 12,
      replyTotal: 3,
      images: ["http://image.test/1.jpg"],
    });
    expect(Number.isFinite(comment?.time)).toBe(true);
  });

  it("丢弃缺 id 或正文的评论并支持 data 包装分页", () => {
    expect(normalizeKugouComment({ id: "", content: "正文" })).toBeNull();
    expect(normalizeKugouComment({ id: 1, content: "  " })).toBeNull();

    const page = normalizeKugouCommentPage(
      {
        data: {
          count: 9,
          current_page: 2,
          list: [
            { id: "1", content: "甲" },
            { id: "2", content: "" },
            { id: "3", content: "乙" },
          ],
        },
      },
      2,
      20,
    );
    expect(page).toEqual({
      list: [
        { id: "1", userName: "", text: "甲" },
        { id: "3", userName: "", text: "乙" },
      ],
      total: 9,
      page: 2,
      limit: 20,
    });
    expect(normalizeKugouCommentPage({ list: [{ id: 4, content: "丙" }] }, 1, 10)).toMatchObject({
      total: 1,
      page: 1,
      limit: 10,
    });
  });
});

describe("酷狗 KRC 解码", () => {
  it("跳过四字节头并循环 XOR 后解压 UTF-8", async () => {
    const plain = "[ti:测试]\n[00:01.00]<0,500,0>你<500,500,0>好";
    const encrypted = await encodeKrc(plain);
    await expect(decryptKrc(encrypted)).resolves.toBe(plain);
  });

  it("输出 LRC 文本与原始 KRC 文本", async () => {
    const plain = "[ti:测试]\n[00:01.00]<0,500,0>你<500,500,0>好";
    const parsed = await decodeKrc(await encodeKrc(plain));
    expect(parsed.krc).toBe(plain);
    expect(parsed.lrc).toContain("你");
    expect(parsed.lrc).toContain("好");
    expect(parsed.lrc).toMatch(/\[00:01/);
    expect(parseKrcText(plain).lrc).toBe(parsed.lrc);
  });

  it("空密文与损坏密文显式失败", async () => {
    await expect(decryptKrc("")).rejects.toThrow("empty krc content");
    await expect(decodeKrc("!!!not-base64!!!")).rejects.toThrow();
  });
});
