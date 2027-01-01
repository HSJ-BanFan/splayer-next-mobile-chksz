/**
 * Android 渲染层的音源 API 实现
 *
 * 五个平台都走移植的官方接口；qqmusic / kugou 官方只支持匿名的搜索与取址，
 * 未实现的接口与失败的请求再交给音源插件兜底（见 online/plugin/provider.ts）
 */

import { httpPlugin, type NeteaseLoginResult } from "../plugins/http";
import type { ApiPlatform, ApisApi, ApiCallResponse } from "@shared/types/apis";
import { callNetease } from "./netease/api";
import {
  assertSessionOwner,
  switchNeteaseSession,
  writeSessionCookies,
  type NeteaseSessionOwner,
} from "./netease/session";
import { NeteaseRequestError } from "./netease/transport";
import { PlatformRequestError } from "./http";
import { callKuwo } from "./kuwo/api";
import { callMigu } from "./migu/api";
import { callQQMusic } from "./qqmusic/api";
import { callKugou } from "./kugou/api";
import { callPluginPlatform } from "./plugin/provider";
import { LOGIN_ERROR } from "./login-errors";

/** 校验登录态时直接请求的账号接口，只有真实登录态才会返回 account 与 profile */
const ACCOUNT_PROBE_URL = "https://music.163.com/api/w/nuser/account/get";

/** 各平台会话所在的 cookie 域，五个平台的登录态都落在插件共享的持久罐里 */
const SESSION_COOKIE_DOMAIN: Record<ApiPlatform, string> = {
  netease: "163.com",
  qqmusic: "qq.com",
  kugou: "kugou.com",
  kuwo: "kuwo.cn",
  migu: "migu.cn",
};

/** 登录态校验的重试次数与间隔，用于等服务器完成会话建立 */
const LOGIN_VERIFY_ATTEMPTS = 6;
const LOGIN_VERIFY_INTERVAL_MS = 700;

/** 登录接口的失败返回，detail 保留原生或网络侧的原始说明 */
export type LoginFailure = { ok: false; error: string; detail?: string };

/** 账号接口返回体里与登录态相关的字段，网易云会把它放在顶层或 data 里 */
type AccountPayload = {
  account?: { anonimous?: boolean } | null;
  profile?: { userId?: number } | null;
  data?: {
    account?: { anonimous?: boolean } | null;
    profile?: { userId?: number } | null;
  };
};

/**
 * 读取插件平台失败响应里的说明
 * @param body - 插件平台返回的响应体
 * @returns 失败说明
 */
const messageOf = (body: unknown): string => {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? message : "插件平台接口调用失败";
};

/**
 * 提取异常的说明文字
 * @param error - 捕获到的异常
 * @returns 说明文字
 */
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * 只取 cookie 的键名，避免把会话凭据写进日志
 * @param cookie - cookie 串
 * @returns 键名列表
 */
const cookieKeys = (cookie: string): string[] =>
  cookie.split(";").map((item) => item.split("=")[0]?.trim() ?? "");

/**
 * 判断账号接口的响应是否代表已登录
 * @param body - 账号接口响应体
 * @returns 是否存在非匿名账号与用户资料
 */
const isLoggedIn = (body: unknown): boolean => {
  const payload = (body ?? null) as AccountPayload | null;
  const account = payload?.data?.account ?? payload?.account ?? null;
  const profile = payload?.data?.profile ?? payload?.profile ?? null;
  return Boolean(account && !account.anonimous && profile?.userId);
};

/**
 * 只经 cookie 罐请求账号接口
 *
 * 手动拼的 Cookie 头会被 OkHttp 用罐内 cookie 覆盖，因此这里不带任何 Cookie 头，
 * 验证的就是后续真实请求走的同一条链路
 * @param owner - 本次登录归属
 * @returns 已登录为 true，明确未登录为 false；请求异常时抛出
 */
const probeAccountByJar = async (owner: NeteaseSessionOwner): Promise<boolean> => {
  const response = await httpPlugin.request({
    url: ACCOUNT_PROBE_URL,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "",
    neteaseGeneration: owner.generation,
  });
  if (response.status !== 200) throw new Error(`账号接口返回 ${response.status}`);
  return isLoggedIn(JSON.parse(response.body || "{}"));
};

/**
 * 经应用自身的 weapi 通道查询登录态
 * @param _owner - 本次登录归属，由外层校验
 * @returns 已登录为 true，明确未登录为 false；请求异常时抛出
 */
