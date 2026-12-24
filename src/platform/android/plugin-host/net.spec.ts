import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("../plugins/http", () => ({ httpPlugin: { request: mocks.request } }));

import { fetchScript, hostRequest } from "./net";

/**
 * 构造一次成功的原生 HTTP 响应
 * @param body - 响应体
 * @returns 原生响应对象
 */
const ok = (body: string) => ({
  status: 200,
  headers: { "content-type": "application/octet-stream" },
  body,
  savedPath: null,
  finalUrl: "https://example.com/file",
});

/**
 * 把字节编码成原生回传的 base64 文本
 * @param bytes - 原始字节
 * @returns base64 文本
 */
const toBase64 = (bytes: number[]): string => btoa(String.fromCharCode(...bytes));

beforeEach(() => {
  mocks.request.mockReset();
});

describe("hostRequest 二进制响应", () => {
  it("arraybuffer 请求通过 base64 解码为真实字节，不再按文本回编码", async () => {
    const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff];
    mocks.request.mockResolvedValue(ok(toBase64(bytes)));

    const result = await hostRequest("https://example.com/audio.mp3", {
      responseType: "arraybuffer",
    });

    const body = result.body as Uint8Array;
    expect(body).toBeInstanceOf(Uint8Array);
    expect(Array.from(body)).toEqual(bytes);
    expect(mocks.request).toHaveBeenCalledWith(
      expect.objectContaining({
        responseBodyEncoding: "base64",
        maxBodyBytes: 8 * 1024 * 1024,
      }),
    );
  });

  it.each(["Range", "range", "RANGE"])("带 %s 头的探测请求只读取少量字节", async (headerName) => {
    mocks.request.mockResolvedValue(ok(toBase64([0x49, 0x44, 0x33])));
    const result = await hostRequest("https://example.com/audio.mp3", {
      responseType: "arraybuffer",
      headers: { [headerName]: "bytes=0-3" },
    });
    expect(Array.from(result.body as Uint8Array)).toEqual([0x49, 0x44, 0x33]);
    expect(mocks.request).toHaveBeenCalledWith(
      expect.objectContaining({
        responseBodyEncoding: "base64",
        maxBodyBytes: 4096,
      }),
    );
  });

  it("空 Range 头按普通二进制请求处理", async () => {
    mocks.request.mockResolvedValue(ok(toBase64([1, 2])));
    await hostRequest("https://example.com/a", {
      responseType: "arraybuffer",
      headers: { Range: "  " },
    });
    expect(mocks.request).toHaveBeenCalledWith(
      expect.objectContaining({ maxBodyBytes: 8 * 1024 * 1024 }),
    );
  });

  it("解码时忽略 base64 中的换行与空白", async () => {
    const encoded = toBase64([0x00, 0x01, 0x02, 0x03]);
    mocks.request.mockResolvedValue(ok(`${encoded.slice(0, 4)}\n${encoded.slice(4)}`));
    const result = await hostRequest("https://example.com/a", {
      responseType: "arraybuffer",
    });
    expect(Array.from(result.body as Uint8Array)).toEqual([0x00, 0x01, 0x02, 0x03]);
  });
});

describe("hostRequest 文本与 JSON 响应", () => {
  it("文本请求不启用 base64 编码选项", async () => {
    mocks.request.mockResolvedValue(ok("plain text"));
    const result = await hostRequest("https://example.com/text");
    expect(result.body).toBe("plain text");
    const options = mocks.request.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options.responseBodyEncoding).toBeUndefined();
    expect(options.maxBodyBytes).toBeUndefined();
  });

  it("JSON 请求仍解析响应体，非法 JSON 时保留原文", async () => {
    mocks.request.mockResolvedValue(ok('{"code":200}'));
    const parsed = await hostRequest("https://example.com/json", { responseType: "json" });
    expect(parsed.body).toEqual({ code: 200 });

    mocks.request.mockResolvedValue(ok("not json"));
    const raw = await hostRequest("https://example.com/json", { responseType: "json" });
    expect(raw.body).toBe("not json");
  });

  it("网络异常仍转换为带错误码的插件错误", async () => {
    mocks.request.mockRejectedValue(new Error("request timeout"));
    await expect(hostRequest("https://example.com/a")).rejects.toMatchObject({
      code: "PLUGIN_REQUEST_TIMEOUT",
    });
  });

  it("插件请求与脚本拉取均禁用宿主 cookie，并剥离 Set-Cookie 响应头", async () => {
    mocks.request.mockResolvedValue({
      status: 200,
      headers: {
        "content-type": "application/json",
        "Set-Cookie": "MUSIC_U=secret; HttpOnly",
        "set-cookie2": "SID=secret",
      },
      body: '{"ok":true}',
      savedPath: null,
      finalUrl: "https://example.com/api",
    });

    const result = await hostRequest("https://example.com/api", { responseType: "json" });
    expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({ useCookies: false }));
    expect(result.headers).toEqual({ "content-type": "application/json" });

    mocks.request.mockClear();
    mocks.request.mockResolvedValue(ok("// plugin"));
    await fetchScript("https://example.com/plugin.js");
    expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({ useCookies: false }));
  });
});
