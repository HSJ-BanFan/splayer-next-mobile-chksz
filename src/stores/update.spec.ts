import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { flushPromises } from "@vue/test-utils";
import type { UpdateEvent, UpdateState } from "@shared/types/update";

const mocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ toast: mocks }));
vi.mock("@/i18n", () => ({ default: { global: { t: (key: string) => key } } }));

const settings = vi.hoisted(() => ({
  system: { update: { ignoredVersion: "", autoCheck: true } },
  setSystem: vi.fn(),
  ensureSystemLoaded: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/stores/settings", () => ({ useSettingsStore: () => settings }));

const initial: UpdateState = {
  revision: 1,
  channel: "stable",
  phase: "idle",
  mode: "inApp",
  meta: null,
  percent: 0,
  bytes: 0,
  total: 0,
  error: null,
};
const meta = {
  version: "2.0.0",
  releaseNotes: "",
  releaseDate: "",
  size: 1024,
  releaseUrl: "https://github.com/SPlayer-Dev/SPlayer-Next/releases/tag/v2.0.0",
};
let event!: (event: UpdateEvent) => void;
let api: {
  getState: ReturnType<typeof vi.fn>;
  check: ReturnType<typeof vi.fn>;
  download: ReturnType<typeof vi.fn>;
  install: ReturnType<typeof vi.fn>;
  openDownloadPage: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  settings.system.update.ignoredVersion = "";
  settings.system.update.autoCheck = true;
  setActivePinia(createPinia());
  api = {
    getState: vi.fn().mockResolvedValue(initial),
    check: vi.fn().mockResolvedValue(initial),
    download: vi.fn().mockResolvedValue(initial),
    install: vi.fn().mockResolvedValue(initial),
    openDownloadPage: vi.fn(),
  };
  Object.assign(window, {
    api: {
      update: {
        ...api,
        onEvent: (callback: typeof event) => {
          event = callback;
          return vi.fn();
        },
      },
    },
  });
});

describe("更新快照与用户入口", () => {
  it("点下载先打开进度窗口，原生没接下时再收起", async () => {
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();
    event({
      state: { ...initial, revision: 2, phase: "available", meta },
      notification: "available",
    });

    api.download.mockResolvedValue({ ...initial, revision: 2, phase: "available", meta });
    store.startDownload();
    expect(store.progressOpen).toBe(true);
    expect(store.phase).toBe("available");
    await flushPromises();
    expect(store.phase).toBe("available");
    expect(store.progressOpen).toBe(false);
  });

  it("原生接受下载后保持进度窗口打开", async () => {
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();
    event({
      state: { ...initial, revision: 2, phase: "available", meta },
      notification: "available",
    });

    api.download.mockResolvedValue({
      ...initial,
      revision: 3,
      phase: "downloading",
      meta,
      total: 1024,
    });
    store.startDownload();
    await flushPromises();

    expect(store.progressOpen).toBe(true);
    expect(store.visible).toBe(true);
    expect(store.phase).toBe("downloading");
    expect(store.downloadIconVisible).toBe(true);
  });

  it("窗口恢复已下载快照，直接回到进度窗口且不重新检查", async () => {
    api.getState.mockResolvedValue({ ...initial, phase: "downloaded", percent: 100, meta });
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();

    expect(api.check).not.toHaveBeenCalled();
    expect(store.progressOpen).toBe(true);
    expect(store.downloadIconVisible).toBe(true);
    store.checkManually();
    expect(store.phase).toBe("downloaded");
  });

  it("关闭进度窗口不打断下载，图标仍然可见", async () => {
    api.getState.mockResolvedValue({ ...initial, phase: "downloading", percent: 30, meta });
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();

    store.closeDialog();
    expect(store.progressOpen).toBe(false);
    expect(store.visible).toBe(false);
    expect(store.downloadIconVisible).toBe(true);

    store.openProgress();
    expect(store.progressOpen).toBe(true);
  });

  it("下载完成时窗口已关闭则弹出安装提示", async () => {
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();

    event({
      state: { ...initial, revision: 3, phase: "downloaded", percent: 100, meta },
      notification: "downloaded",
    });

    expect(mocks.success).toHaveBeenCalledWith("update.readyToast");
    expect(store.progressOpen).toBe(false);
    expect(store.downloadIconVisible).toBe(true);
  });

  it("原生要求打开进度窗口时直接展开", async () => {
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();

    event({ state: { ...initial, revision: 2, phase: "downloading", meta }, openProgress: true });
    expect(store.progressOpen).toBe(true);
  });

  it("迟到快照不能覆盖新事件，通道切换清除旧弹窗", async () => {
    let finish!: (state: UpdateState) => void;
    api.getState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    event({
      state: { ...initial, revision: 5, phase: "available", meta },
      notification: "available",
    });
    finish({ ...initial, revision: 2 });
    await flushPromises();
    expect(store.phase).toBe("available");
    expect(api.check).not.toHaveBeenCalled();
    event({ state: { ...initial, revision: 6, channel: "beta", phase: "cancelling" } });
    expect(store.meta).toBeNull();
    expect(store.hasUpdate).toBe(false);
    expect(store.dialogOpen).toBe(false);
    expect(store.progressOpen).toBe(false);
  });

  it("安装失败的有效包仍可在进度窗口重试", async () => {
    api.getState.mockResolvedValue({
      ...initial,
      phase: "error",
      meta,
      error: { source: "install", message: "failed" },
    });
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();
    expect(store.errorMessage).toBe("failed");
    store.checkManually();
    expect(store.dialogOpen).toBe(true);
    expect(api.check).not.toHaveBeenCalled();
    store.install();
    expect(api.install).toHaveBeenCalledOnce();
  });

  it("下载失败时统一入口打开进度窗口就地重试", async () => {
    api.getState.mockResolvedValue({
      ...initial,
      phase: "error",
      meta,
      error: { source: "download", message: "removed" },
    });
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();
    expect(store.progressOpen).toBe(true);
    store.closeProgress();

    store.checkManually();
    expect(store.progressOpen).toBe(true);
    expect(store.dialogOpen).toBe(false);
    expect(api.check).not.toHaveBeenCalled();
    expect(api.download).not.toHaveBeenCalled();
  });

  it("商店版统一入口直接打开商店", async () => {
    api.getState.mockResolvedValue({ ...initial, mode: "store" });
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();
    api.check.mockClear();
    store.checkManually();
    expect(api.openDownloadPage).toHaveBeenCalledOnce();
    expect(api.check).not.toHaveBeenCalled();
  });

  it("点忽略写入配置并关闭弹窗", async () => {
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();
    event({
      state: { ...initial, revision: 2, phase: "available", meta },
      notification: "available",
    });

    store.ignore();
    expect(settings.setSystem).toHaveBeenCalledWith("update.ignoredVersion", "2.0.0");
    expect(store.dialogOpen).toBe(false);
  });

  it("静默检查跳过已忽略的版本", async () => {
    settings.system.update.ignoredVersion = "2.0.0";
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();
    expect(settings.ensureSystemLoaded).toHaveBeenCalledOnce();

    event({
      state: { ...initial, revision: 2, phase: "available", meta },
      notification: "available",
    });
    expect(store.dialogOpen).toBe(false);
  });

  it("手动检查不受忽略记录影响", async () => {
    settings.system.update.ignoredVersion = "2.0.0";
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();

    event({
      state: { ...initial, revision: 2, phase: "available", meta },
      notification: "available",
      manual: true,
    });
    expect(store.dialogOpen).toBe(true);
  });

  it("更高版本无视忽略记录", async () => {
    settings.system.update.ignoredVersion = "2.0.0";
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();

    event({
      state: { ...initial, revision: 2, phase: "available", meta: { ...meta, version: "2.1.0" } },
      notification: "available",
    });
    expect(store.dialogOpen).toBe(true);
  });

  it("关闭自动检查后启动不检查，手动检查仍然可用", async () => {
    settings.system.update.autoCheck = false;
    api.check.mockResolvedValue({ ...initial, revision: 2, phase: "upToDate" });
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();

    expect(api.check).not.toHaveBeenCalled();
    store.checkManually();
    expect(api.check).toHaveBeenCalledWith(true);
    await flushPromises();
    expect(store.phase).toBe("upToDate");
  });

  it("回到前台且超过节流间隔时重新静默检查", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    api.check.mockResolvedValue({ ...initial, revision: 2, phase: "upToDate" });
    const { useUpdateStore } = await import("./update");
    const store = useUpdateStore();
    await flushPromises();
    expect(api.check).toHaveBeenCalledTimes(1);
    api.check.mockClear();

    now.mockReturnValue(1_000_000 + 60_000);
    store.checkOnResume();
    await flushPromises();
    expect(api.check).not.toHaveBeenCalled();

    now.mockReturnValue(1_000_000 + 11 * 60 * 1000);
    store.checkOnResume();
    await flushPromises();
    expect(api.check).toHaveBeenCalledWith(false);
    now.mockRestore();
  });
});
