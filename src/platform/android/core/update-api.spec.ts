import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateEvent } from "@shared/types/update";
import type { NativeUpdateSnapshot } from "./update-native";

const mocks = vi.hoisted(() => ({
  detail: vi.fn(),
  atomRequest: vi.fn(),
  openExternal: vi.fn(),
  config: vi.fn(),
  getAbi: vi.fn(),
  getState: vi.fn(),
  startDownload: vi.fn(),
  install: vi.fn(),
  consumeOpenRequest: vi.fn(),
  progress: vi.fn(),
  openProgress: vi.fn(),
}));

vi.mock("@/apis/github", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/apis/github")>();
  return { ...actual, getLatestReleaseDetail: mocks.detail };
});
vi.mock("../plugins/http", () => ({ httpPlugin: { request: mocks.atomRequest } }));
vi.mock("@/utils/url", () => ({ openExternal: mocks.openExternal }));
vi.mock("./settings-store", () => ({ getConfigValue: mocks.config }));
vi.mock("./update-native", () => ({
  updatePlugin: {
    getAbi: mocks.getAbi,
    getState: mocks.getState,
    startDownload: mocks.startDownload,
    install: mocks.install,
    consumeOpenRequest: mocks.consumeOpenRequest,
    addListener: vi.fn(async () => ({ remove: vi.fn() })),
  },
  onUpdateProgress: (handler: typeof mocks.progress) => {
    mocks.progress = handler;
    return vi.fn();
  },
  onUpdateOpenProgress: (handler: typeof mocks.openProgress) => {
    mocks.openProgress = handler;
    return vi.fn();
  },
}));

/** 仓库地址与版本号都来自构建期注入，断言跟着注入值走 */
const REPO_URL = __APP_REPO_URL__;
/** 比当前版本高一档的版本号，避免版本号变动后断言失效 */
const NEWER_VERSION = `${__APP_VERSION__}.1`;
const RELEASE_URL = `${REPO_URL}/releases/tag/v${NEWER_VERSION}`;
const ASSET_URL = `${REPO_URL}/releases/download/v${NEWER_VERSION}/SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`;
const ASSET_SIZE = 12_345_678;
const ASSET_SHA256 = "a".repeat(64);
const ASSET_DIGEST = `sha256:${ASSET_SHA256}`;

/** 发布响应，默认带一个当前 ABI 的安装包 */
const release = (assets: { name: string; url: string; size: number; digest?: string }[] = []) => ({
  version: NEWER_VERSION,
  url: RELEASE_URL,
  notes: "## 中文",
  publishedAt: "2026-12-12T07:10:18Z",
  assets: assets.map((asset) => ({ digest: ASSET_DIGEST, ...asset })),
});

/** 原生下载快照 */
const snapshot = (patch: Partial<NativeUpdateSnapshot> = {}): NativeUpdateSnapshot => ({
  phase: "idle",
  percent: 0,
  bytes: 0,
  total: 0,
  fileName: "",
  filePath: "",
  error: null,
  ...patch,
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.config.mockImplementation((key: string) => {
    if (key === "update.channel") return "stable";
    if (key === "update.mirrors") return [];
    if (key === "update.useMirror") return false;
    return undefined;
  });
  mocks.getAbi.mockResolvedValue({ abi: "arm64-v8a" });
  mocks.atomRequest.mockResolvedValue({
    status: 404,
    headers: {},
    body: "",
    savedPath: null,
    finalUrl: "",
  });
  mocks.getState.mockResolvedValue(snapshot());
  mocks.consumeOpenRequest.mockResolvedValue({ open: false });
  mocks.startDownload.mockResolvedValue(undefined);
  mocks.install.mockResolvedValue({ ok: true, error: null });
});

/** 建好实例并收集推送事件 */
const setup = async () => {
  const { createUpdateApi } = await import("./update-api");
  const api = createUpdateApi();
  const events: UpdateEvent[] = [];
  api.onEvent((event) => events.push(event));
  return { api, events };
};

