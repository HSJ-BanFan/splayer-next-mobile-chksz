import { describe, expect, it } from "vitest";
import { createOpenccApi } from "./lyrics";

describe("Android OpenCC 适配器", () => {
  it("未实现转换时明确拒绝而不返回伪成功", async () => {
    const api = createOpenccApi();

    await expect(api.convert("汉字", "s2t")).rejects.toThrow("未实现 OpenCC");
    await expect(api.convertBatch(["汉字"], "s2t")).rejects.toThrow("未实现 OpenCC");
  });
});
