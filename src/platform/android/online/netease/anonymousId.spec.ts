import { describe, expect, it } from "vitest";
import vectors from "@shared/fixtures/netease-anonymous-vectors.json";
import { encodeAnonymousId } from "./anonymousId";

describe("游客 username 浏览器兼容黄金向量", () => {
  it.each(vectors.vectors)(
    "稳定设备 $deviceId 的 XOR/MD5/Base64 与独立 Node 参考一致",
    ({ deviceId, username }) => {
      expect(encodeAnonymousId(deviceId)).toBe(username);
      expect(username).not.toMatch(/[+/]/);
    },
  );
});
