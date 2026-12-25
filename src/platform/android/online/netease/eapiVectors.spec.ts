import { describe, expect, it } from "vitest";
import vectors from "@shared/fixtures/netease-eapi-vectors.json";
import { md5Hex } from "../crypto/md5";
import { eapi, eapiResDecrypt } from "./crypto";

describe("网易云 eapi 跨语言黄金向量（TS / Kotlin 逐字节对齐）", () => {
  it("eapi 加密结果与共享夹具及 Kotlin 端逐字节一致", async () => {
    for (const vector of vectors.encryptVectors) {
      expect(JSON.stringify(vector.payload)).toBe(vector.text);
      expect(md5Hex(`nobody${vector.uri}use${vector.text}md5forencrypt`)).toBe(vector.digest);
      const { params } = await eapi(vector.uri, vector.payload);
      expect(params).toBe(vector.encryptedHex);
    }
  });

  it("eapiResDecrypt 对明文与 gzip 压缩响应均能逐字节还原", async () => {
    for (const vector of vectors.decryptVectors) {
      const decrypted = await eapiResDecrypt(vector.encryptedHex, vector.aeapi);
      expect(decrypted).toEqual(vector.expectedJson);
    }
  });
});
