import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadRequest, DownloadTask } from "@shared/types/download";
import type { Track } from "@shared/types/player";

/** 存储与配置的可变模拟状态 */
const state = vi.hoisted(() => {
  const files = new Map<string, string>();
  const config: Record<string, unknown> = {};
  const externalKey = (dir: string, relativePath: string): string => `${dir}|${relativePath}`;
  const storePlugin = {
    exists: vi.fn(async ({ path }: { path: string }) => ({ exists: files.has(path) })),
    remove: vi.fn(async ({ path }: { path: string }) => {
      files.delete(path);
      return true;
    }),
    writeText: vi.fn(async ({ path, text }: { path: string; text: string }) => {
      files.set(path, text);
      return { ok: true };
    }),
  };
  const httpPlugin = {
    request: vi.fn(async (options: { saveTo?: { filename?: string; suffix?: string } }) => ({
      status: 200,
      savedPath: `/data/cache/staged-${options.saveTo?.filename ?? "audio"}`,
      body: "",
      finalUrl: "",
    })),
  };
  return { files, config, externalKey, storePlugin, httpPlugin };
});

vi.mock("../core/settings-store", () => ({
  getConfigValue: (key: string) => state.config[key],
  setConfigValue: (key: string, value: unknown) => {
    if (value === null || value === undefined) delete state.config[key];
    else state.config[key] = value;
  },
}));

vi.mock("../core/storage-dir", () => ({
  DEFAULT_DOWNLOAD_ROOT: "mediastore:Music",
  isTreeUri: (dir: string) => dir.startsWith("content://"),
  isMediaStoreRoot: (dir: string) => dir.startsWith("mediastore:"),
  ensureStorageAccess: async () => true,
  pickStorageDirectory: async () => ({ canceled: true }),
  resolveStorageEntry: async (dir: string, relativePath: string) => {
    const content = state.files.get(state.externalKey(dir, relativePath));
    if (content === undefined) return null;
    return {
      uri: `${dir}/document/${encodeURIComponent(relativePath)}`,
      name: relativePath.split("/").pop() ?? relativePath,
      relativePath,
      isDirectory: false,
      size: content.length,
      modifiedAt: 1,
    };
  },
  removeStorageEntry: async (dir: string, relativePath: string) => {
    const existed = state.files.delete(state.externalKey(dir, relativePath));
    return existed;
  },
  copyFileToStorage: async (dir: string, relativePath: string, stagedPath: string) => {
    state.files.set(state.externalKey(dir, relativePath), `audio:${stagedPath}`);
  },
  writeStorageText: async (dir: string, relativePath: string, text: string) => {
    state.files.set(state.externalKey(dir, relativePath), text);
  },
}));

vi.mock("../plugins/store", () => ({ storePlugin: state.storePlugin }));
vi.mock("../plugins/http", () => ({ httpPlugin: state.httpPlugin }));
vi.mock("./dataStore", () => ({
  dataFilePath: async (name: string) => `/data/user/0/com.splayer/files/${name}`,
  readDataJson: async () => null,
  writeDataJson: async () => undefined,
  renderablePath: (path: string) => path,
}));

const { createDownloadApi } = await import("./downloadsApi");

const api = createDownloadApi();
const MEDIA_DIR = "mediastore:Music";
const SAF_DIR = "content://com.android.externalstorage.documents/tree/primary%3AMusic";
let sequence = 0;

type RequestOverrides = Partial<Omit<DownloadRequest, "track" | "tagOptions">> & {
  track?: Partial<Track>;
  tagOptions?: Partial<DownloadRequest["tagOptions"]>;
};

/**
 * 构造下载请求
 * @param overrides - 需要覆盖的字段
 * @returns 完整下载请求
 */