describe("Android 更新检查", () => {
  it("Atom 源可用时绕过 GitHub API 限流并合成附件地址", async () => {
    mocks.atomRequest.mockResolvedValue({
      status: 200,
      headers: {},
      body: `<feed><entry><updated>2026-12-12T07:10:18Z</updated><link rel="alternate" type="text/html" href="${RELEASE_URL}"/><content type="html">&lt;h2&gt;中文&lt;/h2&gt;</content></entry></feed>`,
      savedPath: null,
      finalUrl: "",
    });
    const { api, events } = await setup();
    const state = await api.check(false);

    expect(mocks.detail).not.toHaveBeenCalled();
    expect(mocks.atomRequest).toHaveBeenCalledWith(
      expect.objectContaining({ url: `${REPO_URL}/releases.atom` }),
    );
    expect(state.phase).toBe("available");
    expect(state.meta).toMatchObject({
      version: NEWER_VERSION,
      releaseNotes: "<h2>中文</h2>",
      releaseDate: "2026-12-12T07:10:18Z",
      size: 0,
    });
    expect(events.at(-1)?.notification).toBe("available");
  });

  it("Atom 源失败时回退 GitHub API", async () => {
    mocks.atomRequest.mockRejectedValue(new Error("network"));
    mocks.detail.mockResolvedValue(
      release([
        { name: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`, url: ASSET_URL, size: ASSET_SIZE },
      ]),
    );
    const { api } = await setup();
    const state = await api.check(false);

    expect(state.phase).toBe("available");
    expect(mocks.detail).toHaveBeenCalledOnce();
  });

  it("有新版时推送 available，带上说明、发布页与所选安装包大小", async () => {
    mocks.detail.mockResolvedValue(
      release([
        { name: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`, url: ASSET_URL, size: ASSET_SIZE },
      ]),
    );
    const { api, events } = await setup();
    const state = await api.check(false);

    expect(state.phase).toBe("available");
    expect(state.mode).toBe("inApp");
    expect(state.meta).toEqual({
      version: NEWER_VERSION,
      releaseNotes: "## 中文",
      releaseDate: "2026-12-12T07:10:18Z",
      size: ASSET_SIZE,
      releaseUrl: RELEASE_URL,
      htmlUrl: RELEASE_URL,
    });
    expect(events.map((event) => event.notification)).toEqual([undefined, "available"]);
    expect(events.every((event) => !event.manual)).toBe(true);
  });

  it("已是最新时推送 upToDate 且不带 meta", async () => {
    mocks.detail.mockResolvedValue({ ...release(), version: __APP_VERSION__ });
    const { api, events } = await setup();
    const state = await api.check(false);

    expect(state.phase).toBe("upToDate");
    expect(state.meta).toBeNull();
    expect(events.map((event) => event.notification)).toEqual([undefined, "upToDate"]);
  });

  it("请求失败时推送 error 并清空 meta", async () => {
    mocks.detail.mockResolvedValue(null);
    const { api, events } = await setup();
    const state = await api.check(false);

    expect(state.phase).toBe("error");
    expect(state.meta).toBeNull();
    expect(state.error?.source).toBe("check");
    expect(events.map((event) => event.notification)).toEqual([undefined, "error"]);
  });

  it("手动检查把 manual 透传给提示层", async () => {
    mocks.detail.mockResolvedValue({ ...release(), version: __APP_VERSION__ });
    const { api, events } = await setup();
    await api.check(true);

    expect(events[1].manual).toBe(true);
  });

  it("打开下载页优先用发布页地址，缺 meta 时回落到 releases 列表", async () => {
    mocks.detail.mockResolvedValue(release());
    const { api } = await setup();
    await api.openDownloadPage();
    expect(mocks.openExternal).toHaveBeenLastCalledWith(`${REPO_URL}/releases`);

    await api.check(false);
    await api.openDownloadPage();
    expect(mocks.openExternal).toHaveBeenLastCalledWith(RELEASE_URL);
  });
});

