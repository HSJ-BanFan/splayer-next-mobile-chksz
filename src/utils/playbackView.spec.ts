import { describe, expect, it } from "vitest";
import type { Track } from "@shared/types/player";
import { projectGlobalPlayback, type GlobalPlaybackInput } from "@shared/types/playbackView";

const track: Track = {
  id: "song-1",
  source: "netease",
  title: "歌曲",
  artists: [{ name: "歌手" }],
  duration: 200_000,
};

const input = (patch: Partial<GlobalPlaybackInput> = {}): GlobalPlaybackInput => ({
  track,
  state: "playing",
  position: 50_000,
  duration: 200_000,
  trackLoading: false,
  favoriteSupported: true,
  favoriteActive: true,
  downloadSupported: true,
  downloadActive: false,
  downloadPending: false,
  lyricShown: true,
  lyricLoading: false,
  lyricAvailable: true,
  quality: { sampleRate: 44100, channels: 2, bitsPerSample: 16, bitRate: 320000, codec: "mp3" },
  qualityLabel: "HQ",
  ...patch,
});

describe("全局播放投影", () => {
  it("播放、收藏、下载、进度、音质、歌词均从全局快照派生", () => {
    const view = projectGlobalPlayback(input());
    expect(view.identity).toBe("netease:song-1");
    expect(view.playToggle).toMatchObject({ playing: true, disabled: false, loading: false });
    expect(view.favorite).toMatchObject({ active: true, disabled: false });
    expect(view.download).toMatchObject({ active: false, disabled: false });
    expect(view.progress).toMatchObject({
      value: "25.0%",
      percent: 25,
      position: 50_000,
      duration: 200_000,
    });
    expect(view.quality).toMatchObject({ value: "HQ", disabled: false });
    expect(view.lyric).toMatchObject({
      active: true,
      shown: true,
      available: true,
      disabled: false,
    });
  });

  it("切换歌曲与播放状态后重新投影，不保留旧值", () => {
    const paused = projectGlobalPlayback(
      input({
        track: { ...track, id: "song-2" },
        state: "paused",
        favoriteActive: false,
        position: 0,
      }),
    );
    expect(paused.identity).toBe("netease:song-2");
    expect(paused.isPlaying).toBe(false);
    expect(paused.favorite.active).toBe(false);
    expect(paused.progress.percent).toBe(0);
  });

  it("无歌曲时保留全部控件并给出禁用原因", () => {
    const view = projectGlobalPlayback(
      input({
        track: null,
        state: "idle",
        duration: 0,
        position: 0,
        favoriteActive: false,
        lyricAvailable: false,
        quality: undefined,
        qualityLabel: undefined,
      }),
    );
    expect(view.playToggle).toMatchObject({ disabled: true, reason: "no-track" });
    expect(view.favorite).toMatchObject({ disabled: true, reason: "no-track" });
    expect(view.download).toMatchObject({ disabled: true, reason: "no-track" });
    expect(view.progress).toMatchObject({ value: "0%", disabled: true, reason: "no-track" });
    expect(view.quality).toMatchObject({ value: "音质暂无", disabled: true, reason: "no-track" });
    expect(view.lyric).toMatchObject({ disabled: true, reason: "no-track" });
  });

  it("缺字段或加载中给出默认占位与明确原因而不是隐藏", () => {
    const view = projectGlobalPlayback(
      input({
        trackLoading: true,
        favoriteSupported: false,
        downloadSupported: false,
        lyricAvailable: false,
        quality: undefined,
        qualityLabel: undefined,
      }),
    );
    expect(view.playToggle).toMatchObject({ disabled: true, loading: true, reason: "loading" });
    expect(view.favorite).toMatchObject({ disabled: true, reason: "not-supported" });
    expect(view.download).toMatchObject({ disabled: true, reason: "not-supported" });
    expect(view.progress.disabled).toBe(false);
    expect(view.quality).toMatchObject({ value: "音质暂无", disabled: true, reason: "no-quality" });
    expect(view.lyric).toMatchObject({ disabled: true, loading: false, reason: "no-lyric" });
  });

  it("已下载与下载中均保持可见并禁用重复下载", () => {
    expect(projectGlobalPlayback(input({ downloadActive: true })).download).toMatchObject({
      active: true,
      disabled: true,
      supported: true,
    });
    expect(projectGlobalPlayback(input({ downloadPending: true })).download).toMatchObject({
      disabled: true,
      loading: true,
      supported: true,
    });
  });
});
