import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import { ErrorCode } from "@shared/types/errors";

const mocks = vi.hoisted(() => ({
  netease: vi.fn(),
  qqmusic: vi.fn(),
  kugou: vi.fn(),
  error: vi.fn(),
  lookup: vi.fn(),
  cacheLookup: vi.fn(),
  resolveUrl: vi.fn(),
  plugins: [] as {
    manifest: { id: string };
    enabled: boolean;
    status: { state: string; sources: Record<string, { actions: string[] }> };
  }[],
  settings: {
    player: { songLevel: "hq", allowTrialPlay: false },
    system: { cache: { songCache: { enabled: false } } },
  },
}));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => mocks.settings,
}));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: () => ({ list: mocks.plugins }) }));
vi.mock("@/stores/user", () => ({ useUserStore: () => ({ isLoggedIn: false }) }));
vi.mock("@/apis/song/netease", () => ({ resolveNeteaseUrl: mocks.netease }));
vi.mock("@/apis/song/qqmusic", () => ({ resolveQQMusicUrl: mocks.qqmusic }));
vi.mock("@/apis/song/kugou", () => ({ resolveKugouUrl: mocks.kugou }));
vi.mock("@/utils/errors", () => ({ handleError: mocks.error }));
import { resolveTrackSource } from "./audioSource";
import { resolveDownloadSource } from "./download/source";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookup.mockReset().mockResolvedValue(null);
  mocks.plugins.length = 0;
  mocks.settings.player.allowTrialPlay = false;
  mocks.settings.system.cache.songCache.enabled = false;
  mocks.cacheLookup.mockReset().mockResolvedValue(null);
  Object.assign(window, {
    api: {
      download: { lookup: mocks.lookup },
      cache: { song: { lookup: mocks.cacheLookup } },
      plugins: { resolveUrl: mocks.resolveUrl },
    },
  });
});

describe("优先播放下载文件", () => {
  it("远端流媒体只返回身份占位符，凭据和播放会话由主进程解析", async () => {
    const result = await resolveTrackSource({
      id: "server:remote",
      source: "streaming",
      serverId: "server",
      originalId: "remote",
      title: "歌曲",
      artists: [],
      duration: 1000,
    });
    expect(result?.source).toBe("streaming://server/remote");
  });
  it("命中下载后跳过缓存和在线地址解析", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.lookup.mockResolvedValueOnce("C:/downloads/song.flac");
    const track: Track = { id: "1", title: "test", source: "netease", artists: [], duration: 1000 };
    expect(await resolveTrackSource(track)).toEqual({
      source: "C:/downloads/song.flac",
      fromCache: false,
      provider: "download",
    });
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({ source: "netease", id: "1" });
    expect(mocks.cacheLookup).not.toHaveBeenCalled();
    expect(mocks.netease).not.toHaveBeenCalled();
  });

  it("流媒体下载按服务器身份查询，并跳过远端地址解析", async () => {
    mocks.lookup.mockResolvedValueOnce("C:/downloads/stream.flac");
    await resolveTrackSource({
      id: "song",
      source: "streaming",
      serverId: "server",
      originalId: "remote",
      title: "stream",
      artists: [],
      duration: 1000,
    });
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({
      source: "streaming",
      id: "song",
      serverId: "server",
      originalId: "remote",
    });
  });

  it("下载查询异常时继续在线解析", async () => {
    mocks.lookup.mockRejectedValueOnce(new Error("database error"));
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://music/song",
      isTrial: false,
    });
    const result = await resolveTrackSource({
      id: "1",
      source: "netease",
      title: "test",
      artists: [],
      duration: 1000,
    });
    expect(result?.source).toBe("https://music/song");
    expect(mocks.netease).toHaveBeenCalledOnce();
  });

  it("歌曲缓存命中时返回缓存键供播放失败后精确淘汰", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.cacheLookup.mockResolvedValueOnce("https://localhost/_capacitor_file_/cache/song.mp3");
    const track: Track = {
      id: "123",
      title: "缓存曲目",
      source: "netease",
      artists: [],
      duration: 1000,
    };

    await expect(resolveTrackSource(track)).resolves.toEqual({
      source: "https://localhost/_capacitor_file_/cache/song.mp3",
      fromCache: true,
      provider: "cache",
      cacheKey: "o:netease:123:hq",
    });
    expect(mocks.netease).not.toHaveBeenCalled();
  });
});

describe("音源解析失败原因", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  it.each(["netease", "qqmusic", "kugou"] as const)(
    "%s API 异常不会被无插件覆盖",
    async (source) => {
      mocks[source].mockRejectedValueOnce(new Error("fetch failed"));
      const onError = vi.fn();
      const track: Track = { id: "1", title: "test", source, artists: [], duration: 1000 };
      expect(await resolveTrackSource(track, { silent: true, onError })).toBeNull();
      expect(onError).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETWORK_ERROR);
      expect(mocks.error).not.toHaveBeenCalled();
    },
  );
  it("歌曲无版权仍保留单曲错误", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    await resolveTrackSource({
      id: "1",
      title: "test",
      source: "netease",
      artists: [],
      duration: 1000,
    });
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETEASE_UNAVAILABLE);
  });
});

