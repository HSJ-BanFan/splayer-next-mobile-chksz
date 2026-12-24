import { describe, expect, it } from "vitest";
import { normalizePluginMediaUrl } from "./urlPolicy";

describe("插件媒体地址安全校验", () => {
  it("只接受公网 HTTPS 地址并保留查询参数", () => {
    expect(normalizePluginMediaUrl("https://cdn.example.com/song.mp3?token=public&size=2")).toBe(
      "https://cdn.example.com/song.mp3?token=public&size=2",
    );
    expect(normalizePluginMediaUrl(" https://8.8.8.8/a.mp3 ")).toBe("https://8.8.8.8/a.mp3");
    expect(normalizePluginMediaUrl("https://[2001:4860:4860::8888]/a.mp3")).toBe(
      "https://[2001:4860:4860::8888]/a.mp3",
    );
  });

  it("仅在允许时把公网 HTTP 升级为 HTTPS", () => {
    expect(
      normalizePluginMediaUrl("http://cdn.example.com/a.jpg", { allowHttpUpgrade: true }),
    ).toBe("https://cdn.example.com/a.jpg");
    expect(normalizePluginMediaUrl("http://cdn.example.com/a.jpg")).toBeUndefined();
    expect(
      normalizePluginMediaUrl("http://127.0.0.1/a.jpg", { allowHttpUpgrade: true }),
    ).toBeUndefined();
    expect(
      normalizePluginMediaUrl("http:/cdn.example.com/a.jpg", { allowHttpUpgrade: true }),
    ).toBeUndefined();
  });

  it("拒绝本地、危险协议、带凭据和多标签以外的地址", () => {
    for (const value of [
      "file:///data/user/0/app/files/secret.txt",
      "content://com.example.provider/secret",
      "data:image/png;base64,AAAA",
      "javascript:alert(1)",
      "blob:https://example.com/id",
      "ftp://example.com/a.mp3",
      "ws://example.com/a",
      "https://user:pass@example.com/a.mp3",
      "https://localhost/a.mp3",
      "https://music.localhost/a.mp3",
      "https://router.local/a.mp3",
      "https://service.internal/a.mp3",
      "https://printer/a.mp3",
      "https://localhost./a.mp3",
      "",
      "not a url",
      `https://example.com/${"a".repeat(5000)}`,
    ]) {
      expect(normalizePluginMediaUrl(value), value).toBeUndefined();
    }
  });

  it("拒绝 IPv4 私网、环回、链路本地与保留网段", () => {
    for (const host of [
      "127.0.0.1",
      "127.1",
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
    ]) {
      expect(normalizePluginMediaUrl(`https://${host}/a.mp3`), host).toBeUndefined();
    }
  });

  it("拒绝 IPv6 环回、ULA、链路本地、映射与文档地址", () => {
    for (const host of [
      "[::1]",
      "[::]",
      "[fc00::1]",
      "[fd12::1]",
      "[fe80::1]",
      "[::ffff:127.0.0.1]",
      "[::ffff:10.0.0.1]",
      "[2001:db8::1]",
      "[2001::1]",
      "[2001:0:4136:e378:8000:63bf:3fff:fdd2]",
      "[2001:2::1]",
      "[2002:7f00:1::]",
    ]) {
      expect(normalizePluginMediaUrl(`https://${host}/a.mp3`), host).toBeUndefined();
    }
  });
});
