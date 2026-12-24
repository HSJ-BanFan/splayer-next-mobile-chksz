/**
 * 酷狗当前登录用户资料
 *
 * 复用原生持久 cookie 罐里的 token 与 userid，凭据只参与本地 RSA 加密与接口参数
 */

import type { PlatformModule } from "../../http";
import { encryptKugouPayload } from "../../kugouRsa";
import { readKugouPersonalSession } from "../recommend/session";
import { kgGatewayRequest } from "../request";

/** 用户资料接口字段 */
interface UserDetailData {
  userid?: number | string;
  nickname?: string;
  username?: string;
  user_name?: string;
  pic?: string;
  userpic?: string;
  user_pic?: string;
  avatar?: string;
  vip_type?: number;
}

/**
 * 获取当前登录用户资料
 * @returns 未登录时为 `{ code: 200, loggedIn: false }`，否则带统一 profile
 */
export const kgUser: PlatformModule = async () => {
  const session = await readKugouPersonalSession();
  if (!session) return { status: 200, body: { code: 200, loggedIn: false } };

  const clienttime = Math.floor(Date.now() / 1000);
  const response = await kgGatewayRequest<{ data?: UserDetailData }>("/v3/get_my_info", {
    method: "POST",
    data: {
      visit_time: clienttime,
      usertype: 1,
      p: encryptKugouPayload({ token: session.token, clienttime }).toUpperCase(),
      userid: Number(session.userId),
    },
    params: { plat: 1 },
    headers: { "x-router": "usercenter.kugou.com" },
  });
  const data = response.data ?? {};
  const nickname =
    data.nickname ?? data.username ?? data.user_name ?? session.nickname ?? `KG ${session.userId}`;
  const avatar = data.pic ?? data.userpic ?? data.user_pic ?? data.avatar ?? session.avatar ?? "";
  let isVip = Number(data.vip_type ?? session.vipType ?? 0) > 0;
  if (!isVip) {
    const unionResp = await kgGatewayRequest<{
      data?: { busi_vip?: Array<{ is_vip?: number }> };
    }>("/v1/get_union_vip", {
      baseURL: "https://kugouvip.kugou.com",
      params: { busi_type: "concept" },
    }).catch(() => null);
    isVip = unionResp?.data?.busi_vip?.[0]?.is_vip === 1;
  }

  return {
    status: 200,
    body: {
      code: 200,
      loggedIn: true,
      profile: {
        userId: session.userId,
        nickname: String(nickname),
        avatarUrl: String(avatar).replace(/^http:\/\//, "https://"),
        isVip,
        vipLevel: Number(data.vip_type ?? session.vipType ?? 0),
      },
    },
  };
};
