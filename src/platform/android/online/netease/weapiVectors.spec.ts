import { describe, expect, it } from "vitest";
import vectors from "@shared/fixtures/netease-weapi-vectors.json";
import { aesCbcEncrypt } from "../crypto/aes";
import { IV, PRESET_KEY } from "./config";
import { weapiWithSecret } from "./crypto";

describe("网易云 weapi 跨语言黄金向量（TS / Kotlin 逐字节对齐）", () => {
  it("中文、嵌套对象与特殊字符请求体与共享夹具一致", async () => {
    expect(vectors.vectors.length).toBeGreaterThanOrEqual(3);
    for (const vector of vectors.vectors) {
      const parsed: Record<string, unknown> = JSON.parse(vector.payloadJson);
      expect(JSON.stringify(parsed)).toBe(vector.payloadJson);
      expect(await aesCbcEncrypt(vector.payloadJson, PRESET_KEY, IV)).toBe(vector.firstLayerBase64);
      const payload = await weapiWithSecret(parsed, vector.secretKey);
      expect(payload.params).toBe(vector.paramsBase64);
      expect(payload.encSecKey).toBe(vector.encSecKeyHex);
    }
  });
});
