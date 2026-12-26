import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { PlaybackContext, Track } from "@shared/types/player";

const nativeAppendedTracks =
  vi.fn<
    () => Promise<{ revision: number; pendingCount?: number; tracks: Record<string, unknown>[] }>
  >();
const ackNativeQueueDelta = vi.fn<
  (options: { revision: number; mediaIds?: string[] }) => Promise<{
    acked: number;
    revision: number;
    pendingCount: number;
  }>
>(async () => ({ acked: 1, revision: 1, pendingCount: 0 }));
const loadTrack = vi.fn(async () => ({ duration: 0, format: "", sampleRate: 0 }));

vi.mock("../plugins/player", () => ({
  playerPlugin: {
    nativeAppendedTracks: () => nativeAppendedTracks(),
    ackNativeQueueDelta: (options: { revision: number; mediaIds?: string[] }) =>
      ackNativeQueueDelta(options),
    load: () => loadTrack(),
  },
}));

import { clearQueue, queue, queueEntries, setQueue } from "@/stores/queue";
import { useStatusStore } from "@/stores/status";
import { trackIdentity } from "@/utils/track/identity";
import {
  adoptPlaybackOccurrence,
  beginPlaybackOccurrence,
  getPlaybackOccurrenceSnapshot,
  resetPlaybackOccurrence,
  resolvePlaybackQueueIndex,
} from "./playbackOccurrence";

const HEART_CONTEXT: PlaybackContext = {
  provider: "netease",
  originType: "playlist",
  originId: "pl-1",
  heartMode: true,
};

const track = (id: string): Track => ({
  id,
  source: "netease",
  title: `Track ${id}`,
  artists: [{ id: "1", name: "歌手" }],
  album: { id: "2", name: "专辑", cover: "https://cover.test/base.jpg" },
  duration: 200_000,
});