describe("Android 应用内下载", () => {
  it("加速地址在前，原始附件地址兜底，并带上文件名与预期大小", async () => {
    mocks.config.mockImplementation((key: string) => {
      if (key === "update.channel") return "stable";
      if (key === "update.mirrors") return ["https://ghfast.top", "ghfast.top"];
      if (key === "update.useMirror") return true;
      return undefined;
    });
    mocks.detail.mockResolvedValue(
      release([
        { name: `SPlayer-Next-${NEWER_VERSION}-universal.apk`, url: "u1", size: 1 },
        { name: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`, url: ASSET_URL, size: ASSET_SIZE },
      ]),
    );
    const { api } = await setup();

    await api.download();

    expect(mocks.startDownload).toHaveBeenCalledWith({
      urls: [`https://ghfast.top/${ASSET_URL}`, ASSET_URL],
      fileName: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`,
      expectedSize: ASSET_SIZE,
      sha256: ASSET_SHA256,
    });
    await expect(api.getState()).resolves.toMatchObject({
      phase: "downloading",
      percent: 0,
      total: ASSET_SIZE,
    });
  });

  it("未开启加速下载时只走原始地址，即使已经配置镜像", async () => {
    mocks.config.mockImplementation((key: string) => {
      if (key === "update.channel") return "stable";
      if (key === "update.mirrors") return ["https://ghfast.top"];
      if (key === "update.useMirror") return false;
      return undefined;
    });
    mocks.detail.mockResolvedValue(
      release([
        { name: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`, url: ASSET_URL, size: ASSET_SIZE },
      ]),
    );
    const { api } = await setup();

    await api.download();

    expect(mocks.startDownload).toHaveBeenCalledWith({
      urls: [ASSET_URL],
      fileName: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`,
      expectedSize: ASSET_SIZE,
      sha256: ASSET_SHA256,
    });

    await api.check(false);
    expect(mocks.detail).toHaveBeenLastCalledWith(REPO_URL, []);
  });

  it("Atom 源命中新版时从 SHA256SUMS.txt 补齐摘要后再发起原生下载", async () => {
    const fileName = `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`;
    const sumsHash = "F".repeat(64);
    mocks.atomRequest.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith("/releases.atom")) {
        return {
          status: 200,
          headers: {},
          body: `<feed><entry><updated>2026-12-12T07:10:18Z</updated><link rel="alternate" type="text/html" href="${RELEASE_URL}"/><content type="html">notes</content></entry></feed>`,
          savedPath: null,
          finalUrl: url,
        };
      }
      if (url.endsWith("/SHA256SUMS.txt")) {
        return {
          status: 200,
          headers: {},
          body: `${sumsHash}  ${fileName}\n`,
          savedPath: null,
          finalUrl: url,
        };
      }
      return { status: 404, headers: {}, body: "", savedPath: null, finalUrl: url };
    });
    const { api } = await setup();
    await api.check(false);
    await api.download();

    expect(mocks.startDownload).toHaveBeenCalledWith({
      urls: [ASSET_URL],
      fileName,
      expectedSize: 0,
      sha256: sumsHash.toLowerCase(),
    });
  });

  it("缺失有效 SHA-256 摘要且 SHA256SUMS.txt 不可用时拒绝下载", async () => {
    mocks.detail.mockResolvedValue(
      release([
        {
          name: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`,
          url: ASSET_URL,
          size: ASSET_SIZE,
          digest: "",
        },
      ]),
    );
    const { api, events } = await setup();
    const state = await api.download();

    expect(state.phase).toBe("error");
    expect(state.error?.message).toContain("SHA-256");
    expect(mocks.startDownload).not.toHaveBeenCalled();
    expect(events.at(-1)?.notification).toBe("error");
  });

  it("下载地址不是 HTTPS 时拒绝下载", async () => {
    mocks.detail.mockResolvedValue(
      release([
        {
          name: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`,
          url: `http://example.com/SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`,
          size: ASSET_SIZE,
          digest: ASSET_DIGEST,
        },
      ]),
    );
    const { api } = await setup();
    const state = await api.download();

    expect(state.phase).toBe("error");
    expect(state.error?.message).toContain("HTTPS");
    expect(mocks.startDownload).not.toHaveBeenCalled();
  });

  it("发布页没有匹配安装包时不发起下载", async () => {
    mocks.detail.mockResolvedValue(release([{ name: "notes.txt", url: "u", size: 1 }]));
    const { api, events } = await setup();
    const state = await api.download();

    expect(state.phase).toBe("error");
    expect(state.error?.source).toBe("download");
    expect(mocks.startDownload).not.toHaveBeenCalled();
    expect(events.at(-1)?.notification).toBe("error");
  });

  it("原生启动失败时把异常转成下载错误", async () => {
    mocks.detail.mockResolvedValue(
      release([
        { name: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`, url: ASSET_URL, size: ASSET_SIZE },
      ]),
    );
    mocks.startDownload.mockRejectedValue(new Error("no network"));
    const { api } = await setup();
    const state = await api.download();

    expect(state.phase).toBe("error");
    expect(state.error).toEqual({ source: "download", message: "no network" });
  });

  it("原生进度事件更新百分比与字节数，完成后推送 downloaded", async () => {
    mocks.detail.mockResolvedValue(
      release([
        { name: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`, url: ASSET_URL, size: ASSET_SIZE },
      ]),
    );
    const { api, events } = await setup();
    await api.check(false);

    mocks.progress(
      snapshot({
        phase: "downloading",
        percent: 42.4,
        bytes: 5_000_000,
        total: ASSET_SIZE,
        fileName: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`,
      }),
    );
    const running = await api.getState();
    expect(running).toMatchObject({ phase: "downloading", percent: 42, bytes: 5_000_000 });
    expect(running.total).toBe(ASSET_SIZE);

    mocks.progress(
      snapshot({
        phase: "downloaded",
        percent: 100,
        bytes: ASSET_SIZE,
        total: ASSET_SIZE,
        fileName: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`,
      }),
    );
    await expect(api.getState()).resolves.toMatchObject({ phase: "downloaded", percent: 100 });
    expect(events.at(-1)?.notification).toBe("downloaded");
  });

  it("已下载状态不依赖发布说明也能还原版本号", async () => {
    mocks.getState.mockResolvedValue(
      snapshot({
        phase: "downloaded",
        percent: 100,
        total: ASSET_SIZE,
        fileName: `SPlayer-Next-${NEWER_VERSION}-universal.apk`,
      }),
    );
    const { api } = await setup();
    await vi.waitFor(async () => {
      await expect(api.getState()).resolves.toMatchObject({ phase: "downloaded" });
    });

    const state = await api.getState();
    expect(state.meta?.version).toBe(NEWER_VERSION);
    expect(state.total).toBe(ASSET_SIZE);
  });
});

