import { beforeEach, describe, expect, it } from "vitest";
import {
  adoptPlaybackOccurrence,
  beginPlaybackOccurrence,
  getPlaybackOccurrenceSnapshot,
  parsePlaybackOccurrenceIndex,
  resolvePlaybackQueueIndex,
  syncPlaybackOccurrenceQueue,
} from "./playbackOccurrence";

const identities = ["local||0||||a", "local||0||||a", "local||0||||b"];
const tracks = [{ id: "a" }, { id: "a" }, { id: "b" }];

describe("原生播放窗口的队列位置身份", () => {
  beforeEach(() => {
    beginPlaybackOccurrence("token", 0, []);
  });

  it("重复曲目按位置拿到不同的 mediaId，根曲目沿用装载 token", () => {
    beginPlaybackOccurrence("token", 0, identities);
    const snapshot = getPlaybackOccurrenceSnapshot();

    expect(snapshot.keys[0]).toBe("token");
    expect(snapshot.keys[1]).not.toBe(snapshot.keys[0]);
    expect(snapshot.keys[2]).not.toBe(snapshot.keys[1]);
    expect(snapshot.keys[1]).not.toBe(snapshot.keys[2]);
    expect(parsePlaybackOccurrenceIndex(snapshot.keys[1])).toBe(1);
    expect(parsePlaybackOccurrenceIndex(snapshot.keys[2])).toBe(2);
    expect(resolvePlaybackQueueIndex(tracks, { mediaId: snapshot.keys[1] })).toBe(1);
    expect(resolvePlaybackQueueIndex(tracks, { mediaId: snapshot.keys[2] })).toBe(2);
  });

  it("重复曲目的旧事件不能用曲目 id 猜测首个位置", () => {
    beginPlaybackOccurrence("token", 0, identities);
    expect(resolvePlaybackQueueIndex(tracks, { mediaId: "a", trackId: "a" })).toBe(-1);
  });

  it("注册表建立时以 mediaId 映射为准；尚未建立时才用原生下标与曲目 id 校验", () => {
    beginPlaybackOccurrence("token", 0, identities);
    const keys = getPlaybackOccurrenceSnapshot().keys;
    expect(
      resolvePlaybackQueueIndex(tracks, { mediaId: keys[1], queueIndex: 2, trackId: "a" }),
    ).toBe(1);
    beginPlaybackOccurrence("token", 0, []);
    expect(
      resolvePlaybackQueueIndex(tracks, { mediaId: "legacy", queueIndex: 1, trackId: "a" }),
    ).toBe(1);
    expect(
      resolvePlaybackQueueIndex(tracks, { mediaId: "legacy", queueIndex: 1, trackId: "b" }),
    ).toBe(-1);
  });

  it("元数据更新不改身份；队列结构变化时保留锚点并让旧位置身份失效", () => {
    beginPlaybackOccurrence("token", 0, identities);
    const before = getPlaybackOccurrenceSnapshot();
    expect(syncPlaybackOccurrenceQueue(identities, 0)).toBe(false);
    expect(getPlaybackOccurrenceSnapshot().keys).toEqual(before.keys);

    // 正在播的根曲目 A 从下标 0 被挤到下标 1，锚点身份保留，其余位置换发新身份
    const inserted = ["local||0||||c", ...identities];
    expect(syncPlaybackOccurrenceQueue(inserted, 1)).toBe(true);
    const after = getPlaybackOccurrenceSnapshot();
    expect(after.keys[1]).toBe(before.keys[0]);
    expect(after.activeKey).toBe(before.keys[0]);
    expect(after.keys[2]).not.toBe(before.keys[1]);
    expect(resolvePlaybackQueueIndex([{ id: "c" }, ...tracks], { mediaId: before.keys[1] })).toBe(
      -1,
    );
    expect(
      resolvePlaybackQueueIndex([{ id: "c" }, ...tracks], {
        mediaId: before.keys[1],
        queueIndex: 2,
        trackId: "a",
      }),
    ).toBe(-1);
    expect(resolvePlaybackQueueIndex([{ id: "c" }, ...tracks], { mediaId: after.keys[2] })).toBe(2);
  });

  it("页面重建后按原生 mediaId 与当前队列下标恢复映射，指向别的下标时拒绝", () => {
    adoptPlaybackOccurrence("occ:old-1:1", 1, identities);
    expect(resolvePlaybackQueueIndex(tracks, { mediaId: "occ:old-1:1", trackId: "a" })).toBe(1);
    expect(resolvePlaybackQueueIndex(tracks, { mediaId: "occ:old-1:1", trackId: "b" })).toBe(-1);
    // 队列改序后旧 occurrence key 只能跟随锚点，不能被当成新队列的同下标项
    const reordered = ["local||0||||b", "local||0||||a", "local||0||||a"];
    const reorderedTracks = [{ id: "b" }, { id: "a" }, { id: "a" }];
    expect(syncPlaybackOccurrenceQueue(reordered, 2)).toBe(true);
    expect(
      resolvePlaybackQueueIndex(reorderedTracks, { mediaId: "occ:old-1:1", trackId: "a" }),
    ).toBe(2);
    expect(
      resolvePlaybackQueueIndex(reorderedTracks, { mediaId: "occ:old-1:1", trackId: "b" }),
    ).toBe(-1);
  });
});
