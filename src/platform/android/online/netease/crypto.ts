/**
 * 网易云请求加密链
 *
 * 与 electron/main/apis/netease/core/crypto.ts 逐行对齐：
 * weapi 是 AES-128-CBC 两次再对随机密钥做裸 RSA 反转，eapi 是 md5 签名后 AES-128-ECB
 */

import { aesCbcEncrypt, aesEcbDecrypt, aesEcbEncrypt } from "../crypto/aes";
import { bytesToUtf8 } from "../crypto/bytes";
import { gunzip } from "../crypto/gzip";
import { md5Hex } from "../crypto/md5";
import { rsaEncrypt } from "../crypto/rsa";
import { EAPI_KEY, IV, PRESET_KEY } from "./config";
import { randomBase62 } from "./session";
import { isRecord } from "./types";

/** weapi 的加密结果 */
export interface WeapiPayload {
  /** 两层 AES-CBC 后的密文 */
  params: string;
  /** 被公钥加密后的反向 secretKey */
  encSecKey: string;
}

/** eapi 的加密结果 */
export interface EapiPayload {
  /** AES-128-ECB 后的十六进制密文 */
  params: string;
}

/**
 * weapi 加密
 * @param object - 待加密的请求体
 * @param secretKey - 可选固定 secretKey，仅供跨语言向量验证
 * @returns params 与 encSecKey
 */
export const weapiWithSecret = async (
  object: Record<string, unknown>,
  secretKey: string,
): Promise<WeapiPayload> => {
  const text = JSON.stringify(object);
  const first = await aesCbcEncrypt(text, PRESET_KEY, IV);
  const params = await aesCbcEncrypt(first, secretKey, IV);
  const encSecKey = rsaEncrypt([...secretKey].reverse().join(""));
  return { params, encSecKey };
};

/**
 * 生成随机 secretKey 的 weapi 加密
 * @param object - 待加密的请求体
 * @returns params 与 encSecKey
 */
export const weapi = async (object: Record<string, unknown>): Promise<WeapiPayload> => {
  return weapiWithSecret(object, randomBase62(16));
};

/**
 * eapi 加密
 * @param uri - 接口路径，参与签名
 * @param object - 待加密的请求体
 * @returns 十六进制密文
 */
export const eapi = async (uri: string, object: Record<string, unknown>): Promise<EapiPayload> => {
  const text = JSON.stringify(object);
  const digest = md5Hex(`nobody${uri}use${text}md5forencrypt`);
  const data = `${uri}-36cd479b6b5-${text}-36cd479b6b5-${digest}`;
  const params = await aesEcbEncrypt(data, EAPI_KEY, "hex");
  return { params };
};

/**
 * 解密 eapi 响应
 * @param encryptedHex - 十六进制密文
 * @param aeapi - 明文是否为 gzip 压缩（响应头 x-aeapi-gzip 为真时）
 * @returns 解析后的响应体，失败返回 null
 */
export const eapiResDecrypt = async (
  encryptedHex: string,
  aeapi = false,
): Promise<Record<string, unknown> | null> => {
  try {
    const plain = await aesEcbDecrypt(encryptedHex, EAPI_KEY, "hex");
    const text = bytesToUtf8(aeapi ? await gunzip(plain) : plain);
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};
