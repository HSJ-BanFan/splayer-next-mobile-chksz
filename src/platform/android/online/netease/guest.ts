import { encodeAnonymousId } from "./anonymousId";
import {
  assertSessionOwner,
  getCookie,
  getDeviceId,
  getRequestSession,
  writeSessionCookies,
} from "./session";
import { request } from "./transport";
import type { NeteaseModule } from "./types";

/** 单个会话内并发公开读取复用的游客注册任务 */
let anonymousTask: { epoch: number; promise: Promise<void> } | null = null;

/**
 * 注册游客并同步原生仓库，兼容响应体 token 与仅 Set-Cookie 两种返回
 * @param _query - 无额外注册参数，设备标识由现有稳定存储提供
 * @param send - 单次请求函数
 * @returns 游客注册响应
 */
export const registerAnonymous: NeteaseModule = async (_query, send) => {
  const owner = await getRequestSession();
  const deviceId = getDeviceId();
  await writeSessionCookies(`deviceId=${deviceId}`, owner);
  const result = await send(
    "/api/register/anonimous",
    { username: encodeAnonymousId(deviceId) },
    { crypto: "weapi", cookie: { deviceId }, retry: false, sessionOwner: owner },
  );
  assertSessionOwner(owner);
  if (getCookie("MUSIC_U")) throw new Error("网易云账号凭据已建立，游客注册已取消");
  if (Number(result.body.code) !== 200) throw new Error("网易云游客注册失败");
  const cookieToken = result.setCookie
    .map((raw) => raw.split(";")[0].trim())
    .find((pair) => pair.startsWith("MUSIC_A="))
    ?.slice(8);
  const token =
    typeof result.body.token === "string" && result.body.token ? result.body.token : cookieToken;
  if (!token) throw new Error("网易云游客注册缺少 MUSIC_A");
  await writeSessionCookies(`MUSIC_A=${token}; deviceId=${deviceId}`, owner);
  return { ...result, body: { ...result.body, cookie: result.setCookie.join(";") } };
};

/**
 * 为缺少账号与游客凭据的公开读取按需注册，不重试或启动后台定时器
 * @returns 初始化完成信号
 */
export const ensureAnonymousSession = async (): Promise<void> => {
  const owner = await getRequestSession();
  if (getCookie("MUSIC_U") || getCookie("MUSIC_A")) return;
  if (anonymousTask?.epoch === owner.epoch) return anonymousTask.promise;
  const task = registerAnonymous({}, (uri, data, options) => {
    assertSessionOwner(owner);
    return request(uri, data, { ...options, sessionOwner: owner });
  }).then(() => {
    assertSessionOwner(owner);
  });
  anonymousTask = { epoch: owner.epoch, promise: task };
  try {
    await task;
  } finally {
    if (anonymousTask?.promise === task) anonymousTask = null;
  }
};
