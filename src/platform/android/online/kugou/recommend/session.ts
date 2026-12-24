/**
 * 酷狗个性化推荐的登录会话
 *
 * 会话只从应用自己的持久 cookie 罐读取，token 与 userid 仅用于接口参数与签名，
 * 不写入日志，也不回传给渲染层
 */

import { httpPlugin } from "../../../plugins/http";
import { KugouRecommendationError } from "./errors";

/** 酷狗个性化接口需要的最小登录会话 */
export interface KugouPersonalSession {
  userId: string;
  token: string;
  /** 原始 vip_type 文本，存在时透传给接口，不在本地推断会员状态 */
  vipType?: string;
  /** 登录时缓存的昵称，仅用于资料接口缺少字段时展示 */
  nickname?: string;
  /** 登录时缓存的头像，仅用于资料接口缺少字段时展示 */
  avatar?: string;
}

/** 酷狗网页与 App 登录态里出现过的 token 字段名 */
const TOKEN_COOKIE_NAMES = ["token", "t", "KuGouToken", "kugou_token"] as const;

/** 酷狗网页与 App 登录态里出现过的用户 ID 字段名 */
const USER_ID_COOKIE_NAMES = ["userid", "userId", "uid"] as const;

/** 酷狗登录态里出现过的会员字段名 */
const VIP_TYPE_COOKIE_NAMES = ["vip_type", "vipType"] as const;

/** 酷狗登录态里可能缓存的昵称字段名 */
const NICKNAME_COOKIE_NAMES = ["nickname", "nick_name"] as const;

/** 酷狗登录态里可能缓存的头像字段名 */
const AVATAR_COOKIE_NAMES = ["avatar", "user_avatar"] as const;

/**
 * 把 cookie 串拆成键值表
 * @param cookieText - 原始 cookie 文本，可带 Cookie 前缀
 * @returns 去掉空白与空值后的 cookie 键值
 */
const parseCookiePairs = (cookieText: string): Record<string, string> => {
  const cookies: Record<string, string> = {};
  for (const part of cookieText
    .trim()
    .replace(/^cookie\s*:\s*/i, "")
    .split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!key || !value) continue;
    cookies[key] = value;
  }
  return cookies;
};

/**
 * 按候选字段名取第一个非空 cookie
 * @param cookies - cookie 键值表
 * @param names - 候选字段名
 * @returns 命中的值，未命中时为 undefined
 */
const pickCookie = (
  cookies: Record<string, string>,
  names: readonly string[],
): string | undefined => {
  for (const name of names) {
    const value = cookies[name];
    if (value) return value;
  }
  return undefined;
};

/**
 * 从 cookie 文本解析酷狗个性化会话
 * @param cookieText - 持久 cookie 罐返回的 cookie 串
 * @returns 同时具备 token 与正整数 userid 时返回会话，否则返回 null
 */
export const parseKugouPersonalSession = (cookieText: string): KugouPersonalSession | null => {
  if (!cookieText?.trim()) return null;
  const cookies = parseCookiePairs(cookieText);
  const token = pickCookie(cookies, TOKEN_COOKIE_NAMES);
  const userId = pickCookie(cookies, USER_ID_COOKIE_NAMES);
  if (!token || !userId || !/^\d+$/.test(userId) || /^0+$/.test(userId)) return null;
  const vipType = pickCookie(cookies, VIP_TYPE_COOKIE_NAMES);
  const nickname = pickCookie(cookies, NICKNAME_COOKIE_NAMES);
  const avatar = pickCookie(cookies, AVATAR_COOKIE_NAMES);
  return {
    userId,
    token,
    ...(vipType ? { vipType } : {}),
    ...(nickname ? { nickname } : {}),
    ...(avatar ? { avatar } : {}),
  };
};

/**
 * 读取当前持久 cookie 罐里的酷狗会话
 * @returns 登录态完整时返回会话，未登录或用户取消时返回 null
 */
export const readKugouPersonalSession = async (): Promise<KugouPersonalSession | null> => {
  if (typeof httpPlugin.getPlatformCookies !== "function") {
    throw new KugouRecommendationError("unsupported", "当前客户端不支持读取酷狗登录态");
  }
  const result = await httpPlugin.getPlatformCookies({ platform: "kugou" });
  if (result.canceled) return null;
  return parseKugouPersonalSession(result.cookie ?? "");
};
