/**
 * 纯 TS 的 MD5 实现
 *
 * WebView 里没有 Node 的 crypto，Web Crypto 也不提供 MD5，
 * 而 weapi / eapi 的签名链与手机号密码登录都依赖它，故手写一份
 */

/** 每轮左移位数 */
const SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
  20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6,
  10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

/** 由 sin 生成的 64 个常量，与 RFC 1321 表格一致 */
const TABLE = (() => {
  const table = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) {
    table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  }
  return table;
})();

/** 32 位循环左移 */
const rotateLeft = (value: number, shift: number): number =>
  ((value << shift) | (value >>> (32 - shift))) >>> 0;

/**
 * 计算 MD5 摘要
 * @param text - 待计算的字符串或原始字节，字符串按 UTF-8 编码
 * @returns 32 位小写十六进制摘要，与 Node 的 createHash("md5") 一致
 */
export const md5Hex = (text: string | Uint8Array): string => {
  const message = typeof text === "string" ? new TextEncoder().encode(text) : text;
  const blockCount = Math.floor((message.length + 8) / 64) + 1;
  const buffer = new Uint8Array(blockCount * 64);
  buffer.set(message);
  buffer[message.length] = 0x80;

  const view = new DataView(buffer.buffer);
  view.setUint32(buffer.length - 8, (message.length * 8) >>> 0, true);
  view.setUint32(buffer.length - 4, Math.floor(message.length / 536870912), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const words = new Uint32Array(16);

  for (let offset = 0; offset < buffer.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      words[i] = view.getUint32(offset + i * 4, true);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i += 1) {
      let mixed: number;
      let index: number;
      if (i < 16) {
        mixed = (b & c) | (~b & d);
        index = i;
      } else if (i < 32) {
        mixed = (d & b) | (~d & c);
        index = (5 * i + 1) % 16;
      } else if (i < 48) {
        mixed = b ^ c ^ d;
        index = (3 * i + 5) % 16;
      } else {
        mixed = c ^ (b | ~d);
        index = (7 * i) % 16;
      }

      const sum = (a + mixed + TABLE[i] + words[index]) | 0;
      const rotated = rotateLeft(sum, SHIFT[i]);
      a = d;
      d = c;
      c = b;
      b = (b + rotated) | 0;
    }

    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }

  return [a0, b0, c0, d0]
    .map((word) => {
      const bytes = new Uint8Array(4);
      new DataView(bytes.buffer).setUint32(0, word >>> 0, true);
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    })
    .join("");
};