/** 构造一个已就绪且支持取址的插件信息 */
const readyPlugin = (id: string, source = "tx") => ({
  manifest: { id },
  enabled: true,
  status: { state: "ready", sources: { [source]: { actions: ["musicUrl"] } } },
});

/** 需要插件兜底的 QQ 音乐曲目 */
const qqTrack: Track = {
  id: "0039MnYb0qxYhV",
  title: "晴天",
  source: "qqmusic",
  artists: [{ name: "周杰伦" }],
  duration: 269000,
};

describe("插件候选并发取址", () => {
  it("候选插件同时发起请求，最快返回可用地址的插件胜出", async () => {
    mocks.plugins.push(readyPlugin("slow"), readyPlugin("fast"));
    let releaseSlow!: (value: { url: string }) => void;
    mocks.resolveUrl.mockImplementation(({ pluginId }: { pluginId: string }) => {
      if (pluginId === "fast") return Promise.resolve({ url: "https://fast/song.mp3" });
      return new Promise((resolve) => {
        releaseSlow = resolve;
      });
    });
    const result = await resolveTrackSource(qqTrack);
    expect(result).toEqual({
      source: "https://fast/song.mp3",
      fromCache: false,
      provider: "plugin",
      pluginId: "fast",
    });
    expect(mocks.resolveUrl).toHaveBeenCalledTimes(2);
    releaseSlow({ url: "https://slow/song.mp3" });
    await Promise.resolve();
    expect(result?.source).toBe("https://fast/song.mp3");
    expect(result?.pluginId).toBe("fast");
  });

  it("插件返回空地址时继续等待其他候选", async () => {
    mocks.plugins.push(readyPlugin("empty"), readyPlugin("ok"));
    mocks.resolveUrl.mockImplementation(async ({ pluginId }: { pluginId: string }) =>
      pluginId === "ok" ? { url: "https://ok/song.mp3" } : {},
    );
    const result = await resolveTrackSource(qqTrack);
    expect(result?.pluginId).toBe("ok");
    expect(result?.source).toBe("https://ok/song.mp3");
  });

  it("跳过本轮已失败的插件，只请求剩余候选", async () => {
    mocks.plugins.push(readyPlugin("p1"), readyPlugin("p2"));
    mocks.resolveUrl.mockResolvedValue({ url: "https://p2/song.mp3" });
    const result = await resolveTrackSource(qqTrack, { skipPluginIds: ["p1"] });
    expect(mocks.resolveUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pluginId: "p2", source: "tx" }),
    );
    expect(result?.pluginId).toBe("p2");
  });

  it("全部候选都取址失败时返回解析失败并汇总每个插件的原因", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.plugins.push(readyPlugin("p1"), readyPlugin("p2"));
    mocks.resolveUrl.mockRejectedValue(new Error("request timeout"));
    const onError = vi.fn();
    const result = await resolveTrackSource(qqTrack, {
      silent: true,
      skipOfficialOnline: true,
      onError,
    });
    expect(result).toBeNull();
    expect(onError).toHaveBeenCalledExactlyOnceWith(ErrorCode.URL_RESOLVE_FAILED);
    const output = warn.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
    expect(output).toContain("所有后端均失败");
    expect(output).toContain("p1: request timeout");
    expect(output).toContain("p2: request timeout");
    warn.mockRestore();
  });
});

describe("QQ 与酷狗官方失败后的插件兜底", () => {
  it("QQ 音乐官方取址失败时回落到内置 chksz 插件", async () => {
    mocks.plugins.push(readyPlugin("chksz.splayer-source", "tx"));
    mocks.qqmusic.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.URL_RESOLVE_FAILED,
    });
    mocks.resolveUrl.mockResolvedValueOnce({ url: "https://plugin.test/qq.mp3" });

    await expect(resolveTrackSource(qqTrack)).resolves.toEqual({
      source: "https://plugin.test/qq.mp3",
      fromCache: false,
      provider: "plugin",
      pluginId: "chksz.splayer-source",
    });
    expect(mocks.resolveUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pluginId: "chksz.splayer-source", source: "tx" }),
    );
  });

  it("酷狗官方取址异常时回落到内置 chksz 插件", async () => {
    const kugouTrack: Track = {
      id: "kg-hash",
      title: "夜曲",
      source: "kugou",
      artists: [{ name: "周杰伦" }],
      duration: 226_000,
    };
    mocks.plugins.push(readyPlugin("chksz.splayer-source", "kg"));
    mocks.kugou.mockRejectedValueOnce(new Error("network down"));
    mocks.resolveUrl.mockResolvedValueOnce({ url: "https://plugin.test/kg.mp3" });

    await expect(resolveTrackSource(kugouTrack)).resolves.toEqual({
      source: "https://plugin.test/kg.mp3",
      fromCache: false,
      provider: "plugin",
      pluginId: "chksz.splayer-source",
    });
    expect(mocks.resolveUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pluginId: "chksz.splayer-source", source: "kg" }),
    );
  });
});