const probeLoginState = async (_owner: NeteaseSessionOwner): Promise<boolean> => {
  const result = await callNetease("login_status", { timestamp: Date.now() });
  return isLoggedIn(result.body);
};

/** 登录态校验结论 */
type LoginVerifyResult =
  { status: "logged-in" } | { status: "anonymous" } | { status: "unknown"; detail: string };

/**
 * 校验网页登录写入的 cookie 是否已经建立登录态
 *
 * 两条链路都只依赖 cookie 罐：一条直连账号接口，一条走 weapi 加密通道。
 * 只有探针明确答出未登录才算失败；探针全部报错时视为无法判断，交给账号状态接口裁决
 * @param owner - 本次登录归属
 * @returns 校验结论
 */
const verifyLogin = async (owner: NeteaseSessionOwner): Promise<LoginVerifyResult> => {
  let answered = false;
  let detail = "";
  for (let attempt = 0; attempt < LOGIN_VERIFY_ATTEMPTS; attempt += 1) {
    for (const probe of [probeAccountByJar, probeLoginState]) {
      assertSessionOwner(owner);
      try {
        const loggedIn = await probe(owner);
        assertSessionOwner(owner);
        if (loggedIn) return { status: "logged-in" };
        answered = true;
      } catch (error) {
        detail = errorMessage(error);
        console.warn("[netease] 登录态探测失败", detail);
      }
    }
    if (attempt < LOGIN_VERIFY_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, LOGIN_VERIFY_INTERVAL_MS));
    }
  }
  return answered ? { status: "anonymous" } : { status: "unknown", detail };
};

/**
 * 创建 Android 版音源 API
 * @returns 渲染层使用的 ApisApi 实例
 */
