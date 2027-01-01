import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  http: vi.fn(),
  weapi: vi.fn(async (_payload: Record<string, unknown>) => ({
    params: "encrypted",
    encSecKey: "key",
  })),
  eapi: vi.fn(async (_uri: string, _payload: Record<string, unknown>) => ({ params: "encrypted" })),
}));
vi.mock("../../plugins/http", () => ({
  httpPlugin: {
    request: mocks.http,
    getNeteaseSession: vi.fn(async () => ({ generation: 0, cookies: {} })),
  },
}));
vi.mock("./crypto", () => ({ weapi: mocks.weapi, eapi: mocks.eapi, eapiResDecrypt: vi.fn() }));

import { ANDROID_CLIENT, DOMAIN, OS_MAP, UA_MAP } from "./config";
import { clearCookieMirror, syncCookieMirror, getRequestSession } from "./session";
import { NeteaseRequestError, request } from "./transport";

describe("Android 网易云请求标识与错误传播", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    clearCookieMirror();
    await getRequestSession();
    mocks.http.mockResolvedValue({ status: 200, body: '{"code":200}', headers: {} });
  });

  it.each([DOMAIN, "https://clientlogusf.music.163.com"])(
    "weapi 的主域与日志域请求标识：%s",
    async (domain) => {
      for (const csrf of ["", "csrf123", "空 格/+&=?#%"]) {
        await request(
          "/api/playlist/create",
          { name: "测试歌单" },
          { crypto: "weapi", domain, cookie: { __csrf: csrf } },
        );
        const sent = mocks.http.mock.lastCall![0];
        expect(sent.url).toBe(
          `${domain}/weapi/playlist/create${csrf ? `?csrf_token=${encodeURIComponent(csrf)}` : ""}`,
        );
        expect(sent.headers).toMatchObject({
          Origin: DOMAIN,
          Referer: domain === DOMAIN ? `${DOMAIN}/st/webplayer` : `${DOMAIN}/`,
          "x-music-web-os": "web3",
          "User-Agent": UA_MAP.weapi.pc,
        });
        expect(sent.headers).not.toHaveProperty("Cookie");
        expect(mocks.weapi.mock.lastCall![0]).toMatchObject({ name: "测试歌单", csrf_token: csrf });
      }
    },
  );

  it("weapi 从镜像读取 CSRF，并保留显式 UA", async () => {
    syncCookieMirror(["__csrf=mirror-token; Path=/"]);
    await request("/api/test", {}, { crypto: "weapi", ua: "explicit-weapi" });
    expect(mocks.http.mock.lastCall![0].url).toBe(`${DOMAIN}/weapi/test?csrf_token=mirror-token`);
    expect(mocks.http.mock.lastCall![0].headers["User-Agent"]).toBe("explicit-weapi");
  });

  it("默认 EAPI 的 Android UA 与加密 header.os 一致", async () => {
    await request("/api/test", {});
    expect(mocks.http.mock.lastCall![0].headers["User-Agent"]).toBe(UA_MAP.api.android);
    expect(mocks.eapi.mock.lastCall![1].header).toMatchObject({ os: ANDROID_CLIENT.os });
  });

  it("声明 iPhone OS 时匹配 iPhone UA，显式 UA 优先", async () => {
    await request("/api/test", {}, { cookie: { ...OS_MAP.iphone } });
    expect(mocks.http.mock.lastCall![0].headers["User-Agent"]).toBe(UA_MAP.api.iphone);
    expect(mocks.eapi.mock.lastCall![1].header).toMatchObject({ os: OS_MAP.iphone.os });
    await request("/api/test", {}, { ua: "explicit-eapi" });
    expect(mocks.http.mock.lastCall![0].headers["User-Agent"]).toBe("explicit-eapi");
  });

  it.each(["pc", "linux", "osx"] as const)("EAPI 声明 %s 时匹配对应 UA", async (os) => {
    await request("/api/test", {}, { cookie: { os } });
    expect(mocks.http.mock.lastCall![0].headers["User-Agent"]).toBe(UA_MAP.api[os]);
    expect(mocks.eapi.mock.lastCall![1].header).toMatchObject({ os });
  });

  it.each([403, 405, 500])("业务/风控错误 %i 只发送一次并保留状态", async (code) => {
    mocks.http.mockResolvedValue({
      status: 200,
      body: JSON.stringify({ code, msg: "拒绝" }),
      headers: {},
    });
    await expect(request("/api/playlist/create", {}, { crypto: "weapi" })).rejects.toMatchObject({
      status: code,
      body: { code, msg: "拒绝" },
    });
    expect(mocks.http).toHaveBeenCalledTimes(1);
  });

  it.each(["timeout", "connection reset after submission"])(
    "网络错误 %s 不在 JS 重试",
    async (message) => {
      mocks.http.mockRejectedValue(new Error(message));
      await expect(request("/api/playlist/create", {})).rejects.toBeInstanceOf(NeteaseRequestError);
      expect(mocks.http).toHaveBeenCalledTimes(1);
    },
  );
});
