import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  generation: 0,
  cookies: {} as Record<string, string>,
  request: vi.fn(),
  getNeteaseSession: vi.fn(),
  switchNeteaseSession: vi.fn(),
  setCookies: vi.fn(),
  weapi: vi.fn(),
  eapi: vi.fn(),
  decrypt: vi.fn(),
}));
vi.mock("../../plugins/http", () => ({ httpPlugin: native }));
vi.mock("./crypto", () => ({
  weapi: native.weapi,
  eapi: native.eapi,
  eapiResDecrypt: native.decrypt,
}));

/**
 * 创建可控制响应完成时间的异步任务
 * @returns Promise 与手动完成函数
 */
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe("游客注册、持久化与账号代次", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    localStorage.clear();
    native.generation = 0;
    native.cookies = {};
    native.getNeteaseSession.mockImplementation(async () => ({
      generation: native.generation,
      cookies: { ...native.cookies },
    }));
    native.switchNeteaseSession.mockImplementation(async ({ keepGuest }) => {
      native.generation++;
      native.cookies = keepGuest
        ? Object.fromEntries(
            Object.entries(native.cookies).filter(([key]) => ["MUSIC_A", "deviceId"].includes(key)),
          )
        : {};
      return { generation: native.generation, cookies: { ...native.cookies } };
    });
    native.setCookies.mockImplementation(async ({ cookie, neteaseGeneration }) => {
      if (neteaseGeneration !== native.generation) throw new Error("stale native generation");
      for (const pair of cookie.split(";")) {
        const index = pair.indexOf("=");
        native.cookies[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
      }
    });
    native.weapi.mockResolvedValue({ params: "encrypted", encSecKey: "key" });
    native.eapi.mockResolvedValue({ params: "encrypted" });
    native.decrypt.mockReset();
    native.request.mockImplementation(async ({ url }) => ({
      status: 200,
      headers: {},
      body: JSON.stringify(
        url.includes("register/anonimous") ? { code: 200, token: "guest-token" } : { code: 200 },
      ),
    }));
  });

  it("新安装并发公开读取只注册一次，并为 native jar 与 EAPI 注入同一设备身份", async () => {
    const { callNetease } = await import("./api");
    const { getCookie, getDeviceId } = await import("./session");
    await Promise.all([
      callNetease("search", { keywords: "测试" }),
      callNetease("song_url", { id: "1" }),
      callNetease("lyric", { id: "1" }),
    ]);
    expect(
      native.request.mock.calls.filter(([entry]) => entry.url.includes("register/anonimous")),
    ).toHaveLength(1);
    expect(native.cookies).toMatchObject({ MUSIC_A: "guest-token", deviceId: getDeviceId() });
    expect(getCookie("MUSIC_A")).toBe("guest-token");
    expect(native.eapi.mock.lastCall![1].header).toMatchObject({
      MUSIC_A: "guest-token",
      deviceId: getDeviceId(),
    });
    expect(
      native.request.mock.calls.find(([entry]) => entry.url.includes("register/anonimous"))![0]
        .singleSubmission,
    ).toBe(true);
  });

  it("只通过 Set-Cookie 返回 MUSIC_A 的注册同样写入两个存储", async () => {
    native.request.mockResolvedValue({
      status: 200,
      headers: { "set-cookie": "MUSIC_A=cookie-only; Path=/; Secure" },
      body: '{"code":200}',
    });
    const { ensureAnonymousSession } = await import("./guest");
    const { getCookie } = await import("./session");
    await ensureAnonymousSession();
    expect(native.cookies.MUSIC_A).toBe("cookie-only");
    expect(getCookie("MUSIC_A")).toBe("cookie-only");
  });

  it("注册失败清理任务，下一次公开读取重新注册", async () => {
    const { callNetease } = await import("./api");
    native.request.mockRejectedValueOnce(new Error("offline"));
    await expect(callNetease("song_detail", { ids: "1" })).rejects.toThrow("offline");
    await expect(callNetease("song_detail", { ids: "1" })).resolves.toMatchObject({ status: 200 });
    expect(
      native.request.mock.calls.filter(([entry]) => entry.url.includes("register/anonimous")),
    ).toHaveLength(2);
  });

  it("登录、私有读取、写操作与未知原始路径不触发游客注册", async () => {
    const { callNetease } = await import("./api");
    await callNetease("login_status");
    await callNetease("user_cloud");
    await callNetease("playlist_create", { name: "测试" });
    await callNetease("/api/custom");
    expect(
      native.request.mock.calls.some(([entry]) => entry.url.includes("register/anonimous")),
    ).toBe(false);
  });

  it("常规登出保留游客、移除账号与 CSRF，模块重启从 native 恢复", async () => {
    native.cookies = {
      MUSIC_U: "old-account",
      MUSIC_A: "guest",
      __csrf: "account-csrf",
      deviceId: "stable-device",
      NMTID: "other-field",
    };
    const session = await import("./session");
    await session.getRequestSession();
    await session.switchNeteaseSession(true);
    expect(session.getCookies()).toEqual({ MUSIC_A: "guest", deviceId: "stable-device" });
    vi.resetModules();
    const restarted = await import("./session");
    await restarted.getRequestSession();
    expect(restarted.getCookies()).toEqual({ MUSIC_A: "guest", deviceId: "stable-device" });
    expect(restarted.getDeviceId()).toBe("stable-device");
  });

  it("原生仓库为空时不从旧 localStorage 恢复已登出的账号", async () => {
    localStorage.setItem(
      "splayer.android.netease.cookies",
      JSON.stringify({ MUSIC_U: "stale-account", __csrf: "stale-csrf" }),
    );
    localStorage.setItem("splayer.android.netease.deviceId", "0123456789abcdef0123456789abcdef");
    const session = await import("./session");
    await session.getRequestSession();
    expect(session.getCookies()).toEqual({});
    expect(session.getDeviceId()).toBe("0123456789abcdef0123456789abcdef");
  });

  it("游客注册未完成时切换新账号，迟到 token 与 Set-Cookie 都不能回写", async () => {
    const pending = deferred<{ status: number; headers: Record<string, string>; body: string }>();
    native.request.mockReturnValueOnce(pending.promise);
    const { ensureAnonymousSession } = await import("./guest");
    const session = await import("./session");
    const initial = ensureAnonymousSession();
    const rejected = expect(initial).rejects.toThrow("会话已切换");
    await vi.waitFor(() => expect(native.request).toHaveBeenCalledTimes(1));
    const owner = await session.switchNeteaseSession(false);
    await session.writeSessionCookies("MUSIC_U=new-account; __csrf=new-csrf", owner);
    pending.resolve({
      status: 200,
      headers: { "set-cookie": "MUSIC_A=late-guest; Path=/" },
      body: '{"code":200,"token":"late-token"}',
    });
    await rejected;
    expect(session.getCookies()).toEqual({ MUSIC_U: "new-account", __csrf: "new-csrf" });
    expect(native.cookies).toEqual({ MUSIC_U: "new-account", __csrf: "new-csrf" });
  });

  it("普通旧账号响应不能覆盖新账号镜像", async () => {
    native.cookies = { MUSIC_U: "old" };
    const pending = deferred<{ status: number; headers: Record<string, string>; body: string }>();
    native.request.mockReturnValueOnce(pending.promise);
    const { request } = await import("./transport");
    const session = await import("./session");
    const response = request("/api/test", {});
    const rejected = expect(response).rejects.toThrow("会话已切换");
    await vi.waitFor(() => expect(native.request).toHaveBeenCalledTimes(1));
    const owner = await session.switchNeteaseSession(false);
    await session.writeSessionCookies("MUSIC_U=new", owner);
    pending.resolve({
      status: 200,
      headers: { "set-cookie": "MUSIC_U=old-renewed; Path=/" },
      body: '{"code":200}',
    });
    await rejected;
    expect(session.getCookie("MUSIC_U")).toBe("new");
  });

  it("旧注册任务结束时不会清掉新代次的并发初始化任务", async () => {
    const first = deferred<{ status: number; headers: Record<string, string>; body: string }>();
    const second = deferred<{ status: number; headers: Record<string, string>; body: string }>();
    native.request.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { ensureAnonymousSession } = await import("./guest");
    const session = await import("./session");
    const initial = ensureAnonymousSession();
    const rejected = expect(initial).rejects.toThrow("会话已切换");
    await vi.waitFor(() => expect(native.request).toHaveBeenCalledTimes(1));
    await session.switchNeteaseSession(false);
    const replacement = ensureAnonymousSession();
    await vi.waitFor(() => expect(native.request).toHaveBeenCalledTimes(2));
    first.resolve({ status: 200, headers: {}, body: '{"code":200,"token":"old"}' });
    await rejected;
    const concurrent = ensureAnonymousSession();
    second.resolve({ status: 200, headers: {}, body: '{"code":200,"token":"new"}' });
    await Promise.all([replacement, concurrent]);
    expect(native.request).toHaveBeenCalledTimes(2);
    expect(session.getCookie("MUSIC_A")).toBe("new");
  });

  it("同代次登录建立后拒绝迟到游客注册，并且不写入游客 body token", async () => {
    const pending = deferred<{ status: number; headers: Record<string, string>; body: string }>();
    native.request.mockReturnValueOnce(pending.promise);
    const { ensureAnonymousSession } = await import("./guest");
    const session = await import("./session");
    const initial = ensureAnonymousSession();
    const rejected = expect(initial).rejects.toThrow("账号凭据已更新");
    await vi.waitFor(() => expect(native.request).toHaveBeenCalledTimes(1));
    await session.writeSessionCookies("MUSIC_U=new-account", await session.getRequestSession());
    pending.resolve({ status: 200, headers: {}, body: '{"code":200,"token":"late-guest"}' });
    await rejected;
    expect(session.getCookie("MUSIC_A")).toBe("");
    expect(native.cookies.MUSIC_A).toBeUndefined();
    expect(session.getCookie("MUSIC_U")).toBe("new-account");
  });

  it("没有 Set-Cookie 的旧账号响应同代次更新后必须拒绝", async () => {
    native.cookies = { MUSIC_U: "old-account" };
    const pending = deferred<{ status: number; headers: Record<string, string>; body: string }>();
    native.request.mockReturnValueOnce(pending.promise);
    const { request } = await import("./transport");
    const session = await import("./session");
    const response = request("/api/test", {});
    const rejected = expect(response).rejects.toThrow("账号凭据已更新");
    await vi.waitFor(() => expect(native.request).toHaveBeenCalledTimes(1));
    await session.writeSessionCookies("MUSIC_U=new-account", await session.getRequestSession());
    pending.resolve({ status: 200, headers: {}, body: '{"code":200}' });
    await rejected;
  });

  it("加密期间同代次换账号必须拒绝，不能发送旧 payload", async () => {
    native.cookies = { MUSIC_U: "old-account" };
    const encrypted = deferred<{ params: string }>();
    native.eapi.mockReturnValueOnce(encrypted.promise);
    const { request } = await import("./transport");
    const session = await import("./session");
    const response = request("/api/test", {});
    const rejected = expect(response).rejects.toThrow("账号凭据已更新");
    await vi.waitFor(() => expect(native.eapi).toHaveBeenCalledTimes(1));
    await session.writeSessionCookies("MUSIC_U=new-account", await session.getRequestSession());
    encrypted.resolve({ params: "old-account-payload" });
    await rejected;
    expect(native.request).not.toHaveBeenCalled();
  });

  it("原生快照失败可重试且不会开始游客写入", async () => {
    native.getNeteaseSession.mockRejectedValueOnce(new Error("Cookie 密文无法解密"));
    const { ensureAnonymousSession } = await import("./guest");
    await expect(ensureAnonymousSession()).rejects.toThrow("密文无法解密");
    expect(native.setCookies).not.toHaveBeenCalled();
    await expect(ensureAnonymousSession()).resolves.toBeUndefined();
    expect(native.cookies.MUSIC_A).toBe("guest-token");
  });

  it("异步解析正文期间同代次账号变化必须拒绝", async () => {
    native.cookies = { MUSIC_U: "old-account" };
    native.request.mockResolvedValue({ status: 200, headers: {}, body: "AABB" });
    const pending = deferred<Record<string, unknown>>();
    native.decrypt.mockReturnValueOnce(pending.promise);
    const { request } = await import("./transport");
    const session = await import("./session");
    const response = request("/api/test", {});
    const rejected = expect(response).rejects.toThrow("账号凭据已更新");
    await vi.waitFor(() => expect(native.decrypt).toHaveBeenCalledTimes(1));
    await session.writeSessionCookies("MUSIC_U=new-account", await session.getRequestSession());
    pending.resolve({ code: 200 });
    await rejected;
  });

  it("当前响应自身合法续期账号凭据时允许返回", async () => {
    native.cookies = { MUSIC_U: "old-account" };
    native.request.mockResolvedValue({
      status: 200,
      headers: { "set-cookie": "MUSIC_U=renewed-account; Path=/" },
      body: '{"code":200}',
    });
    const { request } = await import("./transport");
    const session = await import("./session");
    await expect(request("/api/test", {})).resolves.toMatchObject({ status: 200 });
    expect(session.getCookie("MUSIC_U")).toBe("renewed-account");
  });

  it("原生会话持久化失败不会被报告为登出成功", async () => {
    native.switchNeteaseSession.mockRejectedValue(new Error("Cookie 加密持久化失败"));
    const session = await import("./session");
    await expect(session.switchNeteaseSession(true)).rejects.toThrow("Cookie 加密持久化失败");
  });

  it("普通旧账号请求在同代次凭据更新后也不能覆盖镜像", async () => {
    native.cookies = { MUSIC_U: "old-account" };
    const pending = deferred<{ status: number; headers: Record<string, string>; body: string }>();
    native.request.mockReturnValueOnce(pending.promise);
    const { request } = await import("./transport");
    const session = await import("./session");
    const initial = request("/api/test", {});
    const rejected = expect(initial).rejects.toThrow("账号凭据已更新");
    await vi.waitFor(() => expect(native.request).toHaveBeenCalledTimes(1));
    await session.writeSessionCookies("MUSIC_U=new-account", await session.getRequestSession());
    pending.resolve({
      status: 200,
      headers: { "set-cookie": "MUSIC_U=late-old; Path=/" },
      body: '{"code":200}',
    });
    await rejected;
    expect(session.getCookie("MUSIC_U")).toBe("new-account");
  });
});
