import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LyricLine } from "lyric-kit";

const mocks = vi.hoisted(() => ({
  can: vi.fn<(capability: string) => boolean>(),
  convertBatch: vi.fn(),
  transformLyricText: vi.fn(),
}));

vi.mock("@/platform/capabilities", () => ({ can: mocks.can }));
vi.mock("lyric-kit", () => ({ transformLyricText: mocks.transformLyricText }));

import { applyLyricCjkTransform } from "./cjkTransform";

const lines = [{ words: [{ text: "汉字" }] }] as unknown as LyricLine[];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("window", { api: { opencc: { convertBatch: mocks.convertBatch } } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("歌词简繁转换能力门禁", () => {
  it("平台不支持时跳过转换且不调用后端", async () => {
    mocks.can.mockReturnValue(false);

    await expect(applyLyricCjkTransform(lines, "s2t")).resolves.toBe(lines);

    expect(mocks.can).toHaveBeenCalledWith("opencc");
    expect(mocks.convertBatch).not.toHaveBeenCalled();
    expect(mocks.transformLyricText).not.toHaveBeenCalled();
  });

  it("平台支持时按模式调用批量转换", async () => {
    mocks.can.mockReturnValue(true);
    mocks.convertBatch.mockResolvedValue(["漢字"]);
    mocks.transformLyricText.mockImplementation(
      async (_source: LyricLine[], convert: (texts: string[]) => Promise<string[]>) =>
        convert(["汉字"]),
    );

    await expect(applyLyricCjkTransform(lines, "s2t")).resolves.toEqual(["漢字"]);

    expect(mocks.convertBatch).toHaveBeenCalledWith(["汉字"], "s2t");
  });
});
