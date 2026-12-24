import { describe, expect, it } from "vitest";
import { buildMirrorUrls, isHttpsUrl, normalizeMirror } from "./update-mirror";

const ORIGIN =
  "https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/download/v1.2.2/app.apk";

describe("normalizeMirror", () => {
  it("补齐尾部斜杠并去掉首尾空白", () => {
    expect(normalizeMirror("https://ghfast.top")).toBe("https://ghfast.top/");
    expect(normalizeMirror("  https://ghfast.top/proxy/  ")).toBe("https://ghfast.top/proxy/");
  });

  it("只接受不带查询、片段和凭据的 HTTPS 地址", () => {
    expect(normalizeMirror("ghfast.top")).toBe("");
    expect(normalizeMirror("ftp://ghfast.top/")).toBe("");
    expect(normalizeMirror("http://ghfast.top/")).toBe("");
    expect(normalizeMirror("https://user:pass@ghfast.top/")).toBe("");
    expect(normalizeMirror("https://ghfast.top/?next=evil")).toBe("");
    expect(normalizeMirror("https://ghfast.top/#evil")).toBe("");
    expect(normalizeMirror("https://ghfast.top/\nevil")).toBe("");
    expect(normalizeMirror("")).toBe("");
  });
});

describe("buildMirrorUrls", () => {
  it("加速地址在前，原始地址兜底", () => {
    expect(buildMirrorUrls(ORIGIN, ["https://ghfast.top"])).toEqual([
      `https://ghfast.top/${ORIGIN}`,
      ORIGIN,
    ]);
  });

  it("检查更新时原始地址优先", () => {
    expect(buildMirrorUrls(ORIGIN, ["https://ghfast.top"], true)).toEqual([
      ORIGIN,
      `https://ghfast.top/${ORIGIN}`,
    ]);
  });

  it("保持填写顺序并去掉无效与重复项", () => {
    expect(
      buildMirrorUrls(ORIGIN, ["https://b.top/", "ghfast.top", "https://a.top", "https://b.top"]),
    ).toEqual([`https://b.top/${ORIGIN}`, `https://a.top/${ORIGIN}`, ORIGIN]);
  });

  it("没有配置加速地址时只返回原始地址", () => {
    expect(buildMirrorUrls(ORIGIN, [])).toEqual([ORIGIN]);
  });

  it("原始地址与镜像只保留 HTTPS，HTTP 候选不会进入下载链", () => {
    expect(buildMirrorUrls("http://github.com/app.apk", ["https://ghfast.top"])).toEqual([]);
    expect(buildMirrorUrls(ORIGIN, ["http://ghfast.top", "https://a.top/"])).toEqual([
      `https://a.top/${ORIGIN}`,
      ORIGIN,
    ]);
    expect(buildMirrorUrls("javascript:alert(1)", ["https://ghfast.top"])).toEqual([]);
    expect(isHttpsUrl("javascript:alert(1)")).toBe(false);
  });
});
