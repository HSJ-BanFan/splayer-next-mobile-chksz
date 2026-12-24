import type { PlaybackContext, PlaybackQueueItem, Track } from "@shared/types/player";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({
  getItem: vi.fn(),
  setItem: vi.fn((_key: string, _value: unknown) => Promise.resolve()),
}));

vi.mock("localforage", () => ({
  default: {
    createInstance: () => storage,
  },
}));

import {
  findTrackOccurrenceIndex,
  insertManyToQueue,
  insertToQueue,
  originalQueue,
  queueEntries,
  removeFromQueue,
  restoreQueue,
  setQueue,
  shuffleQueue,
  unshuffleQueue,
  updateQueueItem,
  updateQueueTracks,
} from "./queue";

/**
 * 构造本地测试曲目
 * @param id - 曲目 ID
 * @param title - 展示标题，用于区分同身份 occurrence
 * @returns 本地曲目
 */
const track = (id: string, title = id): Track => ({
  id,
  source: "local",
  path: `C:/music/${id}.flac`,
  title,
  artists: [],
  duration: 1_000,
});

/**
 * 构造跨源同 ID 的流媒体曲目
 * @param id - 与本地曲目相同的 ID
 * @param title - 展示标题
 * @returns 流媒体曲目
 */
const streamingTrack = (id: string, title = id): Track => ({
  id,
  source: "streaming",
  serverId: "server-1",
  serverRevision: 2,
  title,
  artists: [],
  duration: 2_000,
});

const ctxA: PlaybackContext = {
  provider: "netease",
  originId: "playlist-a",
  originType: "playlist",
  originName: "歌单 A",
};

const ctxB: PlaybackContext = {
  provider: "netease",
  originId: "playlist-b",
  originType: "playlist",
  originName: "歌单 B",
};

describe("队列重复 occurrence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    queueEntries.value = [];
    originalQueue.value = null;
    storage.getItem.mockReset();
    storage.setItem.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("洗牌后更新、删除重复歌曲只命中对应 occurrence，并同步原始队列", () => {
    setQueue([track("dup", "D1"), track("a"), track("dup", "D2"), track("b")]);
    shuffleQueue(0);

    const indexD2 = queueEntries.value.findIndex((item) => item.track.title === "D2");
    expect(indexD2).toBeGreaterThan(0);
    expect(originalQueue.value?.map((item) => item.track.title)).toEqual(["D1", "a", "D2", "b"]);

    updateQueueItem(indexD2, { ...track("dup", "D2x") });
    expect(queueEntries.value[indexD2]?.track.title).toBe("D2x");
    expect(originalQueue.value?.map((item) => item.track.title)).toEqual(["D1", "a", "D2x", "b"]);
    expect(originalQueue.value?.[2]).toBe(queueEntries.value[indexD2]);
    expect(queueEntries.value.some((item) => item.track.title === "D2")).toBe(false);

    removeFromQueue(indexD2);
    expect(queueEntries.value.some((item) => item.track.title === "D2x")).toBe(false);
    expect(queueEntries.value.some((item) => item.track.title === "D1")).toBe(true);
    expect(originalQueue.value?.map((item) => item.track.title)).toEqual(["D1", "a", "b"]);
  });

  it("取消洗牌按播放项 occurrence 返回原始位置，不落到第一首同名歌曲", () => {
    setQueue([track("a"), track("dup", "D1"), track("b"), track("dup", "D2"), track("c")]);
    shuffleQueue(1);

    const indexD2 = queueEntries.value.findIndex((item) => item.track.title === "D2");
    expect(indexD2).toBeGreaterThan(0);

    expect(unshuffleQueue("dup", indexD2)).toBe(3);
    expect(queueEntries.value.map((item) => item.track.title)).toEqual(["a", "D1", "b", "D2", "c"]);
    expect(originalQueue.value).toBeNull();
  });

  it("恢复持久化的洗牌队列时按播放上下文重新对齐重复 occurrence", async () => {
    const current: PlaybackQueueItem[] = [
      { track: track("dup", "D2"), context: ctxB },
      { track: track("a"), context: ctxA },
      { track: track("dup", "D1"), context: ctxA },
      { track: track("b"), context: ctxA },
    ];
    const original: PlaybackQueueItem[] = [
      { track: track("dup", "D1"), context: ctxA },
      { track: track("a"), context: ctxA },
      { track: track("dup", "D2"), context: ctxB },
      { track: track("b"), context: ctxA },
    ];
    storage.getItem.mockImplementation((key: string) =>
      Promise.resolve(key === "playList" ? current : original),
    );

    await restoreQueue();
    expect(queueEntries.value.map((item) => item.track.title)).toEqual(["D2", "a", "D1", "b"]);
    expect(originalQueue.value?.map((item) => item.track.title)).toEqual(["D1", "a", "D2", "b"]);

    expect(unshuffleQueue("dup", 0)).toBe(2);
    expect(queueEntries.value.map((item) => item.track.title)).toEqual(["D1", "a", "D2", "b"]);
  });

  it("按完整曲目身份更新队列，跨源同 ID 不串账且重复项各自保留上下文", () => {
    const local = track("shared", "Local");
    const stream = streamingTrack("shared", "Stream");
    setQueue([local, stream]);
    shuffleQueue(0);

    updateQueueTracks([{ ...stream, title: "Stream v2" }]);
    expect(queueEntries.value.map((item) => item.track.title).sort()).toEqual([
      "Local",
      "Stream v2",
    ]);
    expect(queueEntries.value.find((item) => item.track.source === "local")?.track.title).toBe(
      "Local",
    );
    expect(originalQueue.value?.map((item) => item.track.title).sort()).toEqual([
      "Local",
      "Stream v2",
    ]);

    updateQueueTracks([{ ...local, title: "Local v2" }]);
    expect(queueEntries.value.find((item) => item.track.source === "local")?.track.title).toBe(
      "Local v2",
    );
    expect(queueEntries.value.find((item) => item.track.source === "streaming")?.track.title).toBe(
      "Stream v2",
    );

    setQueue([track("dup", "D1")], ctxA);
    insertToQueue(track("dup", "D2"), 1, ctxB);
    updateQueueTracks([{ ...track("dup", "Both"), title: "Updated" }]);
    expect(queueEntries.value.map((item) => item.track.title)).toEqual(["Updated", "Updated"]);
    expect(queueEntries.value[0]?.context).toEqual(ctxA);
    expect(queueEntries.value[1]?.context).toEqual(ctxB);
  });

  it("按身份与播放上下文定位重复 occurrence，底层插入保留各自上下文", () => {
    setQueue([track("dup", "D1")], ctxA);
    insertToQueue(track("dup", "D2"), 1, ctxB);
    insertToQueue(track("other"), 2, ctxA);
    expect(queueEntries.value.map((item) => item.track.title)).toEqual(["D1", "D2", "other"]);
    expect(findTrackOccurrenceIndex(track("dup"), ctxA)).toBe(0);
    expect(findTrackOccurrenceIndex(track("dup"), ctxB)).toBe(1);

    insertManyToQueue([streamingTrack("local-only", "Remote")], 99, ctxB);
    expect(queueEntries.value[3]?.context).toEqual(ctxB);
    expect(findTrackOccurrenceIndex(streamingTrack("local-only"), ctxB)).toBe(3);
    expect(findTrackOccurrenceIndex(streamingTrack("local-only"), ctxA)).toBe(-1);
  });
});