export const createOnlineApisApi = (): ApisApi => {
  /**
   * 调用网易云接口并包装成统一响应
   * @param platform - 音源平台
   * @param name - 接口名
   * @param params - 接口参数
   * @returns 与主进程一致的响应包装
   */
  const call = async (
    platform: ApiPlatform,
    name: string,
    params: Record<string, unknown> = {},
  ): Promise<ApiCallResponse> => {
    if (platform === "qqmusic" || platform === "kugou") {
      const api = platform === "qqmusic" ? callQQMusic : callKugou;
      try {
        const result = await api(name, params);
        const code = Number(result.body.code);
        // 官方实现把业务失败放在 body.code 里，200 与缺省都算成功
        if (result.status < 400 && (Number.isNaN(code) || code === 200)) {
          return { ok: true, status: result.status, body: result.body, data: result.body };
        }
        throw new PlatformRequestError(
          messageOf(result.body) || `Android ${platform} 返回错误码 ${code}`,
          result.status,
          result.body,
        );
      } catch (error) {
        // 未实现的接口与会员曲目都只能靠插件补齐，两边的失败说明都要留给用户
        const officialMessage = errorMessage(error);
        const fallback = await callPluginPlatform(platform, name, params);
        if (fallback.status < 400) {
          return { ok: true, status: fallback.status, body: fallback.body, data: fallback.body };
        }
        return {
          ok: false,
          error: `${officialMessage}；插件：${messageOf(fallback.body)}`,
          status: fallback.status,
          body: fallback.body,
        };
      }
    }
    if (platform === "kuwo" || platform === "migu") {
      const api = platform === "kuwo" ? callKuwo : callMigu;
      try {
        const result = await api(name, params);
        // 渲染层 kuwo / migu 的封装取 data，body 保留原始响应
        return { ok: true, status: result.status, body: result.body, data: result.body };
      } catch (error) {
        if (error instanceof PlatformRequestError) {
          return { ok: false, error: error.message, status: error.status, body: error.body };
        }
        return { ok: false, error: errorMessage(error) };
      }
    }
    if (platform !== "netease") {
      return { ok: false, error: `Android 暂不支持 ${platform}` };
    }
    try {
      const result = await callNetease(name, params);
      return { ok: true, status: result.status, body: result.body };
    } catch (error) {
      if (error instanceof NeteaseRequestError) {
        return { ok: false, error: error.message, status: error.status, body: error.body };
      }
      return { ok: false, error: errorMessage(error) };
    }
  };

  /**
   * 清空指定平台的登录态
   *
   * 五个平台的会话都存在插件共享的 OkHttp 持久罐里（插件请求同样 useCookies），
   * 原生 jar 支持按域清理，因此按平台清，退出一个平台不会把其他平台也一起登出。
   * 渲染层的 cookie 镜像只有网易云维护，其余平台没有镜像可清
   * @param platform - 音源平台
   */
  const clearSession = async (platform: ApiPlatform): Promise<void> => {
    if (platform === "netease") {
      await switchNeteaseSession(true);
    } else {
      await httpPlugin.clearCookies({ domain: SESSION_COOKIE_DOMAIN[platform] });
    }
  };

  /**
   * 打开始终干净的网易云登录页
   *
   * 登录页的原生实现会先清空系统 WebView 的 cookie，这里再清掉持久罐里的网易云域，
   * 保证用户按「登录」后输入的一定是新账号，不会沿用任何残留的旧凭据
   * @returns 原生登录页的回传结果
   */
  const openLoginPage = async (): Promise<{
    result: NeteaseLoginResult;
    owner: NeteaseSessionOwner;
  }> => {
    const owner = await switchNeteaseSession(false);
    const result = await httpPlugin.openNeteaseLogin({ neteaseGeneration: owner.generation });
    assertSessionOwner(owner);
    return { result, owner };
  };

  /**
   * 打开网易云网页登录
   *
   * 原生打开官方登录页，登录成功后 cookie 直接落到持久罐里，这里同步渲染层的镜像并校验登录态。
   * 校验只在服务端明确答复未登录时判失败，探针本身不可用时交给账号状态接口裁决
   * @param platform - 音源平台
   * @returns 登录是否完成，用户返回时 error 为 canceled
   */
  const openLoginWeb = async (platform: ApiPlatform): Promise<{ ok: true } | LoginFailure> => {
    if (platform !== "netease") {
      return {
        ok: false,
        error: LOGIN_ERROR.unsupported,
        detail: `${platform} 在 Android 上由音源插件提供，不支持账号登录`,
      };
    }
    try {
      const { result, owner } = await openLoginPage();
      if (result?.canceled) return { ok: false, error: LOGIN_ERROR.canceled };
      const cookie = String(result?.cookie ?? "").trim();
      if (!cookie) return { ok: false, error: LOGIN_ERROR.noCredential };
      if (!cookie.includes("MUSIC_U=")) {
        console.warn("[netease] 登录页回传的 cookie 缺少 MUSIC_U", cookieKeys(cookie));
        return { ok: false, error: LOGIN_ERROR.noCredential, detail: "cookie 缺少 MUSIC_U" };
      }
      /** 网页登录拿到的 cookie 可能只覆盖登录页域名，回写一次保证 weapi 域也命中 */
      try {
        await writeSessionCookies(cookie, owner);
      } catch (error) {
        return { ok: false, error: LOGIN_ERROR.storage, detail: errorMessage(error) };
      }
      const verified = await verifyLogin(owner);
      assertSessionOwner(owner);
      if (verified.status === "anonymous") {
        console.warn("[netease] 登录状态校验未通过", cookieKeys(cookie));
        return { ok: false, error: LOGIN_ERROR.verifyFailed };
      }
      if (verified.status === "unknown") {
        console.warn("[netease] 登录态探测不可用，交给账号状态接口裁决", verified.detail);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: LOGIN_ERROR.network, detail: errorMessage(error) };
    }
  };

  /**
   * 手动写入 cookie
   * @param platform - 音源平台
   * @param raw - 用户粘贴的 cookie 串
   * @returns 写入结果
   */
  const setCookie = async (
    platform: ApiPlatform,
    raw: string,
  ): Promise<{ ok: true } | LoginFailure> => {
    if (platform !== "netease") {
      return {
        ok: false,
        error: LOGIN_ERROR.unsupported,
        detail: `${platform} 在 Android 上由音源插件提供，不接受 cookie`,
      };
    }
    const cookie = raw.trim();
    if (!cookie.includes("MUSIC_U=")) {
      return { ok: false, error: LOGIN_ERROR.noCredential, detail: "cookie 缺少 MUSIC_U" };
    }
    try {
      const owner = await switchNeteaseSession(false);
      await writeSessionCookies(cookie, owner);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: LOGIN_ERROR.storage, detail: errorMessage(error) };
    }
  };

  return { call, clearSession, openLoginWeb, setCookie };
};
