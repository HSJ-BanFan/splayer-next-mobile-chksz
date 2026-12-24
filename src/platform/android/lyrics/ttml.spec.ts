import { beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_AMLL_DB_SERVER } from "./amll-server";

const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn<(key: string) => unknown>(),
  requestJson: vi.fn(),
  requestText: vi.fn(),
}));

vi.mock("../core/settings-store", () => ({ getConfigValue: mocks.getConfigValue }));
vi.mock("../plugins/http", () => ({
  requestJson: mocks.requestJson,
  requestText: mocks.requestText,
}));

import { fetchTTMLByPlatform, fetchTTMLContent } from "./ttml";

const OFFICIAL_GET = "https://api.amll.dev/v1/lyrics/get";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getConfigValue.mockImplementation((key) =>
    key === "lyric.enableOnlineTTMLLyric" ? true : undefined,
  );
});

describe("Android AMLL 镜像配置", () => {
  it("未配置时按平台 ID 请求官方接口", async () => {
    mocks.requestJson.mockResolvedValue({ data: { lyrics: "<tt>官方</tt>" } });

    await expect(fetchTTMLByPlatform("netease", ["123"])).resolves.toBe("<tt>官方</tt>");

    expect(mocks.requestJson).toHaveBeenCalledWith({
      url: `${OFFICIAL_GET}?ncmMusicId=123`,
      timeoutMs: 8000,
    });
    expect(mocks.requestText).not.toHaveBeenCalled();
  });

  it("合法镜像模板替换平台目录并编码平台 ID", async () => {
    mocks.getConfigValue.mockImplementation((key) => {
      if (key === "lyric.enableOnlineTTMLLyric") return true;
      if (key === "lyric.amllDbServer") return " https://mirror.example/%p/%s.ttml ";
      return undefined;
    });
    mocks.requestText.mockResolvedValue("  <tt>镜像</tt>  ");

    await expect(fetchTTMLByPlatform("qqmusic", ["a/b"])).resolves.toBe("<tt>镜像</tt>");

    expect(mocks.requestText).toHaveBeenCalledWith({
      url: "https://mirror.example/qq-lyrics/a%2Fb.ttml",
      timeoutMs: 8000,
    });
    expect(mocks.requestJson).not.toHaveBeenCalled();
  });

  it.each([
    LEGACY_AMLL_DB_SERVER,
    "javascript:alert(1)//%s",
    "ftp://mirror.example/%s.ttml",
    "https://mirror.example/no-placeholder.ttml",
    "not a url %s",
  ])("兼容默认值并拒绝非法模板 %s", async (server) => {
    mocks.getConfigValue.mockImplementation((key) => {
      if (key === "lyric.enableOnlineTTMLLyric") return true;
      if (key === "lyric.amllDbServer") return server;
      return undefined;
    });
    mocks.requestJson.mockResolvedValue({ data: { lyrics: "<tt>官方</tt>" } });

    await expect(fetchTTMLByPlatform("netease", ["123"])).resolves.toBe("<tt>官方</tt>");
    expect(mocks.requestJson).toHaveBeenCalledOnce();
    expect(mocks.requestText).not.toHaveBeenCalled();
  });

  it("镜像空响应时继续尝试后续平台 ID", async () => {
    mocks.getConfigValue.mockImplementation((key) => {
      if (key === "lyric.enableOnlineTTMLLyric") return true;
      if (key === "lyric.amllDbServer") return "https://mirror.example/%p/%s";
      return undefined;
    });
    mocks.requestText.mockResolvedValueOnce("  ").mockResolvedValueOnce("<tt>次选</tt>");

    await expect(fetchTTMLByPlatform("qqmusic", ["first", "second"])).resolves.toBe(
      "<tt>次选</tt>",
    );

    expect(mocks.requestText).toHaveBeenNthCalledWith(1, {
      url: "https://mirror.example/qq-lyrics/first",
      timeoutMs: 8000,
    });
    expect(mocks.requestText).toHaveBeenNthCalledWith(2, {
      url: "https://mirror.example/qq-lyrics/second",
      timeoutMs: 8000,
    });
    expect(mocks.requestJson).not.toHaveBeenCalled();
  });

  it("关闭在线 TTML 后不发起镜像或官方请求", async () => {
    mocks.getConfigValue.mockReturnValue(undefined);

    await expect(fetchTTMLByPlatform("netease", ["123"])).resolves.toBeNull();
    await expect(fetchTTMLContent("amll-id")).resolves.toBeNull();

    expect(mocks.requestJson).not.toHaveBeenCalled();
    expect(mocks.requestText).not.toHaveBeenCalled();
  });

  it("按 AMLL 条目 ID 直取仍走官方接口", async () => {
    mocks.getConfigValue.mockImplementation((key) => {
      if (key === "lyric.enableOnlineTTMLLyric") return true;
      if (key === "lyric.amllDbServer") return "https://mirror.example/%p/%s";
      return undefined;
    });
    mocks.requestJson.mockResolvedValue({ data: { lyrics: "<tt>条目</tt>" } });

    await expect(fetchTTMLContent("amll/id")).resolves.toBe("<tt>条目</tt>");

    expect(mocks.requestJson).toHaveBeenCalledWith({
      url: `${OFFICIAL_GET}?id=amll%2Fid`,
      timeoutMs: 8000,
    });
    expect(mocks.requestText).not.toHaveBeenCalled();
  });
});
