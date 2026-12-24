/**
 * 酷狗每日推荐与私人 FM 的请求构造
 *
 * 字段与签名方式对齐第三方参考 MakcRe/KuGouMusicApi 的 Android 适配，
 * 只构造请求，不发起网络请求；未验证的可选字段一律由调用方显式传入
 */

import { aesCbcEncrypt } from "../../crypto/aes";
import { KG_APPID, KG_CLIENTVER } from "../config";
import { getDeviceMid, signParamsKey } from "../crypto";
import { KugouRecommendationError } from "./errors";
import type { KugouPersonalSession } from "./session";

/** 参考实现里 u_info 的 AES 密钥，按 UTF-8 文本使用 */
const U_INFO_KEY = "269b560a2955ee7c8aeeeefaafe136da";

/** 参考实现里 u_info 的 AES 初始向量 */
const U_INFO_IV = "6a74a4b145d6a017";

/** 私人 FM 请求体固定附带的 fakem 值 */
const FM_FAKE_M = "ca981cfc583a4c37f28d2d49000013c16a0a";

/** 私人 FM 允许的两个动作 */
const FM_ACTIONS = new Set(["login", "play"]);

/** 私人 FM 可选字段，名称沿用参考接口的 snake_case */
export interface KugouPersonalFmParams {
  /** login 进入私人 FM 会话，play 上报播放并取下一批，缺省 play */
  action?: string;
  /** 平台标识，缺省 android；android 会自动生成 u_info */
  platform?: string;
  /** 参与 key 签名与 clienttime 的毫秒时间戳，缺省 Date.now() */
  now?: number;
  /** 覆盖设备 MID，缺省使用本机固定 MID */
  mid?: string;
  recommend_source_locked?: number | string;
  song_pool_id?: number | string;
  callerid?: number | string;
  m_type?: number | string;
  area_code?: number | string;
  remain_songcnt?: number | string;
  is_overplay?: boolean | number | string;
  mode?: string;
  hash?: string;
  songid?: number | string;
  playtime?: number | string;
  cur_mark?: string;
  uuid?: string;
  u_info?: string;
  vip_type?: number | string;
  vip_flags?: number | string;
  playlist_ver?: number | string;
  mark_list?: unknown;
  hash_like_list?: string[] | string;
  active_swtich?: number | string;
  active_switch?: number | string;
  new_sync_point?: number | string;
  is_channel?: number | string;
  client_playlist?: unknown[];
  fix_playlist?: unknown[];
  recommend_source?: unknown[];
  black_singerid?: unknown[];
}

/**
 * 把字符串转成非空文本
 * @param value - 原始值
 * @returns 非空字符串，否则为 undefined
 */
const toText = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/**
 * 保留可参与 JSON 序列化的字符串或有限数字
 * @param value - 原始值
 * @returns 非空字符串或有限数字，否则为 undefined
 */
const toScalar = (value: unknown): string | number | undefined => {
  if (typeof value === "string") return value === "" ? undefined : value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
};

/**
 * 把数字或数字文本转成有限数字
 * @param value - 原始值
 * @returns 有限数字，无法转换时为 undefined
 */
const toFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

/**
 * 生成私人 FM 的 u_info 参数
 * @param token - 酷狗登录 token，为空时返回空串
 * @returns AES-256-CBC/PKCS7 加密后的小写十六进制密文
 */
export const encryptKugouUInfo = async (token: string): Promise<string> => {
  if (!token) return "";
  const cipher = await aesCbcEncrypt(JSON.stringify({ token }), U_INFO_KEY, U_INFO_IV, "hex");
  return cipher.toLowerCase();
};

/**
 * 构造每日推荐的查询参数
 * @returns 每日推荐接口的查询参数，凭据由持久 Cookie 罐随请求头发送
 */
export const buildKugouEverydayQuery = (): Record<string, string> => ({
  platform: "android",
});

/**
 * 构造私人 FM 的查询参数
 * @returns 私人 FM 接口的查询参数，凭据只放在请求体与 Cookie 中
 */
