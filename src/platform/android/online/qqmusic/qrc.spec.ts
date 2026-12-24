/**
 * QQ 音乐歌词解密测试，使用公开算法生成的确定文本向量
 */

import { describe, expect, it } from "vitest";
import { decryptQQMusicLyric } from "./qrc";

const DEFLATE_LRC_HEX =
  "af52cccedf3e0e06d78bbf0df18cd524251f909c53decdc1917e34c03ff736bafe25b6e8a821606bc509800a1d2fbede";
const DEFLATE_QRC_HEX =
  "bb1db48dc814ca52762919d1df4c8ebff5495688ecfdb4baf7632516776c7350a381e37364bedbf22d0df88f66535600";
const GZIP_TEXT_HEX =
  "f4c29a6eb0afc6f64c1c1cfcc8c9de26a1fa76e2122339de9ebee3cc90e01237a27b02aa779bf226";
const RAW_TEXT_HEX = "19d550474831b0e85d869b8a0ef588db";

describe("QQ 音乐歌词解密", () => {
  it("解密 zlib 压缩的 LRC", async () => {
    await expect(decryptQQMusicLyric(DEFLATE_LRC_HEX)).resolves.toBe(
      "[ti:测试]\n[00:00.00]验证歌词\n",
    );
  });

  it("解密 zlib 压缩的 QRC", async () => {
    await expect(decryptQQMusicLyric(DEFLATE_QRC_HEX)).resolves.toBe(
      "[0,1000](0,100,0)验(100,100,0)证(200,100,0)歌(300,100,0)词\n",
    );
  });

  it("兼容 gzip 与 raw deflate", async () => {
    await expect(decryptQQMusicLyric(GZIP_TEXT_HEX)).resolves.toBe("[00:01.00]gzip");
    await expect(decryptQQMusicLyric(RAW_TEXT_HEX)).resolves.toBe("[00:02.00]raw");
  });

  it("拒绝空值、非十六进制和损坏密文", async () => {
    await expect(decryptQQMusicLyric("")).rejects.toThrow("歌词密文为空");
    await expect(decryptQQMusicLyric("zz")).rejects.toThrow("不是有效十六进制");
    await expect(decryptQQMusicLyric("00".repeat(8))).rejects.toThrow();
  });
});