describe("Android 安装与进度窗口入口", () => {
  it("用户点通知进来时要求界面打开进度窗口", async () => {
    mocks.consumeOpenRequest.mockResolvedValue({ open: true });
    mocks.getState.mockResolvedValue(
      snapshot({
        phase: "downloading",
        percent: 20,
        fileName: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`,
      }),
    );
    const { events } = await setup();

    await vi.waitFor(() => expect(events.some((event) => event.openProgress)).toBe(true));
  });

  it("原生 openProgress 事件同步快照后再要求打开窗口", async () => {
    const { events } = await setup();
    mocks.getState.mockResolvedValue(
      snapshot({
        phase: "downloaded",
        percent: 100,
        fileName: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`,
      }),
    );

    mocks.openProgress();
    await vi.waitFor(() => expect(events.some((event) => event.openProgress)).toBe(true));
    expect(events.at(-1)?.state.phase).toBe("downloaded");
  });

  it("安装成功切到 installing，失败保留安装包并标记 install", async () => {
    mocks.detail.mockResolvedValue(
      release([
        { name: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`, url: ASSET_URL, size: ASSET_SIZE },
      ]),
    );
    const { api } = await setup();
    await api.check(false);

    const ok = await api.install();
    expect(mocks.install).toHaveBeenCalledOnce();
    expect(ok.phase).toBe("installing");
    expect(ok.error).toBeNull();

    mocks.install.mockResolvedValue({ ok: false, error: "no permission" });
    const failed = await api.install();
    expect(failed.phase).toBe("downloaded");
    expect(failed.error).toEqual({ source: "install", message: "no permission" });
    expect(failed.meta?.version).toBe(NEWER_VERSION);
  });

  it("原生回到 idle 时清空旧版本信息，不残留已下载更新", async () => {
    mocks.getState.mockResolvedValue(
      snapshot({
        phase: "downloaded",
        percent: 100,
        total: ASSET_SIZE,
        fileName: `SPlayer-Next-${NEWER_VERSION}-arm64-v8a.apk`,
      }),
    );
    const { api } = await setup();
    await vi.waitFor(async () => {
      await expect(api.getState()).resolves.toMatchObject({
        phase: "downloaded",
        meta: expect.objectContaining({ version: NEWER_VERSION }),
      });
    });

    mocks.progress(snapshot({ phase: "idle" }));
    const state = await api.getState();
    expect(state.phase).toBe("idle");
    expect(state.meta).toBeNull();
  });
});
