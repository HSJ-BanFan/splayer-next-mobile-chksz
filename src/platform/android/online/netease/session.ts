/**
 * 会话侧的 cookie 镜像与设备标识
 *
 * Cookie 由原生 OkHttp 的持久化 CookieJar 真正持有并自动回放，这里只做只读镜像：
 * weapi 需要 __csrf、eapi 需要把 MUSIC_U / NMTID 等塞进加密体，而 jar 不提供读取接口，
 * 因此从响应的 set-cookie 头同步一份副本。镜像从不用于拼 Cookie 请求头
 */

import { BASE62 } from "./config";
import { isRecord } from "./types";
import { httpPlugin } from "../../plugins/http";
import { DOMAIN } from "./config";

/** 设备 ID 的 localStorage 键 */
const DEVICE_ID_KEY = "splayer.android.netease.deviceId";
/** 匿名用户标识的 localStorage 键 */
const NUID_KEY = "splayer.android.netease.nuid";
/** cookie 镜像的 localStorage 键 */
const COOKIE_KEY = "splayer.android.netease.cookies";

/** cookie 只读镜像 */
const cookieMirror = new Map<string, string>();
/** 是否已尝试从 localStorage 恢复镜像 */
let mirrorLoaded = false;
let sessionEpoch = 0;
let nativeGeneration: number | null = null;
let sessionTask: Promise<void> | null = null;

/** 请求在 JS 与 native 两层捕获的会话归属 */
export interface NeteaseSessionOwner {
  epoch: number;
  generation: number;
}

/**
 * 确认异步结果仍属于当前 JS 会话
 * @param owner - 请求开始时的归属
 */
export const assertSessionOwner = (owner: NeteaseSessionOwner): void => {
  if (owner.epoch !== sessionEpoch || owner.generation !== nativeGeneration) {
    throw new Error("网易云会话已切换");
  }
};

/**
 * 采用原生凭据快照，旧 localStorage 镜像不能恢复已经登出的账号
 * @param snapshot - 原生当前代次与凭据
 * @param epoch - JS 发起读取或切换时的代次
 */
const adoptNativeSession = (
  snapshot: { generation: number; cookies: Record<string, string> },
  epoch: number,
): void => {
  if (epoch !== sessionEpoch) throw new Error("网易云会话已切换");
  nativeGeneration = snapshot.generation;
  mirrorLoaded = true;
  cookieMirror.clear();
  for (const [name, value] of Object.entries(snapshot.cookies)) cookieMirror.set(name, value);
  if (!localStorage.getItem(DEVICE_ID_KEY) && snapshot.cookies.deviceId) {
    localStorage.setItem(DEVICE_ID_KEY, snapshot.cookies.deviceId);
  }
  persistMirror();
};

/**
 * 从原生仓库恢复凭据并捕获请求归属，并发恢复共用一个任务
 * @returns 当前会话归属
 */
export const getRequestSession = async (): Promise<NeteaseSessionOwner> => {
  const epoch = sessionEpoch;
  if (nativeGeneration === null && !sessionTask) {
    const task = httpPlugin
      .getNeteaseSession()
      .then((snapshot) => adoptNativeSession(snapshot, epoch));
    sessionTask = task;
    void task
      .finally(() => {
        if (sessionTask === task) sessionTask = null;
      })
      .catch(() => {});
  }
  if (sessionTask) await sessionTask;
  if (epoch !== sessionEpoch || nativeGeneration === null) throw new Error("网易云会话已切换");
  return { epoch, generation: nativeGeneration };
};

/**
 * 立即失效旧 JS 请求，再原子切换原生会话
 * @param keepGuest - 常规登出保留合法游客字段，显式登录清空全部网易云字段
 * @returns 新会话归属
 */
export const switchNeteaseSession = async (keepGuest: boolean): Promise<NeteaseSessionOwner> => {
  sessionEpoch++;
  const epoch = sessionEpoch;
  nativeGeneration = null;
  mirrorLoaded = true;
  cookieMirror.clear();
  persistMirror();
  const task = httpPlugin
    .switchNeteaseSession({ keepGuest })
    .then((snapshot) => adoptNativeSession(snapshot, epoch));
  sessionTask = task;
  try {
    await task;
  } finally {
    if (sessionTask === task) sessionTask = null;
  }
  if (epoch !== sessionEpoch || nativeGeneration === null) throw new Error("网易云会话已切换");
  return { epoch, generation: nativeGeneration };
};

/**
 * 将当前归属的凭据先写入原生仓库，成功后更新 JS 镜像
 * @param cookie - Cookie 名值串
 * @param owner - 凭据归属
 */