describe("酷狗试听过滤与降档标记", () => {
  const kugouTrack: Track = {
    id: "kg-hash",
    title: "夜曲",
    source: "kugou",
    artists: [{ name: "周杰伦" }],
    duration: 226_000,
  };
  const preview = {
    available: true,
    url: "https://preview.test/song.mp3",
    isTrial: true,
    quality: "128",
    isFallback: true,
  };

  it("未开启试听时拒绝试听直链并提示需要会员或音源", async () => {
    mocks.kugou.mockResolvedValueOnce(preview);
    const onError = vi.fn();
    await expect(resolveTrackSource(kugouTrack, { silent: true, onError })).resolves.toBeNull();
    expect(onError).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETEASE_TRIAL_DISABLED);
  });

  it("开启试听时使用试听直链且不写入歌曲缓存", async () => {
    mocks.settings.player.allowTrialPlay = true;
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.kugou.mockResolvedValueOnce(preview);
    const result = await resolveTrackSource(kugouTrack);
    expect(result).toEqual({
      source: preview.url,
      fromCache: false,
      provider: "trial",
      quality: "128",
      isFallback: true,
    });
    expect(result?.cacheRequest).toBeUndefined();
    expect(mocks.cacheLookup).toHaveBeenCalledOnce();
  });

  it("试听曲目仍优先使用可用插件直链", async () => {
    mocks.plugins.push(readyPlugin("chksz.splayer-source", "kg"));
    mocks.kugou.mockResolvedValueOnce(preview);
    mocks.resolveUrl.mockResolvedValueOnce({ url: "https://plugin.test/kg.mp3" });
    const result = await resolveTrackSource(kugouTrack);
    expect(result?.provider).toBe("plugin");
    expect(result?.source).toBe("https://plugin.test/kg.mp3");
  });

  it("下载跳过只有试听直链的酷狗歌曲", async () => {
    mocks.kugou.mockResolvedValueOnce(preview);
    await expect(resolveDownloadSource(kugouTrack, "hq", true)).resolves.toBeNull();
  });

  it("官方正常直链保留实际音质与降档标记", async () => {
    mocks.kugou.mockResolvedValueOnce({
      available: true,
      url: "https://official.test/song.mp3",
      isTrial: false,
      quality: "320",
      isFallback: true,
    });
    const result = await resolveTrackSource(kugouTrack);
    expect(result).toMatchObject({
      source: "https://official.test/song.mp3",
      fromCache: false,
      provider: "official",
      quality: "320",
      isFallback: true,
    });
  });
});

/** 网易云来源的曲目 */
const neteaseTrack: Track = {
  id: "123456",
  title: "七里香",
  source: "netease",
  artists: [{ name: "周杰伦" }],
  duration: 299_000,
};

/** 由插件搜索命中的网易云曲目，插件本身可能已失效 */
const pluginNeteaseTrack: Track = {
  ...neteaseTrack,
  source: "plugin",
  plugin: {
    pluginId: "gone",
    source: "wy",
    musicInfo: { id: "123456", name: "七里香", singer: "周杰伦" },
  },
};

describe("会员曲目的取址结论", () => {
  it("官方判定需要会员时优先使用插件给出的直链", async () => {
    mocks.plugins.push(readyPlugin("p1", "wy"));
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_VIP_REQUIRED,
    });
    mocks.resolveUrl.mockResolvedValueOnce({ url: "https://p1/vip.mp3" });

    await expect(resolveTrackSource(neteaseTrack)).resolves.toEqual({
      source: "https://p1/vip.mp3",
      fromCache: false,
      provider: "plugin",
      pluginId: "p1",
    });
  });

  it("官方判定需要会员且没有可用插件时给出会员错误码", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_VIP_REQUIRED,
    });
    const onError = vi.fn();

    await expect(resolveTrackSource(neteaseTrack, { silent: true, onError })).resolves.toBeNull();
    expect(onError).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETEASE_VIP_REQUIRED);
  });

  it("插件来源的网易云曲目在插件失效后回落官方并给出会员结论", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_VIP_REQUIRED,
    });
    const onError = vi.fn();

    await expect(
      resolveTrackSource(pluginNeteaseTrack, { silent: true, onError }),
    ).resolves.toBeNull();
    expect(onError).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETEASE_VIP_REQUIRED);
  });

  it("插件来源的网易云曲目在插件失效后使用官方地址", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://m/official.mp3",
      isTrial: false,
    });

    await expect(resolveTrackSource(pluginNeteaseTrack)).resolves.toEqual({
      source: "https://m/official.mp3",
      fromCache: false,
      provider: "official",
    });
  });
});
