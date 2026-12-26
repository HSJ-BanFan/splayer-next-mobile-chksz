import { describe, expect, it } from "vitest";
import { normalizePluginMediaUrl } from "./urlPolicy";
import vectors from "./urlPolicyVectors.json";

describe("插件媒体地址安全校验", () => {
  it("满足与原生 Kotlin 共享的 golden vectors", () => {
    for (const item of vectors.mediaUrlCases) {
      expect(
        normalizePluginMediaUrl(item.input, { allowHttpUpgrade: item.allowHttpUpgrade }),
        item.label,
      ).toBe(item.expected ?? undefined);
    }
  });

  it("拒绝超长媒体地址", () => {
    expect(normalizePluginMediaUrl(`https://example.com/${"a".repeat(5000)}`)).toBeUndefined();
  });

  it("拒绝 IPv4 私网、环回、链路本地、组播与保留网段", () => {
    for (const host of vectors.blockedIpv4Hosts) {
      expect(normalizePluginMediaUrl(`https://${host}/a.mp3`), host).toBeUndefined();
    }
  });

  it("拒绝 IPv6 环回、ULA、链路本地、组播、映射、Teredo、6to4 与文档地址", () => {
    for (const host of vectors.blockedIpv6Hosts) {
      expect(normalizePluginMediaUrl(`https://${host}/a.mp3`), host).toBeUndefined();
    }
  });

  it("允许公网域名与公网 IP 字面量", () => {
    for (const host of vectors.publicHosts) {
      expect(normalizePluginMediaUrl(`https://${host}/a.mp3`), host).toBeDefined();
    }
  });
});