export const writeSessionCookies = async (
  cookie: string,
  owner: NeteaseSessionOwner,
): Promise<void> => {
  assertSessionOwner(owner);
  await httpPlugin.setCookies({ url: DOMAIN, cookie, neteaseGeneration: owner.generation });
  assertSessionOwner(owner);
  syncCookieMirror(cookie.split(";"), owner);
};

/**
 * 从 localStorage 恢复镜像，只在首次访问时读一次
 *
 * 原生 jar 是持久的，镜像若只放内存，重启后 eapi 请求头就取不到 MUSIC_U
 */
const ensureMirrorLoaded = (): void => {
  if (mirrorLoaded) {
    return;
  }
  mirrorLoaded = true;
  const raw = localStorage.getItem(COOKIE_KEY);
  if (!raw) {
    return;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return;
    }
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        cookieMirror.set(name, value);
      }
    }
  } catch {
    localStorage.removeItem(COOKIE_KEY);
  }
};

/** 把镜像写回 localStorage */
const persistMirror = (): void => {
  localStorage.setItem(COOKIE_KEY, JSON.stringify(Object.fromEntries(cookieMirror)));
};

/**
 * 从 localStorage 读取，缺失时生成并写回
 * @param key - 存储键
 * @param create - 缺省值的生成函数
 * @returns 存储值
 */
const readOrCreate = (key: string, create: () => string): string => {
  const stored = localStorage.getItem(key);
  if (stored) {
    return stored;
  }
  const created = create();
  localStorage.setItem(key, created);
  return created;
};

/**
 * 生成指定长度的小写十六进制串
 * @param length - 字符数
 * @returns 十六进制串
 */
export const randomHex = (length: number): string => {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, length);
};

/**
 * 从 BASE62 中随机取若干字符
 * @param length - 字符数
 * @returns 随机串
 */
export const randomBase62 = (length: number): string => {
  const indices = new Uint8Array(length);
  crypto.getRandomValues(indices);
  return Array.from(indices, (index) => BASE62[index % BASE62.length]).join("");
};

/**
 * 生成小写字母串，用于 WNMCID
 * @param length - 字符数
 * @returns 随机小写字母
 */
export const randomLetters = (length: number): string => {
  const indices = new Uint8Array(length);
  crypto.getRandomValues(indices);
  return Array.from(indices, (index) => String.fromCharCode(97 + (index % 26))).join("");
};

/**
 * 取设备 ID，首次调用生成后长期保持不变
 * @returns 32 位十六进制设备 ID
 */
export const getDeviceId = (): string => readOrCreate(DEVICE_ID_KEY, () => randomHex(32));

/**
 * 取 _ntes_nuid，首次调用生成后长期保持不变
 * @returns 32 位十六进制标识
 */
export const getNuid = (): string => readOrCreate(NUID_KEY, () => randomHex(32));

/**
 * 取镜像里的 cookie 值
 * @param name - cookie 名
 * @returns cookie 值，不存在时为空串
 */
export const getCookie = (name: string): string => {
  ensureMirrorLoaded();
  return cookieMirror.get(name) ?? "";
};

/**
 * 取镜像里全部 cookie
 * @returns cookie 名值对
 */
export const getCookies = (): Record<string, string> => {
  ensureMirrorLoaded();
  return Object.fromEntries(cookieMirror);
};

/**
 * 把响应里的 set-cookie 行同步到镜像
 *
 * 只解析首个 `name=value` 段；Max-Age 为 0 或负数表示服务端删除该 cookie
 * @param setCookie - 响应的 set-cookie 原始行
 * @param owner - 可选的请求归属，提供时先拒绝旧会话响应
 */
export const syncCookieMirror = (setCookie: string[], owner?: NeteaseSessionOwner): void => {
  if (owner) assertSessionOwner(owner);
  if (setCookie.length === 0) {
    return;
  }
  ensureMirrorLoaded();
  for (const line of setCookie) {
    const [pair, ...attributes] = line.split(";");
    const separator = pair.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    const maxAge = attributes.find((attribute) => /^\s*max-age=/i.test(attribute));
    const expired = maxAge !== undefined && Number(maxAge.split("=")[1]) <= 0;
    if (expired || value === "") {
      cookieMirror.delete(name);
      continue;
    }
    cookieMirror.set(name, value);
  }
  persistMirror();
};

/**
 * 清空 cookie 镜像，原生 jar 由调用方负责清理
 */
export const clearCookieMirror = (): void => {
  sessionEpoch++;
  nativeGeneration = null;
  sessionTask = null;
  mirrorLoaded = true;
  cookieMirror.clear();
  localStorage.removeItem(COOKIE_KEY);
};

/**
 * 生成 eapi 请求头里的 requestId
 * @returns 时间戳加四位随机数的标识
 */
export const nextRequestId = (): string => `${Date.now()}_${randomHex(2)}`;
