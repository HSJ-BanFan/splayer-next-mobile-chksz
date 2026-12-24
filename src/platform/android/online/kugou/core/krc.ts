/**
 * KRC 歌词解密与格式化
 *
 * 加密流程为 base64 去头 4 字节、16 字节定 key 循环 XOR、zlib inflate，
 * 明文再交给 lyric-kit 解析行级、逐字、翻译与罗马音
 */

import { formatLrcTime, parseKRC, toLRC } from "lyric-kit";
import { decodeName } from "../config";

/** KRC 解密使用的 16 字节循环密钥 */
const KRC_KEY = Uint8Array.from([
  0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
]);

/** 解密后的四种歌词文本 */
export interface KrcParsed {
  lrc: string;
  krc: string;
  trans: string;
  roma: string;
}

/**
 * 解压 zlib 包装的字节
 * @param data - XOR 后的原始 zlib 数据
 * @returns 解压后的字节
 */
const inflateBytes = async (data: Uint8Array): Promise<Uint8Array> => {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

/**
 * 解密 KRC 的 base64 密文
 * @param content - 上游返回的 base64 内容
 * @returns UTF-8 明文
 */
export const decryptKrc = async (content: string): Promise<string> => {
  if (!content) throw new Error("empty krc content");
  const binary = atob(content);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0)).subarray(4);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] ^= KRC_KEY[index % KRC_KEY.length];
  }
  return new TextDecoder("utf-8").decode(await inflateBytes(bytes));
};

/**
 * 解析解密后的 KRC 文本，返回完整与逐字歌词
 * @param raw - 解密后的原始 KRC 文本
 * @returns 四种歌词文本
 */
export const parseKrcText = (raw: string): KrcParsed => {
  let text = raw.replace(/\r/g, "");
  if (/^.*\[id:\$\w+\]\n/.test(text)) text = text.replace(/^.*\[id:\$\w+\]\n/, "");

  const result = parseKRC(text, { detectBackground: false });
  const lrc = toLRC(result.lines);
  const transLines = result.lines
    .filter((line) => line.translatedLyric)
    .map((line) => `[${formatLrcTime(line.startTime)}]${line.translatedLyric}`);
  const romaLines = result.lines
    .filter((line) => line.romanLyric)
    .map((line) => `[${formatLrcTime(line.startTime)}]${line.romanLyric}`);

  return {
    lrc: decodeName(lrc),
    krc: decodeName(text),
    trans: decodeName(transLines.join("\n")),
    roma: decodeName(romaLines.join("\n")),
  };
};

/**
 * 解密并解析上游返回的 KRC 内容
 * @param content - base64 编码的 KRC 密文
 * @returns 四种歌词文本
 */
export const decodeKrc = async (content: string): Promise<KrcParsed> => {
  return parseKrcText(await decryptKrc(content));
};
