/**
 * 登录与会话相关接口
 *
 * 与 electron/main/apis/netease/modules 下的同名模块一一对应；Android 上没有网页登录窗口，
 * 手机号密码登录是唯一入口，二维码接口保留给渲染层轮询使用
 */

import { md5Hex } from "../../crypto/md5";
import type { NeteaseModule, NeteaseResponse } from "../types";
import { numberParam, stringParam } from "../types";
import { registerAnonymous } from "../guest";

/**
 * 登录成功后把 avatarImgId_str 改名为 avatarImgIdStr，并把 set-cookie 回填给渲染层
 *
 * 渲染层用 cookie 串判断 MUSIC_U 是否到位，真正的登录态由原生 jar 保存
 * @param body - 接口响应体
 * @param setCookie - 本次响应的 set-cookie 行
 * @returns 规整后的响应体
 */
const attachSessionCookie = (
  body: Record<string, unknown>,
  setCookie: string[],
): Record<string, unknown> => {
  const normalized: Record<string, unknown> = { ...body };
  if ("avatarImgId_str" in normalized) {
    normalized.avatarImgIdStr = normalized.avatarImgId_str;
    delete normalized.avatarImgId_str;
  }
  normalized.cookie = setCookie.join(";");
  return normalized;
};

/**
 * 手机号密码登录
 * @param query - phone / password 或 md5_password / countrycode / captcha
 * @param request - 请求函数
 * @returns 登录结果，code 200 时附带 cookie 串
 */
const loginCellphone: NeteaseModule = async (query, request) => {
  const captcha = stringParam(query.captcha);
  const data: Record<string, unknown> = {
    type: "1",
    https: "true",
    phone: stringParam(query.phone),
    countrycode: stringParam(query.countrycode, "86"),
    remember: "true",
  };
  if (captcha) {
    data.captcha = captcha;
  } else {
    data.password = stringParam(query.md5_password) || md5Hex(stringParam(query.password));
  }

  const result = await request("/api/w/login/cellphone", data, { crypto: "weapi" });
  if (numberParam(result.body.code, 0) === 200) {
    return {
      status: 200,
      body: attachSessionCookie(result.body, result.setCookie),
      setCookie: result.setCookie,
    };
  }
  return result;
};

/**
 * 邮箱密码登录
 * @param query - email / password 或 md5_password
 * @param request - 请求函数
 * @returns 登录结果，账号或密码错误时 code 502
 */
const login: NeteaseModule = async (query, request) => {
  const data: Record<string, unknown> = {
    type: "0",
    https: "true",
    username: stringParam(query.email),
    password: stringParam(query.md5_password) || md5Hex(stringParam(query.password)),
    rememberLogin: "true",
  };
  const result = await request("/api/w/login", data, { crypto: "weapi" });
  if (numberParam(result.body.code, 0) === 502) {
    return {
      status: 200,
      body: { code: 502, msg: "账号或密码错误", message: "账号或密码错误" },
      setCookie: result.setCookie,
    };
  }
  if (numberParam(result.body.code, 0) === 200) {
    return {
      status: 200,
      body: attachSessionCookie(result.body, result.setCookie),
      setCookie: result.setCookie,
    };
  }
  return result;
};

/**
 * 登录状态（当前账号信息），渲染层据此判断是否已登录
 * @param _query - 无额外参数
 * @param request - 请求函数
 * @returns code 200 时包一层 data，未登录时服务端返回 301 或 data.account 为空
 */
const loginStatus: NeteaseModule = async (_query, request) => {
  const result = await request("/api/w/nuser/account/get", {}, { crypto: "weapi" });
  if (numberParam(result.body.code, 0) === 200) {
    return { status: 200, body: { data: { ...result.body } }, setCookie: result.setCookie };
  }
  return result;
};

/**
 * 当前登录账号信息（与 login_status 走不同路径）
 * @param _query - 无额外参数
 * @param request - 请求函数
 * @returns 账号信息
 */
