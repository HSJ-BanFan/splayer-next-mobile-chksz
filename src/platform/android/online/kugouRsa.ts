/**
 * 酷狗账号资料接口要求的 RSA 无填充加密
 *
 * 网页凭据只在本地加密，不上传到任何第三方；公钥与桌面端保持一致
 */

/** 酷狗官方账号接口使用的 RSA 公钥 */
const KUGOU_PUBLIC_KEY =
  "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDIAG7QOELSYoIJvTFJhMpe1s/gbjDJX51HBNnEl5HXqTW6lQ7LC8jr9fWZTwuskn" +
  "p+sVGzwd40MwP6U5yDE27M/X1+UR4tvOGOqp94TJtQ1EPnWGWXngpeIW5GxoQGao1rmYWAu6oi1z9XkChrsUdC6DJE5E221wf/4W" +
  "LFxwAtRQIDAQAB";

/** 加密块固定为 1024 位 RSA */
const BLOCK_BYTES = 128;

/** 从 UTF-8 文本取大端整数 */
const toBigInt = (bytes: Uint8Array): bigint => {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return BigInt(`0x${hex || "0"}`);
};

/** 模幂运算 */
const modPow = (base: bigint, exponent: bigint, modulus: bigint): bigint => {
  let result = 1n;
  let value = base % modulus;
  let power = exponent;
  while (power > 0n) {
    if (power & 1n) result = (result * value) % modulus;
    value = (value * value) % modulus;
    power >>= 1n;
  }
  return result;
};

/** 读取 DER 元素的标签、值区间与整体结束位置 */
const readDer = (bytes: Uint8Array, offset: number) => {
  const tag = bytes[offset];
  let cursor = offset + 1;
  let length = bytes[cursor++];
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let index = 0; index < count; index += 1) {
      length = length * 256 + bytes[cursor++];
    }
  }
  return { tag, valueStart: cursor, end: cursor + length };
};

/** 从 X.509 SubjectPublicKeyInfo 中取出模数与指数 */
const readPublicKey = (): { modulus: bigint; exponent: bigint } => {
  const binary = atob(KUGOU_PUBLIC_KEY);
  const der = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const outer = readDer(der, 0);
  const algorithm = readDer(der, outer.valueStart);
  const bitString = readDer(der, algorithm.end);
  const rsaKey = readDer(der, bitString.valueStart + 1);
  const modulusNode = readDer(der, rsaKey.valueStart);
  const exponentNode = readDer(der, modulusNode.end);
  return {
    modulus: toBigInt(der.slice(modulusNode.valueStart, modulusNode.end)),
    exponent: toBigInt(der.slice(exponentNode.valueStart, exponentNode.end)),
  };
};

/**
 * 将账号参数加密为酷狗接口要求的 256 位十六进制密文
 * @param payload - 待加密的 token 与客户端时间
 * @returns 无填充 RSA 密文
 */
export const encryptKugouPayload = (payload: Record<string, string | number>): string => {
  const input = new TextEncoder().encode(JSON.stringify(payload));
  if (input.length > BLOCK_BYTES) throw new Error("酷狗登录凭据超出加密块长度");
  const block = new Uint8Array(BLOCK_BYTES);
  block.set(input, 0);
  const { modulus, exponent } = readPublicKey();
  const encrypted = modPow(toBigInt(block), exponent, modulus);
  return encrypted
    .toString(16)
    .padStart(BLOCK_BYTES * 2, "0")
    .toUpperCase();
};
