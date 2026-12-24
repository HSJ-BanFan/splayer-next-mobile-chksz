/**
 * QQ 音乐歌词解密与解压，使用 Web 标准 API 以兼容 Android
 */

import { qrcDecrypt } from "./tripledes";

/** LDDC 公开的 Triple DES 算法参数 */
const QRC_KEY = new TextEncoder().encode("!@#)(*$%123ZXC!@!@#)(NHL");

/** WebView 支持的压缩格式 */
const INFLATE_FORMATS = ["deflate", "deflate-raw", "gzip"] as const;

/**
 * 将十六进制密文转为字节
 * @param hex - 十六进制文本
 * @returns 原始密文字节
 */
const decodeHex = (hex: string): Uint8Array => {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new Error("QQ 音乐歌词密文不是有效十六进制");
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < hex.length; index += 2) {
    bytes[index / 2] = Number.parseInt(hex.slice(index, index + 2), 16);
  }
  return bytes;
};

/**
 * 解压字节，尝试 zlib、raw deflate 与 gzip；原始文本直接按 UTF-8 解码
 * @param bytes - 已解密的字节
 * @returns 歌词文本
 */
const decodePlain = async (bytes: Uint8Array): Promise<string> => {
  const candidates = [bytes];
  const blockPadding = bytes[bytes.length - 1];
  if (
    blockPadding >= 1 &&
    blockPadding <= 8 &&
    bytes.slice(-blockPadding).every((byte) => byte === blockPadding)
  ) {
    candidates.push(bytes.slice(0, -blockPadding));
  }
  for (let padding = 1; padding <= 8; padding += 1) {
    if (bytes.slice(-padding).every((byte) => byte === 0)) {
      candidates.push(bytes.slice(0, -padding));
    }
  }
  for (const candidate of candidates) {
    for (const format of INFLATE_FORMATS) {
      try {
        const source = new Response(candidate as unknown as BodyInit).body;
        if (!source) throw new Error("当前运行环境缺少流式解压能力");
        const stream = source.pipeThrough(new DecompressionStream(format));
        const text = await new Response(stream).text();
        if (text) return text;
      } catch {
        // 同一密文可能带有块填充，继续尝试其他候选
      }
    }
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("[") || text.includes("<")) return text;
  } catch {
    // 非 UTF-8 字节通常是未被识别的压缩格式
  }
  throw new Error("QQ 音乐歌词解压失败");
};

/**
 * 解密官方 crypt=1 返回的十六进制歌词
 * @param hex - 十六进制加密歌词
 * @returns 明文 LRC、QRC 或翻译歌词
 */
export const decryptQQMusicLyric = async (hex: string): Promise<string> => {
  if (!hex) throw new Error("QQ 音乐歌词密文为空");
  const decrypted = qrcDecrypt(decodeHex(hex.trim()), QRC_KEY);
  return decodePlain(decrypted);
};
