import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";
import type { AudioQuality, Track } from "@shared/types/player";
import type { DownloadTask } from "@shared/types/download";
import { getQualityLabel } from "@/utils/quality";
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useDownloadStore } from "@/stores/download";
import { useSettingsStore } from "@/stores/settings";

const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  useFavorite: vi.fn(),
  useDownload: vi.fn(),
  togglePlay: vi.fn(),
  favoriteToggle: vi.fn(),
  enqueue: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/platform/capabilities", () => ({ can: mocks.can }));
vi.mock("@/composables/useFavorite", () => ({ useFavorite: mocks.useFavorite }));
vi.mock("@/composables/useDownload", () => ({ useDownload: mocks.useDownload }));
vi.mock("@/core/player", () => ({ togglePlay: mocks.togglePlay }));
vi.mock("@/composables/useToast", () => ({
  toast: {
    info: mocks.toastInfo,
    error: mocks.toastError,
    success: vi.fn(),
    warning: vi.fn(),
  },
}));
vi.mock("@/stores/settings", async () => {
  const { defineStore } = await import("pinia");
  return {
    useSettingsStore: defineStore("settings", {
      state: () => ({
        appearance: { showQualitySwitch: true },
        lyric: {
          lyricSourcePreference: "auto",
          lyricSourceOrder: [],
          lyricFormatOrder: [],
          smartPreferOnline: false,
          preferPluginLyric: false,
          detectBackgroundLyrics: false,
          cjkTransform: "none",
          autoGenerateWordByWord: false,
        },
        locale: "zh-CN",
        system: {
          download: { enabled: true },
          lyric: { enableOnlineTTMLLyric: true },
          localLyric: { enableLocalLyricOverride: true, repoDirs: [] },
        },
      }),
    }),
  };
});

import { useGlobalPlayback } from "./useGlobalPlayback";

const favoriteState = reactive({
  supported: true,
  liked: new Set<string>(),
});
const runtimeState = reactive({ canDownload: true });

const qualityA: AudioQuality = {
  sampleRate: 44100,
  channels: 2,
  bitsPerSample: 16,
  bitRate: 320000,
  codec: "mp3",
};
const qualityB: AudioQuality = {
  sampleRate: 96000,
  channels: 2,
  bitsPerSample: 24,
  bitRate: 2304000,
  codec: "flac",
};

const makeTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
  id,
  source: "netease",
  title: `曲目 ${id}`,
  artists: [{ name: `歌手 ${id}` }],
  duration: 180000,
  cover: `https://cover.test/${id}.jpg`,
  quality: qualityA,
  ...overrides,
});

const trackA = makeTrack("a", {
  title: "第一首",
  artists: [{ name: "甲" }, { name: "乙" }],
  quality: qualityB,
});
const trackB = makeTrack("b", {
  title: "第二首",
  artists: [],
  quality: undefined,
  source: "local",
});
const makeTask = (track: Track, status: DownloadTask["status"]): DownloadTask => ({
  taskId: `task-${track.id}-${status}`,
  status,
  track,
  qualityLevel: "lq",
  received: 0,
  total: 1,
  createdAt: 1,
  ...(status === "done" ? { filePath: `C:/Downloads/${track.id}.mp3` } : {}),
});

let pinia: ReturnType<typeof createPinia>;
let status: ReturnType<typeof useStatusStore>;
let media: ReturnType<typeof useMediaStore>;
let downloads: ReturnType<typeof useDownloadStore>;
let settings: ReturnType<typeof useSettingsStore>;

const setup = () => {
  pinia = createPinia();
  setActivePinia(pinia);
  status = useStatusStore();
  media = useMediaStore();
  downloads = useDownloadStore();
  settings = useSettingsStore();
  return useGlobalPlayback();
};

