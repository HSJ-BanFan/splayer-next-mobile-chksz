import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { ErrorCode } from "@shared/types/errors";
import type { ScanProgress } from "@shared/types/library";

const mocks = vi.hoisted(() => ({
  addScanDir: vi.fn(),
  removeScanDir: vi.fn(),
  scan: vi.fn(),
  getTracks: vi.fn(),
  getScanDirs: vi.fn(),
  onScanProgress: vi.fn<(callback: (progress: ScanProgress) => void) => () => void>(() => () => {}),
}));

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  mocks.onScanProgress.mockReset().mockReturnValue(() => {});
  Object.assign(window, {
    api: {
      library: {
        addScanDir: mocks.addScanDir,
        removeScanDir: mocks.removeScanDir,
        scan: mocks.scan,
        getTracks: mocks.getTracks,
        getScanDirs: mocks.getScanDirs,
        getArtists: vi.fn(async () => ({ success: true, data: [] })),
        prefetchArtistAvatars: vi.fn(async () => ({ success: true, data: {} })),
        onScanProgress: mocks.onScanProgress,
      },
    },
  });
});

describe("扫描完成同步曲库", () => {
  it("扫描完成后刷新曲目并共享同一份进度监听", async () => {
    const handler = vi.fn<(progress: ScanProgress) => void>();
    mocks.onScanProgress.mockImplementation((callback) => {
      handler.mockImplementation(callback);
      return () => {};
    });
    mocks.scan.mockResolvedValue({ success: true });
    const track = { id: "1", title: "新曲目", source: "local", artists: [], duration: 1000 };
    mocks.getTracks.mockResolvedValue({ success: true, data: [track] });
    const { useLibraryStore } = await import("./library");
    const store = useLibraryStore();
    store.scanDirs = ["Music"];

    await store.startScan(true);
    handler({ phase: "done", total: 1, scanned: 1 });

    await vi.waitFor(() => expect(store.tracks).toEqual([track]));
    expect(store.scanning).toBe(false);
    expect(mocks.onScanProgress).toHaveBeenCalledTimes(1);

    const secondScan = store.startScan(true);
    expect(mocks.onScanProgress).toHaveBeenCalledTimes(1);
    await secondScan;
  });

  it("本轮无变更且曲库已同步时不重复读取曲目", async () => {
    const handler = vi.fn<(progress: ScanProgress) => void>();
    mocks.onScanProgress.mockImplementation((callback) => {
      handler.mockImplementation(callback);
      return () => {};
    });
    mocks.scan.mockResolvedValue({ success: true });
    const track = { id: "1", title: "曲目", source: "local", artists: [], duration: 1000 };
    mocks.getTracks.mockResolvedValue({ success: true, data: [track] });
    const { useLibraryStore } = await import("./library");
    const store = useLibraryStore();
    store.scanDirs = ["Music"];

    await store.startScan(true);
    handler({ phase: "done", total: 1, scanned: 1, hasChanges: true });
    await vi.waitFor(() => expect(mocks.getTracks).toHaveBeenCalledTimes(1));

    await store.startScan(true);
    handler({ phase: "done", total: 1, scanned: 1, hasChanges: false });
    await Promise.resolve();

    expect(mocks.getTracks).toHaveBeenCalledTimes(1);
  });
});

describe("曲库扫描目录", () => {
  it("添加成功时同步到本地列表且不触发移除", async () => {
    mocks.addScanDir.mockResolvedValue({ success: true, data: "C:/music" });
    const { useLibraryStore } = await import("./library");
    const store = useLibraryStore();
    const res = await store.addScanDir();
    expect(res.success).toBe(true);
    expect(store.scanDirs).toContain("C:/music");
    expect(mocks.removeScanDir).not.toHaveBeenCalled();
  });

  it("嵌套目录被主进程拒绝时列表不变且不调用移除", async () => {
    mocks.addScanDir.mockResolvedValue({
      success: false,
      error: ErrorCode.SCAN_DIR_NESTED,
    });
    const { useLibraryStore } = await import("./library");
    const store = useLibraryStore();
    store.scanDirs = ["C:/music"];
    const res = await store.addScanDir();
    expect(res.success).toBe(false);
    expect(res.error).toBe(ErrorCode.SCAN_DIR_NESTED);
    expect(store.scanDirs).toEqual(["C:/music"]);
    expect(mocks.removeScanDir).not.toHaveBeenCalled();
  });
});

describe("进入曲库页不重复扫描", () => {
  it("已有曲目时不动扫描", async () => {
    mocks.scan.mockResolvedValue({ success: true });
    const { useLibraryStore } = await import("./library");
    const store = useLibraryStore();
    store.tracks = [{ id: "a" }] as never;
    store.scanDirs = ["Music"];
    await store.ensureInitialScan();
    expect(mocks.scan).not.toHaveBeenCalled();
  });

  it("未配置目录时不动扫描", async () => {
    mocks.scan.mockResolvedValue({ success: true });
    const { useLibraryStore } = await import("./library");
    const store = useLibraryStore();
    await store.ensureInitialScan();
    expect(mocks.scan).not.toHaveBeenCalled();
  });

  it("空曲库自动全量扫描一次，再次进页不再扫描", async () => {
    mocks.scan.mockResolvedValue({ success: true });
    const { useLibraryStore } = await import("./library");
    const store = useLibraryStore();
    store.scanDirs = ["Music"];
    await store.ensureInitialScan();
    expect(mocks.scan).toHaveBeenCalledTimes(1);
    expect(mocks.scan).toHaveBeenCalledWith(false);
    await store.ensureInitialScan();
    expect(mocks.scan).toHaveBeenCalledTimes(1);
  });
});
