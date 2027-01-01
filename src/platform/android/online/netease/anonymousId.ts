import { bytesToBase64, hexToBytes, utf8ToBytes } from "../crypto/bytes";
import { md5Hex } from "../crypto/md5";

/** 官方匿名 ID 的 XOR 协议常量 */
const ID_XOR_KEY = "3go8&$8*3*3h0k(2)2";

/**
 * 生成官方匿名注册 username，保留 Base64 填充并替换 URL 不安全字符
 * @param deviceId - 稳定的设备标识
 * @returns URL-safe Base64 编码的设备标识与校验摘要
 */
export const encodeAnonymousId = (deviceId: string): string => {
  const bytes = Uint8Array.from(
    deviceId,
    (char, index) => char.charCodeAt(0) ^ ID_XOR_KEY.charCodeAt(index % ID_XOR_KEY.length),
  );
  const digest = bytesToBase64(hexToBytes(md5Hex(bytes)))
    .replace(/\//g, "_")
    .replace(/\+/g, "-");
  return bytesToBase64(utf8ToBytes(`${deviceId} ${digest}`))
    .replace(/\//g, "_")
    .replace(/\+/g, "-");
};
