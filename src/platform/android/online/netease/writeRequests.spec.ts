import { beforeEach, describe, expect, it, vi } from "vitest";
import matrix from "@shared/fixtures/netease-write-requests.json";

const native = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../../plugins/http", () => ({
  httpPlugin: {
    ...native,
    getNeteaseSession: vi.fn(async () => ({
      generation: 0,
      cookies: { MUSIC_U: "existing-account" },
    })),
  },
}));

import { callNetease } from "./api";
import { clearCookieMirror } from "./session";
import { playlistModules } from "./endpoints/playlist";
import { recommendModules } from "./endpoints/recommend";
import { cloudModules } from "./endpoints/cloud";
import { userModules } from "./endpoints/user";
import { albumModules } from "./endpoints/album";
import { artistModules } from "./endpoints/artist";

const modules = {
  ...playlistModules,
  ...recommendModules,
  ...cloudModules,
  ...userModules,
  ...albumModules,
  ...artistModules,
};

describe("网易云写接口协议与单次提交矩阵", () => {
  beforeEach(() => {
    native.request.mockReset();
    native.request.mockResolvedValue({ status: 200, body: '{"code":200}', headers: {} });
    clearCookieMirror();
  });

  it.each(matrix.cases)("$endpoint $query 的协议、字段与提交策略", async (entry) => {
    const request = vi.fn(async () => ({ status: 200, body: { code: 200 }, setCookie: [] }));
    await modules[entry.endpoint](entry.query, request);
    expect(request).toHaveBeenCalledExactlyOnceWith(entry.uri, entry.data, {
      crypto: entry.crypto,
      retry: false,
    });
    await callNetease(entry.endpoint, entry.query);
    const sent = native.request.mock.lastCall![0];
    expect(new URL(sent.url).pathname).toBe(entry.uri.replace("/api/", `/${entry.crypto}/`));
    expect(sent.singleSubmission).toBe(true);
    expect(sent.method).toBe("POST");
    expect(new URLSearchParams(sent.body).get("params")).toBeTruthy();
    expect(native.request).toHaveBeenCalledTimes(1);
  });

  it.each(matrix.cases)("$endpoint 的超时不触发 JS 重试", async (entry) => {
    native.request.mockRejectedValue(new Error("timeout after body sent"));
    await expect(callNetease(entry.endpoint, entry.query)).rejects.toMatchObject({ status: 502 });
    expect(native.request).toHaveBeenCalledTimes(1);
    expect(native.request.mock.lastCall![0].singleSubmission).toBe(true);
  });

  it.each(matrix.cases)("$endpoint 的风控失败保留状态并且只发送一次", async (entry) => {
    native.request.mockResolvedValue({
      status: 200,
      body: '{"code":405,"msg":"风控拒绝"}',
      headers: {},
    });
    await expect(callNetease(entry.endpoint, entry.query)).rejects.toMatchObject({
      status: 405,
      body: { code: 405, msg: "风控拒绝" },
    });
    expect(native.request).toHaveBeenCalledTimes(1);
  });

  it.each(["song_url", "song_download_url", "playlist_detail", "personal_fm", "user_cloud"])(
    "普通读取与取址 %s 保留默认原生策略",
    async (endpoint) => {
      await callNetease(endpoint, { id: "1" });
      expect(native.request.mock.lastCall![0]).not.toHaveProperty("singleSubmission");
    },
  );
});