const setParsedLyric = (track: Track | null): void => {
  if (!track) {
    media.setLyric(null, null);
    return;
  }
  media.setLyric(
    { source: "embedded", format: "lrc" },
    { content: "[00:00.00]第一句\n[00:01.00]第二句", format: "lrc" },
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  favoriteState.supported = true;
  favoriteState.liked.clear();
  sessionStorage.clear();
  runtimeState.canDownload = true;
  mocks.can.mockImplementation(
    (capability: string) => capability === "download" && runtimeState.canDownload,
  );
  mocks.useFavorite.mockImplementation(() => ({
    isSupported: (track: Track | null) => track !== null && favoriteState.supported,
    isLiked: (track: Track | null) => track !== null && favoriteState.liked.has(track.id),
    toggle: mocks.favoriteToggle,
  }));
  mocks.favoriteToggle.mockResolvedValue(undefined);
  mocks.useDownload.mockReturnValue({ enqueue: mocks.enqueue });
  mocks.enqueue.mockResolvedValue(true);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  Object.assign(window, { api: { nowPlaying: { update: vi.fn() } } });
});

describe("全局播放同步", () => {
  it("无曲目时保持完整空态，快捷动作被拒绝且不会触达底层能力", async () => {
    const { view, currentTrack, togglePlay, toggleFavorite, downloadCurrent, toggleLyric } =
      setup();

    expect(currentTrack.value).toBeNull();
    expect(view.value).toMatchObject({
      track: null,
      identity: "",
      isPlaying: false,
      playToggle: { playing: false, loading: false, disabled: true, reason: "no-track" },
      favorite: { active: false, disabled: true, reason: "no-track" },
      download: { active: false, loading: false, disabled: true, reason: "no-track" },
      progress: { value: "0%", percent: 0, disabled: true, reason: "no-track" },
      quality: { value: "音质暂无", disabled: true, reason: "no-track" },
      lyric: { active: false, available: false, disabled: true, reason: "no-track" },
    });

    expect(togglePlay()).toBe(false);
    expect(await toggleFavorite()).toBe(false);
    expect(await downloadCurrent()).toBe(false);
    expect(toggleLyric()).toBe(false);
    expect(mocks.togglePlay).not.toHaveBeenCalled();
    expect(mocks.favoriteToggle).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.toastInfo).toHaveBeenCalledTimes(4);
    expect(mocks.toastInfo).toHaveBeenNthCalledWith(1, "暂无可播放歌曲");
    expect(mocks.toastInfo).toHaveBeenNthCalledWith(3, "暂无可播放歌曲");
  });

  it("收藏、下载、歌词和进度随全局仓库实时重算，不保留上一曲状态", () => {
    const { view } = setup();
    media.track = trackA;
    media.detail = { quality: qualityA, externalLyrics: [] };
    setParsedLyric(trackA);
    status.state = "playing";
    status.position = 45000;
    status.duration = 120000;
    status.showLyric = true;
    favoriteState.liked.add("a");

    expect(view.value.isPlaying).toBe(true);
    expect(view.value.playToggle).toMatchObject({ playing: true, loading: false, disabled: false });
    expect(view.value.favorite).toMatchObject({ active: true, disabled: false });
    expect(view.value.download).toMatchObject({ active: false, disabled: false, loading: false });
    expect(view.value.progress).toMatchObject({
      value: "37.5%",
      percent: 37.5,
      position: 45000,
      duration: 120000,
      disabled: false,
    });
    expect(view.value.quality).toEqual({
      value: getQualityLabel(qualityA),
      disabled: false,
    });
    expect(view.value.lyric).toMatchObject({
      active: true,
      shown: true,
      available: true,
      loading: false,
      disabled: false,
    });

    status.state = "paused";
    status.position = 150000;
    status.duration = 120000;
    favoriteState.liked.delete("a");
    downloads.historyTasks = [makeTask(trackA, "done")];
    status.showLyric = false;

    expect(view.value.isPlaying).toBe(false);
    expect(view.value.playToggle.playing).toBe(false);
    expect(view.value.favorite.active).toBe(false);
    expect(view.value.download).toMatchObject({ active: true, disabled: true });
    expect(view.value.download.reason).toBeUndefined();
    expect(view.value.progress.value).toBe("100.0%");
    expect(view.value.lyric.active).toBe(false);
    expect(view.value.lyric.disabled).toBe(false);

    media.detail = null;
    status.duration = 0;
    setParsedLyric(trackA);
    media.lyricLoading = true;

    expect(view.value.quality.value).toBe(getQualityLabel(qualityB));
    expect(view.value.quality.value).not.toBe("音质暂无");
    expect(view.value.progress.value).toBe("0%");
    expect(view.value.lyric).toMatchObject({ disabled: true, reason: "track-loading" });
  });

  it("详情音质优先于队列轻量音质，换曲清除旧歌词后恢复真实状态", () => {
    const { view } = setup();
    media.track = trackA;
    setParsedLyric(trackA);
    media.detail = { quality: qualityA, externalLyrics: [] };

    expect(view.value.quality.value).toBe(getQualityLabel(qualityA));

    media.detail = null;
    expect(view.value.quality.value).toBe(getQualityLabel(qualityB));

    favoriteState.supported = false;
    media.track = trackB;
    media.detail = null;
    expect(view.value.track?.id).toBe("b");
    expect(view.value.identity).toBe("local:b");
    expect(view.value.isPlaying).toBe(false);
    expect(view.value.quality).toEqual({ value: "音质暂无", disabled: true, reason: "no-quality" });
    expect(view.value.lyric).toEqual({
      active: false,
      shown: true,
      available: false,
      loading: false,
      supported: true,
      disabled: true,
      reason: "no-lyric",
    });
    expect(view.value.favorite).toMatchObject({
      active: false,
      disabled: true,
      reason: "not-supported",
    });
    expect(view.value.download).toMatchObject({
      active: false,
      disabled: true,
      reason: "not-supported",
    });
  });

  it("加载锁定播放、收藏与下载并保留原因，缺质量时有曲目仍不可用", () => {
    const { view } = setup();
    media.track = makeTrack("missing-quality", { quality: undefined });
    media.detail = null;
    status.trackLoading = true;

    expect(view.value.playToggle).toMatchObject({
      disabled: true,
      loading: true,
      reason: "loading",
    });
    expect(view.value.favorite).toMatchObject({ disabled: true, reason: "loading" });
    expect(view.value.download).toMatchObject({ disabled: true, reason: "loading" });
    expect(view.value.quality).toEqual({ value: "音质暂无", disabled: true, reason: "no-quality" });
    expect(view.value.lyric).toMatchObject({ disabled: true, reason: "no-lyric" });

    status.trackLoading = false;
    status.transitioning = true;
    expect(view.value.playToggle).toMatchObject({
      disabled: true,
      loading: true,
      reason: "loading",
    });

    status.transitioning = false;
    expect(view.value.playToggle).toMatchObject({ disabled: false, loading: false });
    expect(view.value.favorite.disabled).toBe(false);
    expect(view.value.download.disabled).toBe(false);
  });

  it("下载状态覆盖能力、设置、来源、已下载和进行中任务，避免重复入队", async () => {
    const { view, downloadCurrent } = setup();
    media.track = trackA;

    settings.system.download.enabled = false;
    expect(view.value.download).toMatchObject({ disabled: true, reason: "not-supported" });
    expect(await downloadCurrent()).toBe(false);
    expect(mocks.toastInfo).toHaveBeenCalledWith("当前歌曲不支持下载");
    settings.system.download.enabled = true;
    expect(view.value.download.disabled).toBe(false);

    runtimeState.canDownload = false;
    expect(view.value.download).toMatchObject({ disabled: true, reason: "not-supported" });
    runtimeState.canDownload = true;

    media.track = trackB;
    expect(view.value.download).toMatchObject({ disabled: true, reason: "not-supported" });
    media.track = trackA;

    downloads.historyTasks = [makeTask(trackA, "done")];
    expect(view.value.download).toMatchObject({ active: true, disabled: true, loading: false });
    expect(view.value.download.reason).toBeUndefined();
    expect(await downloadCurrent()).toBe(false);
    expect(mocks.toastInfo).toHaveBeenCalledWith("当前歌曲已下载");
    expect(mocks.enqueue).not.toHaveBeenCalled();

    downloads.historyTasks = [];
    downloads.activeTasks = [makeTask({ ...trackA, serverRevision: 3 }, "queued")];
    expect(view.value.download).toMatchObject({ active: false, disabled: false, loading: false });
    downloads.activeTasks = [makeTask(trackA, "queued")];
    expect(view.value.download).toMatchObject({ active: false, disabled: true, loading: true });
    expect(view.value.download.reason).toBeUndefined();
    expect(await downloadCurrent()).toBe(false);
    expect(mocks.toastInfo).toHaveBeenCalledWith("当前歌曲正在下载中");
    expect(mocks.enqueue).not.toHaveBeenCalled();

    downloads.activeTasks = [];
    expect(view.value.download).toMatchObject({ active: false, disabled: false, loading: false });
    expect(await downloadCurrent()).toBe(true);
    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
    expect(mocks.enqueue).toHaveBeenCalledWith(trackA);
  });

  it("下载入队异常会提示，不会把真实失败伪装为成功", async () => {
    const { downloadCurrent } = setup();
    media.track = trackA;
    const error = new Error("network down");
    mocks.enqueue.mockRejectedValueOnce(error);

    expect(await downloadCurrent()).toBe(false);
    expect(console.warn).toHaveBeenCalledWith("[playback] 下载入队失败", error);
    expect(mocks.toastError).toHaveBeenCalledWith("下载失败，请稍后重试");
  });

  it("播放、收藏和歌词动作分发到真实能力，失败与不支持都给出明确中文原因", async () => {
    const { view, togglePlay, toggleFavorite, toggleLyric } = setup();
    media.track = trackA;
    status.state = "playing";

    expect(togglePlay()).toBe(true);
    expect(mocks.togglePlay).toHaveBeenCalledTimes(1);

    favoriteState.supported = false;
    expect(view.value.favorite).toMatchObject({ disabled: true, reason: "not-supported" });
    expect(await toggleFavorite()).toBe(false);
    expect(mocks.toastInfo).toHaveBeenCalledWith("当前歌曲不支持收藏");
    expect(mocks.favoriteToggle).not.toHaveBeenCalled();

    favoriteState.supported = true;
    expect(await toggleFavorite()).toBe(true);
    expect(mocks.favoriteToggle).toHaveBeenCalledWith(trackA);

    const error = new Error("session expired");
    mocks.favoriteToggle.mockRejectedValueOnce(error);
    expect(await toggleFavorite()).toBe(false);
    expect(console.warn).toHaveBeenCalledWith("[playback] 收藏切换失败", error);
    expect(mocks.toastError).toHaveBeenCalledWith("收藏操作失败，请稍后重试");

    setParsedLyric(trackA);
    status.fullQueueOpen = true;
    status.showLyric = false;
    expect(toggleLyric()).toBe(true);
    expect(status.fullQueueOpen).toBe(false);
    expect(status.showLyric).toBe(true);
    expect(toggleLyric()).toBe(true);
    expect(status.showLyric).toBe(false);

    media.lyricLoading = true;
    expect(view.value.lyric).toMatchObject({ disabled: true, reason: "track-loading" });
    expect(toggleLyric()).toBe(false);
    expect(mocks.toastInfo).toHaveBeenLastCalledWith("歌词加载中");
    expect(status.showLyric).toBe(false);
  });

  it("没有当前曲时即使全局播放器命令可调用也不会切换播放", () => {
    const { togglePlay } = setup();
    status.state = "playing";

    expect(togglePlay()).toBe(false);
    expect(mocks.togglePlay).not.toHaveBeenCalled();
    expect(mocks.toastInfo).toHaveBeenCalledWith("暂无可播放歌曲");
  });
});