const makeRequest = (overrides: RequestOverrides = {}): DownloadRequest => {
  const taskId = `exec-task-${++sequence}`;
  const { track, tagOptions, ...rest } = overrides;
  return {
    taskId,
    track: {
      id: `track-${taskId}`,
      source: "netease",
      title: "七里香",
      artists: [{ name: "周杰伦" }],
      album: { name: "七里香", artist: "周杰伦" },
      duration: 299_000,
      ...track,
    },
    qualityLevel: "lossless",
    url: "https://example.com/song.flac",
    declaredFormat: "flac",
    tagOptions: {
      embedCover: false,
      embedMeta: false,
      embedLyric: false,
      writeLrc: false,
      saveTtml: false,
      ...tagOptions,
    },
    usePlaybackForDownload: false,
    lyricFileFormat: "lrc",
    ...rest,
  };
};

/**
 * 入队并等待任务结束
 * @param req - 下载请求
 * @returns 结束状态的任务
 */
const runToEnd = async (req: DownloadRequest): Promise<DownloadTask> => {
  let settle!: (task: DownloadTask) => void;
  const completed = new Promise<DownloadTask>((resolve) => {
    settle = resolve;
  });
  const off = api.onState((task) => {
    if (task.taskId !== req.taskId) return;
    if (task.status === "done" || task.status === "failed" || task.status === "canceled") {
      off();
      settle(task);
    }
  });
  try {
    expect(await api.start(req)).toEqual({ ok: true });
    return await completed;
  } finally {
    off();
  }
};