export const buildKugouPersonalFmQuery = (): Record<string, string> => ({});

/**
 * 构造私人 FM 的请求体
 * @param session - 酷狗登录会话
 * @param input - 参考接口的可选字段，未传时只发送基础字段
 * @returns 已计算 key 与 u_info 的请求体
 */
export const buildKugouPersonalFmBody = async (
  session: KugouPersonalSession,
  input: KugouPersonalFmParams = {},
): Promise<Record<string, unknown>> => {
  const action = input.action ?? "play";
  if (!FM_ACTIONS.has(action)) {
    throw new KugouRecommendationError("unsupported", `不支持的私人 FM action：${String(action)}`);
  }
  const clienttime = toFiniteNumber(input.now) ?? Date.now();
  const platform = toText(input.platform) ?? "android";
  const body: Record<string, unknown> = {
    appid: KG_APPID,
    clienttime,
    mid: toText(input.mid) ?? getDeviceMid(),
    action,
    recommend_source_locked: toScalar(input.recommend_source_locked) ?? 0,
    song_pool_id: toFiniteNumber(input.song_pool_id) ?? 0,
    callerid: toScalar(input.callerid) ?? 0,
    m_type: toFiniteNumber(input.m_type) ?? 1,
    platform,
    area_code: toScalar(input.area_code) ?? 1,
    remain_songcnt: toFiniteNumber(input.remain_songcnt) ?? 0,
    clientver: KG_CLIENTVER,
    is_overplay: input.is_overplay ? 1 : 0,
    mode: toText(input.mode) ?? "normal",
    fakem: FM_FAKE_M,
    key: signParamsKey(clienttime),
    userid: session.userId,
    kguid: session.userId,
    token: session.token,
  };

  const vipType = toScalar(input.vip_type) ?? toScalar(session.vipType);
  if (vipType !== undefined) body.vip_type = vipType;

  const hash = toText(input.hash);
  if (hash) body.hash = hash;
  const songId = toScalar(input.songid);
  if (songId) body.songid = songId;
  const playtime = toScalar(input.playtime);
  if (playtime) body.playtime = playtime;
  const curMark = toText(input.cur_mark);
  if (curMark) body.cur_mark = curMark;
  const uuid = toText(input.uuid);
  if (uuid) body.uuid = uuid;

  const uInfo =
    toText(input.u_info) ?? (platform === "android" ? await encryptKugouUInfo(session.token) : "");
  if (uInfo) body.u_info = uInfo;

  const vipFlags = toFiniteNumber(input.vip_flags);
  if (vipFlags !== undefined) body.vip_flags = vipFlags;
  const playlistVer = toFiniteNumber(input.playlist_ver);
  if (playlistVer !== undefined) body.playlist_ver = playlistVer;
  if (input.mark_list !== undefined) body.mark_list = input.mark_list;

  if (Array.isArray(input.hash_like_list)) {
    body.hash_like_list = input.hash_like_list.join("-");
  } else if (typeof input.hash_like_list === "string") {
    body.hash_like_list = input.hash_like_list;
  }

  const activeSwitch = toScalar(input.active_swtich) || toScalar(input.active_switch);
  if (activeSwitch) body.active_swtich = activeSwitch;

  const newSyncPoint = toFiniteNumber(input.new_sync_point);
  if (action === "login" && newSyncPoint !== undefined && newSyncPoint > 0) {
    body.new_sync_point = newSyncPoint;
  }
  if (toFiniteNumber(input.is_channel) === 1) body.is_channel = 1;

  if (Array.isArray(input.client_playlist) && input.client_playlist.length > 0) {
    body.client_playlist = input.client_playlist;
  }
  if (Array.isArray(input.fix_playlist)) body.fix_playlist = input.fix_playlist;
  if (Array.isArray(input.recommend_source)) body.recommend_source = input.recommend_source;
  if (Array.isArray(input.black_singerid)) body.black_singerid = input.black_singerid;

  return body;
};
