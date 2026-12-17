import { describe, expect, it } from "vitest";
import { normalizeAbi, pickApkIndex } from "./apk-select";

const VERSION = "1.2.2";

/** 组装某个变体的安装包文件名 */
const apk = (suffix: string): string => `SPlayer-Next-${VERSION}-${suffix}.apk`;

describe("normalizeAbi", () => {
  it("识别已知 ABI 并忽略大小写与空白", () => {
    expect(normalizeAbi("arm64-v8a")).toBe("arm64-v8a");
    expect(normalizeAbi(" ARM64-V8A ")).toBe("arm64-v8a");
    expect(normalizeAbi("armeabi-v7a")).toBe("armeabi-v7a");
    expect(normalizeAbi("x86_64")).toBe("x86_64");
  });

  it("未知 ABI 一律按通用包处理", () => {
    expect(normalizeAbi("riscv64")).toBe("universal");
    expect(normalizeAbi("")).toBe("universal");
  });
});

describe("pickApkIndex", () => {
  it("优先命中精确版本的分架构包", () => {
    const names = [apk("universal"), `SPlayer-Next-1.2.1-arm64-v8a.apk`, apk("arm64-v8a")];
    expect(pickApkIndex(names, VERSION, "arm64-v8a")).toBe(2);
  });

  it("没有精确命名时命中该架构的其它包", () => {
    const names = [apk("universal"), "SPlayer-Next-1.2.2-arm64-v8a-unsigned.apk"];
    expect(pickApkIndex(names, VERSION, "arm64-v8a")).toBe(1);
  });

  it("该架构缺失时回落到通用包", () => {
    const names = ["SPlayer-Next-1.2.2-x86_64.apk", apk("universal")];
    expect(pickApkIndex(names, VERSION, "arm64-v8a")).toBe(1);
  });

  it("未知 ABI 只认通用包", () => {
    const names = [apk("arm64-v8a"), apk("universal")];
    expect(pickApkIndex(names, VERSION, "riscv64")).toBe(1);
  });

  it("x86 不会被引到 x86_64 包上", () => {
    const names = ["SPlayer-Next-1.2.2-x86_64.apk"];
    expect(pickApkIndex(names, VERSION, "x86")).toBe(-1);
  });

  it("固定名称排在前面时仍优先选带版本号的分架构包", () => {
    for (const abi of ["arm64-v8a", "armeabi-v7a", "x86_64", "x86"]) {
      const names = [`SPlayer-Next-${abi}.apk`, apk(abi)];
      expect(pickApkIndex(names, VERSION, abi)).toBe(1);
    }
  });

  it("通用包和未知架构优先选带版本号的通用包", () => {
    const names = ["SPlayer-Next-universal.apk", apk("universal")];
    for (const abi of ["universal", "riscv64", "arm64-v8a"]) {
      expect(pickApkIndex(names, VERSION, abi)).toBe(1);
    }
  });

  it("没有带版本号的通用包时仍可使用固定名称", () => {
    expect(pickApkIndex(["SPlayer-Next-universal.apk"], VERSION, "riscv64")).toBe(0);
  });

  it("没有可用安装包时返回 -1", () => {
    expect(pickApkIndex(["checksums.txt"], VERSION, "arm64-v8a")).toBe(-1);
    expect(pickApkIndex([], VERSION, "arm64-v8a")).toBe(-1);
  });
});