beforeEach(() => {
  sequence += 1000;
  state.files.clear();
  for (const key of Object.keys(state.config)) delete state.config[key];
  state.config["download.dir"] = MEDIA_DIR;
  state.storePlugin.exists.mockClear();
  state.storePlugin.remove.mockClear();
  state.storePlugin.writeText.mockClear();
  state.httpPlugin.request.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("下载智能分类配置", () => {
  it("未配置分类时直接落在根目录", async () => {
    const task = await runToEnd(makeRequest());

    expect(task.status).toBe("done");
    expect(task.filePath).toBe(`tree:${MEDIA_DIR}|周杰伦 - 七里香.flac`);
    expect(state.files.has(`${MEDIA_DIR}|周杰伦 - 七里香.flac`)).toBe(true);
  });

  it.each([
    ["artist", "周杰伦/周杰伦 - 七里香.flac"],
    ["artist-album", "周杰伦/七里香/周杰伦 - 七里香.flac"],
  ])("folderScheme=%s 时按歌手与专辑分类", async (scheme, expectedRelative) => {
    state.config["download.folderScheme"] = scheme;

    const task = await runToEnd(makeRequest());

    expect(task.status).toBe("done");
    expect(task.filePath).toBe(`tree:${MEDIA_DIR}|${expectedRelative}`);
    expect(state.files.has(`${MEDIA_DIR}|${expectedRelative}`)).toBe(true);
  });
});

describe("歌词与 TTML 落盘", () => {
  it("保存 TTML 时同时写出 .ttml 与 .lrc，删除任务同步清理", async () => {
    state.config["download.dir"] = SAF_DIR;
    const req = makeRequest({
      tagOptions: { writeLrc: true, saveTtml: true },
      lyricText: "[00:00.00]窗外的麻雀",
      ttmlText: '<tt xmlns="http://www.w3.org/ns/ttml"><body /></tt>',
    });

    const task = await runToEnd(req);

    expect(task.status).toBe("done");
    expect(state.httpPlugin.request).toHaveBeenCalledWith(
      expect.objectContaining({
        saveTo: { filename: "周杰伦 - 七里香.flac", suffix: "" },
      }),
    );
    const audioRelative = "周杰伦 - 七里香.flac";
    expect(task.filePath).toBe(`tree:${SAF_DIR}|${audioRelative}`);
    expect(state.files.get(`${SAF_DIR}|${audioRelative}`)).toMatch(/^audio:/);
    expect(state.files.get(`${SAF_DIR}|周杰伦 - 七里香.lrc`)).toBe(req.lyricText);
    expect(state.files.get(`${SAF_DIR}|周杰伦 - 七里香.ttml`)).toBe(req.ttmlText);

    await api.remove(req.taskId);

    expect(state.files.has(`${SAF_DIR}|${audioRelative}`)).toBe(false);
    expect(state.files.has(`${SAF_DIR}|周杰伦 - 七里香.lrc`)).toBe(false);
    expect(state.files.has(`${SAF_DIR}|周杰伦 - 七里香.ttml`)).toBe(false);
  });

  it("仅开启写 LRC 时不生成 TTML，关闭写 LRC 时普通路径没有歌词文件", async () => {
    const withLrc = makeRequest({
      tagOptions: { writeLrc: true },
      lyricText: "[00:00.00]第一首",
      ttmlText: "<tt>旧 TTML</tt>",
    });
    const lrcTask = await runToEnd(withLrc);

    expect(lrcTask.status).toBe("done");
    expect(state.files.get(`${MEDIA_DIR}|周杰伦 - 七里香.lrc`)).toBe(withLrc.lyricText);
    expect(state.files.has(`${MEDIA_DIR}|周杰伦 - 七里香.ttml`)).toBe(false);
    await api.remove(withLrc.taskId);

    const plain = makeRequest({
      url: "https://example.com/plain.mp3",
      declaredFormat: "mp3",
      tagOptions: { saveTtml: true },
      lyricText: "[00:00.00]不应写出",
      ttmlText: "<tt>第二首</tt>",
    });
    const plainTask = await runToEnd(plain);

    expect(plainTask.status).toBe("done");
    expect(plainTask.filePath).toBe(`tree:${MEDIA_DIR}|周杰伦 - 七里香.mp3`);
    expect(state.files.get(`${MEDIA_DIR}|周杰伦 - 七里香.ttml`)).toBe("<tt>第二首</tt>");
    expect(state.files.has(`${MEDIA_DIR}|周杰伦 - 七里香.lrc`)).toBe(false);
  });
});

describe("文件名模板与覆盖策略", () => {
  it("按模板占位符渲染并清洗路径分隔符与非法字符", async () => {
    state.config["download.fileTemplate"] = "../{artist} - {title} [{album}]";
    const task = await runToEnd(
      makeRequest({
        track: {
          title: "..\\..\\evil/name",
          artists: [{ name: "周/杰伦" }],
          album: { name: "七里香:精选" },
        },
        declaredFormat: "../../bin",
        url: "https://example.com/song.mp3",
      }),
    );

    expect(task.status).toBe("done");
    const relative = "周 杰伦 - .. .. evil name [七里香 精选].mp3";
    expect(task.filePath).toBe(`tree:${MEDIA_DIR}|${relative}`);
    expect(state.files.has(`${MEDIA_DIR}|${relative}`)).toBe(true);
    expect(relative.startsWith(".")).toBe(false);
    expect(relative).not.toContain("/");
    expect(relative).not.toContain("\\");
  });

  it("默认重名策略为追加序号且不覆盖已有文件与歌词", async () => {
    state.config["download.folderScheme"] = "artist";
    const base = `${MEDIA_DIR}|周杰伦/周杰伦 - 七里香.flac`;
    state.files.set(base, "existing-1");
    state.files.set(`${MEDIA_DIR}|周杰伦/周杰伦 - 七里香 (2).flac`, "existing-2");
    state.files.set(`${MEDIA_DIR}|周杰伦/周杰伦 - 七里香.lrc`, "old-lrc");

    const task = await runToEnd(
      makeRequest({ tagOptions: { writeLrc: true }, lyricText: "new-lrc" }),
    );

    expect(task.status).toBe("done");
    expect(task.filePath).toBe(`tree:${MEDIA_DIR}|周杰伦/周杰伦 - 七里香 (3).flac`);
    expect(state.files.get(base)).toBe("existing-1");
    expect(state.files.get(`${MEDIA_DIR}|周杰伦/周杰伦 - 七里香 (2).flac`)).toBe("existing-2");
    expect(state.files.get(`${MEDIA_DIR}|周杰伦/周杰伦 - 七里香.lrc`)).toBe("old-lrc");
    expect(state.files.get(`${MEDIA_DIR}|周杰伦/周杰伦 - 七里香 (3).lrc`)).toBe("new-lrc");
  });

  it("覆盖策略替换同名音频并清理旧歌词", async () => {
    state.config["download.overwritePolicy"] = "overwrite";
    state.files.set(`${MEDIA_DIR}|周杰伦 - 七里香.flac`, "old-audio");
    state.files.set(`${MEDIA_DIR}|周杰伦 - 七里香.lrc`, "old-lrc");
    state.files.set(`${MEDIA_DIR}|周杰伦 - 七里香.ttml`, "old-ttml");

    const req = makeRequest({
      tagOptions: { writeLrc: true, saveTtml: true },
      lyricText: "new-lrc",
      ttmlText: "<tt>new</tt>",
    });
    const task = await runToEnd(req);

    expect(task.status).toBe("done");
    expect(task.filePath).toBe(`tree:${MEDIA_DIR}|周杰伦 - 七里香.flac`);
    expect(state.files.get(`${MEDIA_DIR}|周杰伦 - 七里香.flac`)).toBe(
      "audio:/data/cache/staged-周杰伦 - 七里香.flac",
    );
    expect(state.files.get(`${MEDIA_DIR}|周杰伦 - 七里香.lrc`)).toBe("new-lrc");
    expect(state.files.get(`${MEDIA_DIR}|周杰伦 - 七里香.ttml`)).toBe("<tt>new</tt>");
    expect([...state.files.keys()].some((key) => key.includes("(2)"))).toBe(false);
  });

  it("覆盖策略下未开启歌词写入时不会残留旧 TTML 与 LRC", async () => {
    state.config["download.overwritePolicy"] = "overwrite";
    state.files.set(`${MEDIA_DIR}|周杰伦 - 七里香.flac`, "old-audio");
    state.files.set(`${MEDIA_DIR}|周杰伦 - 七里香.lrc`, "old-lrc");
    state.files.set(`${MEDIA_DIR}|周杰伦 - 七里香.ttml`, "old-ttml");

    const task = await runToEnd(makeRequest());

    expect(task.status).toBe("done");
    expect(state.files.has(`${MEDIA_DIR}|周杰伦 - 七里香.lrc`)).toBe(false);
    expect(state.files.has(`${MEDIA_DIR}|周杰伦 - 七里香.ttml`)).toBe(false);
  });

  it("跳过策略遇到同名文件时不发请求并保留原文件与歌词", async () => {
    state.config["download.overwritePolicy"] = "skip";
    state.files.set(`${MEDIA_DIR}|周杰伦 - 七里香.flac`, "keep-audio");
    state.files.set(`${MEDIA_DIR}|周杰伦 - 七里香.lrc`, "keep-lrc");

    const task = await runToEnd(
      makeRequest({
        tagOptions: { writeLrc: true, saveTtml: true },
        lyricText: "new-lrc",
        ttmlText: "<tt>new</tt>",
      }),
    );

    expect(task.status).toBe("done");
    expect(task.filePath).toBe(`tree:${MEDIA_DIR}|周杰伦 - 七里香.flac`);
    expect(state.httpPlugin.request).not.toHaveBeenCalled();
    expect(state.files.get(`${MEDIA_DIR}|周杰伦 - 七里香.flac`)).toBe("keep-audio");
    expect(state.files.get(`${MEDIA_DIR}|周杰伦 - 七里香.lrc`)).toBe("keep-lrc");
    expect(state.files.has(`${MEDIA_DIR}|周杰伦 - 七里香.ttml`)).toBe(false);
  });
});
