/**
 * QQ 音乐当前登录账号资料
 */

import { httpPlugin } from "../../../plugins/http";
import { PlatformRequestError, type PlatformModule } from "../../http";
import { secureUrl } from "../config";
import { qmRequest } from "../request";
import { asNumber, asRecord, asText, qmFail, qmOk } from "../response";

/**
 * 从原生 cookie 罐读取并检查 QQ 音乐登录态
 * @returns 数字账号与可用密钥，未登录返回 undefined
 */
const readCredentials = async (): Promise<{ uin: string } | undefined> => {
  if (!httpPlugin.getPlatformCookies) {
    throw new PlatformRequestError("当前客户端不支持读取 QQ 音乐原生 cookie 罐", 501);
  }
  const result = await httpPlugin.getPlatformCookies({ platform: "qqmusic" });
  const cookies: Record<string, string> = {};
  for (const item of String(result.cookie ?? "").split(";")) {
    const separator = item.indexOf("=");
    if (separator <= 0) continue;
    const name = item.slice(0, separator).trim();
    const value = item.slice(separator + 1).trim();
    if (name && value) cookies[name] = value;
  }
  const uin = String(cookies.qm_str_musicid || cookies.uin || cookies.wxuin || cookies.p_uin || "")
    .replace(/^o/, "")
    .replace(/\D/g, "");
  const hasKey = Boolean(
    cookies.qm_keyst ||
    cookies.qqmusic_key ||
    cookies.qqmusic_key_hq ||
    cookies.pskey ||
    cookies.skey,
  );
  if (!uin || uin === "0" || !hasKey) return undefined;
  return { uin };
};

/**
 * 查询当前登录用户与会员状态
 * @returns 未登录为 code=301；已登录返回官方昵称、头像与会员标识
 */
export const qqUserDetail: PlatformModule = async (_params) => {
  const credentials = await readCredentials();
  if (!credentials) return qmFail(301, "未登录 QQ 音乐账号", { loggedIn: false });
  const [rawProfile, rawVip] = await Promise.all([
    qmRequest<unknown>("music.UserInfo.userInfoServer", "GetLoginUserInfo", {}, { auth: true }),
    qmRequest<unknown>("VipLogin.VipLoginInter", "vip_login_base", {}, { auth: true }),
  ]);
  const info = asRecord(asRecord(rawProfile).info);
  const nickname = asText(info.nick ?? info.nickname ?? info.name);
  if (!nickname) {
    return qmFail(301, "QQ 音乐登录态未被服务端认可", { loggedIn: false });
  }
  const vip = asRecord(rawVip);
  const identity = asRecord(vip.identity);
  const flags = [
    vip.svip,
    identity.vip,
    identity.HugeVip,
    identity.huge_vip,
    identity.ExpVip,
    identity.exp_vip,
    identity.GroupVipFlag,
    identity.group_vip_flag,
    identity.CPLoverFlag,
    identity.cp_lover_flag,
  ];
  return qmOk({
    loggedIn: true,
    profile: {
      userId: credentials.uin,
      nickname,
      avatarUrl: secureUrl(asText(info.logo ?? info.headpic ?? info.avatar)),
      isVip: flags.some((value) => asNumber(value) > 0),
      vipLevel: asNumber(identity.level ?? asRecord(vip.userinfo).music_level),
    },
  });
};