const nativeDelta = (
  trackId: string,
  mediaId: string,
  queueIndex: number,
  overrides: Record<string, unknown> = {},
  trackOverrides: Record<string, unknown> = {},
): Record<string, unknown> => {
  const baseTrack = {
    id: trackId,
    source: "netease",
    title: `Heart ${trackId}`,
    artists: [{ id: "1", name: "歌手" }],
    album: { id: "2", name: "专辑", cover: "https://cover.test/x.jpg" },
    duration: 210_000,
    fee: 1,
    moreRcmd: true,
    algorithm: `Alg_${trackId}`,
  };
  return {
    revision: queueIndex + 1,
    mediaId,
    itemKey: `netease||0|||${trackId}`,
    trackId,
    queueIndex,
    moreRcmd: true,
    algorithm: `Alg_${trackId}`,
    track: { ...baseTrack, ...trackOverrides },
    ...overrides,
  };
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe("原生后台追加曲目增量落地（nativeQueueDelta）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    resetPlaybackOccurrence();
    const status = useStatusStore();
    status.heartMode = true;
    status.heartModeWantMore = true;
    status.playIndex = 0;
    ackNativeQueueDelta.mockResolvedValue({ acked: 1, revision: 1, pendingCount: 0 });
  });

  it("按顺序落入 Pinia 队列，保留身份与心动上下文且不触发 load", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    const base = [track("1000"), track("1001")];
    setQueue(base, HEART_CONTEXT);
    beginPlaybackOccurrence(
      "token-0",
      0,
      base.map((item) => trackIdentity(item)),
    );
    const before = getPlaybackOccurrenceSnapshot();

    nativeAppendedTracks.mockResolvedValue({
      revision: 7,
      pendingCount: 2,
      tracks: [
        nativeDelta("2001", "occ:nh-1:2", 2),
        nativeDelta(
          "2002",
          "occ:nh-1:3",
          3,
          { moreRcmd: false, recommended: true },
          { moreRcmd: false },
        ),
      ],
    });

    const result = await applyNativeAppendedTracks();

    expect(result.inserted).toBe(2);
    expect(result.bindings).toEqual([
      { index: 2, mediaId: "occ:nh-1:2" },
      { index: 3, mediaId: "occ:nh-1:3" },
    ]);
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "1001", "2001", "2002"]);
    expect(queueEntries.value[2].context).toEqual(HEART_CONTEXT);
    expect(queueEntries.value[3].context).toEqual(HEART_CONTEXT);
    expect(queue.value[2]).toMatchObject({
      id: "2001",
      source: "netease",
      title: "Heart 2001",
      duration: 210_000,
      fee: 1,
      moreRcmd: true,
      algorithm: "Alg_2001",
      album: { id: "2", name: "专辑", cover: "https://cover.test/x.jpg" },
    });
    expect(queue.value[3]).toMatchObject({
      id: "2002",
      recommended: true,
      algorithm: "Alg_2002",
    });
    expect(queue.value[3].moreRcmd).toBeUndefined();

    const after = getPlaybackOccurrenceSnapshot();
    expect(after.keys.slice(0, 2)).toEqual(before.keys);
    expect(after.keys[2]).toBe("occ:nh-1:2");
    expect(after.keys[3]).toBe("occ:nh-1:3");
    expect(
      resolvePlaybackQueueIndex(queue.value, {
        mediaId: "occ:nh-1:3",
        queueIndex: 99,
        trackId: "2002",
      }),
    ).toBe(3);
    expect(ackNativeQueueDelta).toHaveBeenCalledWith({ revision: 7 });
    expect(loadTrack).not.toHaveBeenCalled();
  });

  it("重复响应与 ack 失败重放幂等，不重复插入且补确认", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    setQueue([track("1000")], HEART_CONTEXT);
    beginPlaybackOccurrence("token-0", 0, [trackIdentity(track("1000"))]);
    const response = {
      revision: 5,
      tracks: [nativeDelta("2001", "occ:nh-2:1", 1)],
    };
    nativeAppendedTracks.mockResolvedValue(response);

    // 首次 ack 失败：队列已落地但不丢响应，下次重放只补确认不重复插入
    ackNativeQueueDelta.mockRejectedValueOnce(new Error("bridge busy"));
    const first = await applyNativeAppendedTracks();
    expect(first.inserted).toBe(1);
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "2001"]);
    expect(ackNativeQueueDelta).toHaveBeenCalledTimes(1);

    const second = await applyNativeAppendedTracks();
    expect(second.inserted).toBe(0);
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "2001"]);
    expect(getPlaybackOccurrenceSnapshot().keys[1]).toBe("occ:nh-2:1");
    expect(ackNativeQueueDelta).toHaveBeenCalledTimes(2);
    expect(ackNativeQueueDelta).toHaveBeenLastCalledWith({ revision: 5 });

    // 同一响应再次重放（幂等确认）
    const third = await applyNativeAppendedTracks();
    expect(third.inserted).toBe(0);
    expect(queue.value).toHaveLength(2);
    expect(ackNativeQueueDelta).toHaveBeenCalledTimes(3);
  });

  it("队列下标重映射：前插后追加到队尾，不沿用旧 queueIndex", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    const shifted = [track("900"), track("1000"), track("1001")];
    setQueue(shifted, HEART_CONTEXT);
    useStatusStore().playIndex = 1;
    beginPlaybackOccurrence(
      "token-0",
      1,
      shifted.map((item) => trackIdentity(item)),
    );
    nativeAppendedTracks.mockResolvedValue({
      revision: 9,
      tracks: [nativeDelta("2001", "occ:nh-remap:3", 2)],
    });

    const result = await applyNativeAppendedTracks();

    expect(result.inserted).toBe(1);
    expect(result.bindings).toEqual([{ index: 3, mediaId: "occ:nh-remap:3" }]);
    expect(queue.value.map((item) => item.id)).toEqual(["900", "1000", "1001", "2001"]);
    expect(
      resolvePlaybackQueueIndex(queue.value, {
        mediaId: "occ:nh-remap:3",
        queueIndex: 2,
        trackId: "2001",
      }),
    ).toBe(3);
    expect(
      resolvePlaybackQueueIndex(queue.value, {
        mediaId: "occ:nh-remap:3",
        trackId: "2001",
      }),
    ).toBe(3);
    expect(ackNativeQueueDelta).toHaveBeenCalledWith({ revision: 9 });
  });

  it("WebView 重建后落地增量并保留追加 mediaId，原生仍停在旧曲也能接管", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    const restored = [track("1000"), track("1001")];
    setQueue(restored, HEART_CONTEXT);
    // 模拟页面重建：Pinia 从 IndexedDB 恢复队列，而播放身份注册表为空
    resetPlaybackOccurrence();
    nativeAppendedTracks.mockResolvedValue({
      revision: 12,
      tracks: [
        nativeDelta("2001", "occ:nh-rebuild:2", 2),
        nativeDelta("2002", "occ:nh-rebuild:3", 3),
      ],
    });

    const applied = await applyNativeAppendedTracks();
    expect(applied.inserted).toBe(2);
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "1001", "2001", "2002"]);
    const identities = queue.value.map((item) => trackIdentity(item));
    // 接管时原生停在重建前的旧曲目：锚点占下标 1，追加项仍保留各自 mediaId
    adoptPlaybackOccurrence("occ:old-1:1", 1, identities, applied.bindings);
    const snapshot = getPlaybackOccurrenceSnapshot();
    expect(snapshot.keys[1]).toBe("occ:old-1:1");
    expect(snapshot.keys[2]).toBe("occ:nh-rebuild:2");
    expect(snapshot.keys[3]).toBe("occ:nh-rebuild:3");
    expect(
      resolvePlaybackQueueIndex(queue.value, {
        mediaId: "occ:nh-rebuild:3",
        trackId: "2002",
      }),
    ).toBe(3);
    expect(
      resolvePlaybackQueueIndex(queue.value, {
        mediaId: "occ:old-1:1",
        queueIndex: 1,
        trackId: "1001",
      }),
    ).toBe(1);
    expect(loadTrack).not.toHaveBeenCalled();
  });

  it("请求期间切歌仍可落地，退出心动模式、清空或替换队列则放弃且不 ack", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    setQueue([track("1000"), track("1001")], HEART_CONTEXT);
    beginPlaybackOccurrence(
      "token-0",
      0,
      queue.value.map((item) => trackIdentity(item)),
    );
    const status = useStatusStore();

    // 1. 请求期间切歌（只改 playIndex，不改队列）不丢弃
    const switched = deferred<{ revision: number; tracks: Record<string, unknown>[] }>();
    nativeAppendedTracks.mockReturnValueOnce(switched.promise);
    const pendingSwitch = applyNativeAppendedTracks();
    status.playIndex = 1;
    switched.resolve({ revision: 2, tracks: [nativeDelta("2001", "occ:nh-3:2", 2)] });
    await expect(pendingSwitch).resolves.toMatchObject({ inserted: 1 });
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "1001", "2001"]);
    expect(ackNativeQueueDelta).toHaveBeenCalledTimes(1);

    // 2. 退出心动模式：放弃落地且不 ack
    ackNativeQueueDelta.mockClear();
    const exited = deferred<{ revision: number; tracks: Record<string, unknown>[] }>();
    nativeAppendedTracks.mockReturnValueOnce(exited.promise);
    const pendingExit = applyNativeAppendedTracks();
    status.heartMode = false;
    exited.resolve({ revision: 3, tracks: [nativeDelta("2002", "occ:nh-4:3", 3)] });
    await expect(pendingExit).resolves.toMatchObject({ inserted: 0 });
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "1001", "2001"]);
    expect(ackNativeQueueDelta).not.toHaveBeenCalled();

    // 3. 清空队列：放弃且不 ack
    status.heartMode = true;
    const cleared = deferred<{ revision: number; tracks: Record<string, unknown>[] }>();
    nativeAppendedTracks.mockReturnValueOnce(cleared.promise);
    const pendingClear = applyNativeAppendedTracks();
    clearQueue();
    cleared.resolve({ revision: 4, tracks: [nativeDelta("2003", "occ:nh-5:0", 0)] });
    await expect(pendingClear).resolves.toMatchObject({ inserted: 0 });
    expect(queue.value).toEqual([]);
    expect(ackNativeQueueDelta).not.toHaveBeenCalled();

    // 4. 替换队列：放弃且不 ack
    setQueue([track("1000")], HEART_CONTEXT);
    const replaced = deferred<{ revision: number; tracks: Record<string, unknown>[] }>();
    nativeAppendedTracks.mockReturnValueOnce(replaced.promise);
    const pendingReplace = applyNativeAppendedTracks();
    setQueue([track("x")], HEART_CONTEXT);
    replaced.resolve({ revision: 5, tracks: [nativeDelta("2004", "occ:nh-6:1", 1)] });
    await expect(pendingReplace).resolves.toMatchObject({ inserted: 0 });
    expect(queue.value.map((item) => item.id)).toEqual(["x"]);
    expect(ackNativeQueueDelta).not.toHaveBeenCalled();
  });

  it("过滤非法轨迹与已存在曲目，只精确确认已处理的 mediaId", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    setQueue([track("1000")], HEART_CONTEXT);
    beginPlaybackOccurrence("token-0", 0, [trackIdentity(track("1000"))]);
    nativeAppendedTracks.mockResolvedValue({
      revision: 6,
      tracks: [
        nativeDelta("1000", "occ:nh-7:1", 1), // 队列已有
        nativeDelta("2001", "occ:nh-7:2", 2, { itemKey: "netease||0||||wrong" }),
        nativeDelta("2002", "occ:nh-7:3", 3, { trackId: "9999" }),
        nativeDelta("2003", "occ:nh-7:4", 4),
      ],
    });

    const result = await applyNativeAppendedTracks();
    expect(result.inserted).toBe(1);
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "2003"]);
    expect(getPlaybackOccurrenceSnapshot().keys[1]).toBe("occ:nh-7:4");
    expect(ackNativeQueueDelta).toHaveBeenCalledWith({
      revision: 0,
      mediaIds: ["occ:nh-7:1", "occ:nh-7:4"],
    });
  });

  it("六条增量中三条队首或中段重复，只追加三首新曲并整批确认", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    const base = Array.from({ length: 151 }, (_, index) => track(String(1000 + index)));
    setQueue(base, HEART_CONTEXT);
    beginPlaybackOccurrence("token-0", 148, base.map(trackIdentity));
    nativeAppendedTracks.mockResolvedValue({
      revision: 6,
      tracks: [
        nativeDelta("2001", "occ:nh-mixed:151", 151),
        nativeDelta("1000", "occ:nh-mixed:152", 152),
        nativeDelta("1075", "occ:nh-mixed:153", 153),
        nativeDelta("2002", "occ:nh-mixed:154", 154),
        nativeDelta("2003", "occ:nh-mixed:155", 155),
        nativeDelta("1140", "occ:nh-mixed:156", 156),
      ],
    });

    const result = await applyNativeAppendedTracks();

    expect(result).toEqual({
      inserted: 3,
      bindings: [
        { index: 151, mediaId: "occ:nh-mixed:151" },
        { index: 152, mediaId: "occ:nh-mixed:154" },
        { index: 153, mediaId: "occ:nh-mixed:155" },
      ],
    });
    expect(queue.value).toHaveLength(154);
    expect(queue.value.slice(151).map((item) => item.id)).toEqual(["2001", "2002", "2003"]);
    expect(
      resolvePlaybackQueueIndex(queue.value, {
        mediaId: "occ:nh-mixed:154",
        queueIndex: 154,
        trackId: "2002",
      }),
    ).toBe(152);
    expect(ackNativeQueueDelta).toHaveBeenCalledWith({ revision: 6 });
    expect(loadTrack).not.toHaveBeenCalled();
  });

  it("解析失败项留待重放，两首合法曲目落地后精确确认且不重复插入", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    setQueue([track("1000")], HEART_CONTEXT);
    beginPlaybackOccurrence("token-0", 0, [trackIdentity(track("1000"))]);
    const malformed = nativeDelta("2001", "occ:nh-retry:1", 1, {}, { title: "" });
    const valid = [
      nativeDelta("2002", "occ:nh-retry:2", 2),
      nativeDelta("2003", "occ:nh-retry:3", 3),
    ];
    nativeAppendedTracks.mockResolvedValue({ revision: 3, tracks: [malformed, ...valid] });

    const first = await applyNativeAppendedTracks();
    expect(first.inserted).toBe(2);
    expect(ackNativeQueueDelta).toHaveBeenCalledWith({
      revision: 0,
      mediaIds: ["occ:nh-retry:2", "occ:nh-retry:3"],
    });

    ackNativeQueueDelta.mockClear();
    nativeAppendedTracks.mockResolvedValue({ revision: 3, tracks: [malformed] });
    const second = await applyNativeAppendedTracks();
    expect(second.inserted).toBe(0);
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "2002", "2003"]);
    expect(ackNativeQueueDelta).not.toHaveBeenCalled();

    nativeAppendedTracks.mockResolvedValue({
      revision: 3,
      tracks: [nativeDelta("2001", "occ:nh-retry:1", 1)],
    });
    const repaired = await applyNativeAppendedTracks();
    expect(repaired.inserted).toBe(1);
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "2002", "2003", "2001"]);
    expect(ackNativeQueueDelta).toHaveBeenCalledWith({ revision: 3 });
  });

  it("部分响应确认失败后重放，只补精确确认且不重复插入", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    setQueue([track("1000")], HEART_CONTEXT);
    beginPlaybackOccurrence("token-0", 0, [trackIdentity(track("1000"))]);
    nativeAppendedTracks.mockResolvedValue({
      revision: 2,
      tracks: [
        nativeDelta("2001", "occ:nh-partial:1", 1, {}, { title: "" }),
        nativeDelta("2002", "occ:nh-partial:2", 2),
      ],
    });
    ackNativeQueueDelta.mockRejectedValueOnce(new Error("bridge busy"));

    expect((await applyNativeAppendedTracks()).inserted).toBe(1);
    expect((await applyNativeAppendedTracks()).inserted).toBe(0);
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "2002"]);
    expect(ackNativeQueueDelta).toHaveBeenCalledTimes(2);
    expect(ackNativeQueueDelta).toHaveBeenNthCalledWith(1, {
      revision: 0,
      mediaIds: ["occ:nh-partial:2"],
    });
    expect(ackNativeQueueDelta).toHaveBeenNthCalledWith(2, {
      revision: 0,
      mediaIds: ["occ:nh-partial:2"],
    });
  });

  it("全部已存在或已绑定的增量不插入，仍整批确认", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    const base = [track("1000"), track("1001")];
    setQueue(base, HEART_CONTEXT);
    beginPlaybackOccurrence("token-0", 0, base.map(trackIdentity));
    nativeAppendedTracks.mockResolvedValue({
      revision: 2,
      tracks: [
        nativeDelta("1000", "occ:nh-duplicate:2", 2),
        nativeDelta("1001", getPlaybackOccurrenceSnapshot().keys[1], 3, {}, { title: "" }),
      ],
    });

    expect(await applyNativeAppendedTracks()).toEqual({ inserted: 0, bindings: [] });
    expect(queue.value).toHaveLength(2);
    expect(ackNativeQueueDelta).toHaveBeenCalledWith({ revision: 2 });
  });

  it("空增量响应不插入曲目，允许确认其有效 revision", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    setQueue([track("1000")], HEART_CONTEXT);
    nativeAppendedTracks.mockResolvedValue({ revision: 2, tracks: [] });

    expect(await applyNativeAppendedTracks()).toEqual({ inserted: 0, bindings: [] });
    expect(queue.value).toHaveLength(1);
    expect(ackNativeQueueDelta).toHaveBeenCalledWith({ revision: 2 });
  });

  it("非法 mediaId 不落地也不确认，只确认同时返回的合法条目", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    setQueue([track("1000")], HEART_CONTEXT);
    const invalid = [
      nativeDelta("2001", "", 1),
      nativeDelta("2002", "   ", 2),
      nativeDelta("2003", "unused", 3, { mediaId: 7 }),
    ];
    nativeAppendedTracks.mockResolvedValue({
      revision: 4,
      tracks: [...invalid, nativeDelta("2004", "occ:nh-valid:4", 4)],
    });

    expect((await applyNativeAppendedTracks()).inserted).toBe(1);
    expect(queue.value.map((item) => item.id)).toEqual(["1000", "2004"]);
    expect(ackNativeQueueDelta).toHaveBeenCalledWith({ revision: 0, mediaIds: ["occ:nh-valid:4"] });

    ackNativeQueueDelta.mockClear();
    nativeAppendedTracks.mockResolvedValue({ revision: 4, tracks: invalid });
    expect((await applyNativeAppendedTracks()).inserted).toBe(0);
    expect(ackNativeQueueDelta).not.toHaveBeenCalled();
  });

  it("超过单次处理上限的响应只确认实际落地的后 64 条，保留未处理前缀", async () => {
    const { applyNativeAppendedTracks } = await import("./nativeQueueDelta");
    setQueue([track("1000")], HEART_CONTEXT);
    const deltas = Array.from({ length: 65 }, (_, index) =>
      nativeDelta(String(2000 + index), `occ:nh-bound:${index + 1}`, index + 1),
    );
    nativeAppendedTracks.mockResolvedValue({ revision: 65, tracks: deltas });

    expect((await applyNativeAppendedTracks()).inserted).toBe(64);
    expect(queue.value).toHaveLength(65);
    expect(queue.value.some((item) => item.id === "2000")).toBe(false);
    expect(ackNativeQueueDelta).toHaveBeenCalledWith({
      revision: 0,
      mediaIds: deltas.slice(1).map((delta) => delta.mediaId),
    });
  });
});
