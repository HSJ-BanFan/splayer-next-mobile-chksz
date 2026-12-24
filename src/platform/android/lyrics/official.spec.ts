import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

const api = vi.hoisted(() => ({
  qqmusicCall: vi.fn(),
  kugouCall: vi.fn(),
}));
vi.mock("@/apis/qqmusic", () => ({ qqmusicCall: api.qqmusicCall }));
vi.mock("@/apis/kugou", () => ({ kugouCall: api.kugouCall }));

import { fetchOfficialLyric } from "./official";

const track = (source: Track["source"], id: string, extId?: string): Track => ({
  id,
  extId,
  source,
  title: "夜曲",
  artists: [{ name: "周杰伦" }],
  album: { name: "十一月的萧邦" },
  duration: 226_000,
});

describe("官方歌词映射", () => {
  beforeEach(() => vi.clearAllMocks());

  it("QQ 音乐使用数字 ID 请求，优先 QRC 并保留翻译与罗马音", async () => {
    api.qqmusicCall.mockResolvedValue({
      code: 200,
      qrc: "[0,100]逐字",
      lrc: "兜底",
      trans: "翻译",
      roma: "roma",
    });
    const result = await fetchOfficialLyric(
      "qqmusic",
      "0039MnYb0qxYhV",
      track("qqmusic", "0039MnYb0qxYhV", "10001"),
    );
    expect(api.qqmusicCall).toHaveBeenCalledWith(
      "lyric",
      expect.objectContaining({ id: "10001", mid: "0039MnYb0qxYhV", duration: 226000 }),
    );
    expect(result).toMatchObject({
      platform: "qqmusic",
      format: "qrc",
      content: "[0,100]逐字",
      translation: "翻译",
      translationFormat: "lrc",
      romaji: "roma",
      romajiFormat: "qrc",
      extra: { mid: "0039MnYb0qxYhV" },
    });
  });

  it("QQ 音乐只有 songmid 时明确报错，不伪造数字 ID", async () => {
    await expect(
      fetchOfficialLyric("qqmusic", "mid-only", track("qqmusic", "mid-only")),
    ).rejects.toThrow("缺少数字歌曲 ID");
    expect(api.qqmusicCall).not.toHaveBeenCalled();
  });

  it("酷狗按 hash 请求并传秒数时长", async () => {
    api.kugouCall.mockResolvedValue({ code: 200, krc: "逐字KRC", trans: "译文" });
    const result = await fetchOfficialLyric("kugou", "ABC123", track("kugou", "ABC123"));
    expect(api.kugouCall).toHaveBeenCalledWith("lyric", {
      hash: "ABC123",
      name: "夜曲",
      duration: 226,
    });
    expect(result).toMatchObject({
      platform: "kugou",
      format: "krc",
      content: "逐字KRC",
      translation: "译文",
    });
  });

  it("无歌词返回空结果而非伪造", async () => {
    api.kugouCall.mockResolvedValue({ code: 404, message: "empty lyric" });
    await expect(fetchOfficialLyric("kugou", "hash", track("kugou", "hash"))).resolves.toBeNull();
  });

  it("业务失败透传原因，不静默返回空歌词", async () => {
    api.kugouCall.mockResolvedValue({ code: 500, message: "没有可用歌词" });
    await expect(fetchOfficialLyric("kugou", "hash", track("kugou", "hash"))).rejects.toThrow(
      "kugou 歌词接口返回 500",
    );
  });
});
