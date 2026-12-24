import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callStoreExtension: vi.fn(),
  request: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({ Capacitor: { convertFileSrc: vi.fn() } }));
vi.mock("../native", () => ({ subscribeNativeEvent: vi.fn(() => () => undefined) }));
vi.mock("../plugins/http", () => ({ httpPlugin: { request: mocks.request } }));
vi.mock("../plugins/store", () => ({ storePlugin: { addListener: vi.fn() } }));
vi.mock("../plugins/system", () => ({
  openExternalNative: vi.fn(),
  pickImageNative: vi.fn(),
}));
vi.mock("./file-transfer", () => ({ saveBlob: vi.fn() }));
vi.mock("./json-file", () => ({ removePath: vi.fn() }));
vi.mock("./native-extensions", () => ({ callStoreExtension: mocks.callStoreExtension }));
vi.mock("./paths", () => ({
  getAppPaths: vi.fn(async () => ({ data: "/data" })),
  joinUnder: (...parts: string[]) => parts.join("/"),
}));

import { createSystemApi } from "./system-api";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.callStoreExtension.mockResolvedValue({ ok: true, value: undefined });
});

describe("Android 系统适配器", () => {
  it("系统字体扩展缺失时返回空列表而不伪造字体", async () => {
    mocks.callStoreExtension.mockResolvedValue({ ok: false });
    const api = createSystemApi();

    await expect(api.listFonts()).resolves.toEqual([]);
    expect(mocks.callStoreExtension).toHaveBeenCalledWith("listFonts");
  });

  it("原生重新启动可用时不再走 WebView 重载回退", async () => {
    mocks.callStoreExtension.mockResolvedValue({ ok: true });
    const api = createSystemApi();

    await expect(api.relaunch()).resolves.toBeUndefined();
    expect(mocks.callStoreExtension).toHaveBeenCalledWith("relaunch");
  });

  it("桌面代理测试返回失败且不发起请求", async () => {
    const api = createSystemApi();
    await expect(api.testNetworkProxy()).resolves.toBe(false);
    expect(mocks.request).not.toHaveBeenCalled();
  });
});