const userAccount: NeteaseModule = (_query, request) =>
  request("/api/nuser/account/get", {}, { crypto: "weapi" });

/**
 * 退出登录
 * @param _query - 无额外参数
 * @param request - 请求函数
 * @returns 退出结果
 */
const logout: NeteaseModule = (_query, request) => request("/api/logout", {});

/**
 * 刷新 MUSIC_U 有效期
 * @param _query - 无额外参数
 * @param request - 请求函数
 * @returns code 200 时回填新的 cookie 串
 */
const loginRefresh: NeteaseModule = async (_query, request) => {
  const result = await request("/api/login/token/refresh", {});
  if (numberParam(result.body.code, 0) === 200) {
    return {
      status: 200,
      body: { ...result.body, cookie: result.setCookie.join(";") },
      setCookie: result.setCookie,
    };
  }
  return result;
};

/**
 * 发送短信验证码
 * @param query - phone / ctcode
 * @param request - 请求函数
 * @returns 发送结果
 */
const captchaSent: NeteaseModule = (query, request) =>
  request(
    "/api/sms/captcha/sent",
    {
      ctcode: stringParam(query.ctcode, "86"),
      secrete: "music_middleuser_pclogin",
      cellphone: stringParam(query.phone),
    },
    { crypto: "weapi" },
  );

/**
 * 校验短信验证码
 * @param query - phone / captcha / ctcode
 * @param request - 请求函数
 * @returns 校验结果
 */
const captchaVerify: NeteaseModule = (query, request) =>
  request(
    "/api/sms/captcha/verify",
    {
      ctcode: stringParam(query.ctcode, "86"),
      cellphone: stringParam(query.phone),
      captcha: stringParam(query.captcha),
    },
    { crypto: "weapi" },
  );

/**
 * 获取二维码登录 unikey
 * @param _query - 无额外参数
 * @param request - 请求函数
 * @returns 统一包成 code 200 的结构
 */
const loginQrKey: NeteaseModule = async (_query, request) => {
  const result = await request("/api/login/qrcode/unikey", { type: 3 });
  return { status: 200, body: { data: result.body, code: 200 }, setCookie: result.setCookie };
};

/**
 * 轮询二维码扫码状态
 *
 * 801 待扫码、802 待确认、800 已过期、803 已确认；请求本身失败时也返回 200 的空体，
 * 交给渲染层按缺省值继续轮询
 * @param query - key
 * @param request - 请求函数
 * @returns 扫码状态
 */
const loginQrCheck: NeteaseModule = async (query, request) => {
  const result: NeteaseResponse | null = await request("/api/login/qrcode/client/login", {
    key: query.key,
    type: 3,
  }).catch(() => null);
  if (!result) {
    return { status: 200, body: {}, setCookie: [] };
  }
  return {
    status: 200,
    body: { ...result.body, cookie: result.setCookie.join(";") },
    setCookie: result.setCookie,
  };
};

/**
 * 上报登录设备名称
 * @param query - deviceName，缺省用 Android 客户端标识
 * @param request - 请求函数
 * @returns 上报结果
 */
const deviceinfoCenterUpload: NeteaseModule = (query, request) =>
  request(
    "/api/deviceinfo/center/upload",
    { deviceName: stringParam(query.deviceName).trim() || "SPlayer Android" },
    { crypto: "eapi" },
  );

/** 登录与会话接口表 */
export const loginModules: Record<string, NeteaseModule> = {
  register_anonimous: registerAnonymous,
  login,
  login_cellphone: loginCellphone,
  login_status: loginStatus,
  login_refresh: loginRefresh,
  login_qr_key: loginQrKey,
  login_qr_check: loginQrCheck,
  logout,
  user_account: userAccount,
  captcha_sent: captchaSent,
  captcha_verify: captchaVerify,
  deviceinfo_center_upload: deviceinfoCenterUpload,
};
