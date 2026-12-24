/**
 * 酷狗签名工具
 *
 * 与 electron/main/apis/kugou/core/crypto.ts 的标准版算法逐字对齐，
 * 差别只在设备 MID 固定、概念版盐值不使用
 */

import { md5Hex } from "../crypto/md5";
import { KG_APPID, KG_CLIENTVER, KG_DEVICE_GUID } from "./config";

/** 标准版 Android 接口签名盐值 */
const ANDROID_SIGN_SALT = "OIlwieks28dk2k092lksi2UIkp";

/** 标准版 key 签名盐值 */
const SIGN_KEY_SALT = "57ae12eb6890223e355ccfcb74edf70d";

/**
 * 计算设备 MID：把 GUID 的 MD5 当作 128 位大整数转成十进制
 * @param guid - 设备 GUID
 * @returns 十进制 MID 字符串
 */
const calculateMid = (guid: string): string => BigInt(`0x${md5Hex(guid)}`).toString(10);

/** 设备 MID 只取决于固定 GUID，进程内算一次即可 */
let cachedMid: string | null = null;

/**
 * 取设备 MID
 * @returns 十进制 MID 字符串
 */
export const getDeviceMid = (): string => {
  cachedMid ??= calculateMid(KG_DEVICE_GUID);
  return cachedMid;
};

/**
 * 计算 Android 接口签名
 *
 * 算法为 `md5(salt + 按键名排序的 key=value 拼接 + data + salt)`
 * @param params - 查询参数
 * @param data - 请求体序列化后的文本，GET 请求传空串
 * @returns 32 位小写十六进制签名
 */
export const signatureAndroidParams = (params: Record<string, unknown>, data = ""): string => {
  const serialized = Object.keys(params)
    .sort()
    .map((key) => {
      const value = params[key];
      const text = typeof value === "object" ? JSON.stringify(value) : value;
      return `${key}=${text ?? ""}`;
    })
    .join("");
  return md5Hex(`${ANDROID_SIGN_SALT}${serialized}${data}${ANDROID_SIGN_SALT}`);
};

/**
 * 计算取址接口的 key 参数
 * @param hash - 音频 hash
 * @param userid - 用户 ID，匿名会话为 0
 * @param mid - 设备 MID
 * @param appid - 客户端标识
 * @returns 32 位小写十六进制签名
 */
export const signKey = (
  hash: string,
  userid: number | string = 0,
  mid = getDeviceMid(),
  appid = KG_APPID,
): string => md5Hex(`${hash}${SIGN_KEY_SALT}${appid}${mid}${userid}`);

/**
 * 计算个性化接口请求体里的 key 参数
 * @param data - 参与签名的数据，个性化接口传毫秒时间戳
 * @param appid - 客户端标识
 * @param clientver - 客户端版本
 * @returns 32 位小写十六进制签名
 */
export const signParamsKey = (
  data: string | number,
  appid: number | string = KG_APPID,
  clientver: number | string = KG_CLIENTVER,
): string => md5Hex(`${appid}${ANDROID_SIGN_SALT}${clientver}${data}`);

/**
 * 去掉响应体首尾的酷狗标记注释
 * @param text - 原始响应文本
 * @returns 可解析的 JSON 文本
 */
export const cleanKgResponse = (text: string): string =>
  text
    .trim()
    .replace(/^<!--KG_TAG_RES_START-->/, "")
    .replace(/<!--KG_TAG_RES_END-->$/, "");
