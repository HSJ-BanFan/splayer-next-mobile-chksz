import type { VueWrapper } from "@vue/test-utils";
import { flushPromises, mount } from "@vue/test-utils";
import type { LyricLine } from "lyric-kit";
import type {
  NowPlayingLyricOffsetSync,
  NowPlayingPositionSync,
  NowPlayingSnapshot,
} from "@shared/types/nowPlaying";
import type { Track } from "@shared/types/player";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent } from "vue";

import { getNowPlayingCurrentMs, useNowPlayingSync } from "./useNowPlayingSync";
import type { NowPlayingSync } from "./useNowPlayingSync";

type SnapshotListener = (snap: NowPlayingSnapshot) => void;
type PositionListener = (data: NowPlayingPositionSync) => void;
type OffsetListener = (data: NowPlayingLyricOffsetSync) => void;

/**
 * 构造主进程现在的播放 API 替身，记录订阅并在测试中手动推送事件
 * @param snapshot - requestSnapshot 返回的挂起或已决 Promise
 * @returns 替身 API、取消计数、事件推送方法与当前订阅数
 */
const createNowPlayingMock = (snapshot: Promise<NowPlayingSnapshot>) => {
  const lyricListeners = new Set<SnapshotListener>();
  const positionListeners = new Set<PositionListener>();
  const offsetListeners = new Set<OffsetListener>();
  const off = { lyric: vi.fn(), position: vi.fn(), offset: vi.fn() };

  const api = {
    requestSnapshot: vi.fn(() => snapshot),
    onLyricChange: vi.fn((listener: SnapshotListener) => {
      lyricListeners.add(listener);
      return () => {
        lyricListeners.delete(listener);
        off.lyric();
      };
    }),
    onPositionSync: vi.fn((listener: PositionListener) => {
      positionListeners.add(listener);
      return () => {
        positionListeners.delete(listener);
        off.position();
      };
    }),
    onLyricOffsetChange: vi.fn((listener: OffsetListener) => {
      offsetListeners.add(listener);
      return () => {
        offsetListeners.delete(listener);
        off.offset();
      };
    }),
  };

  return {
    api,
    off,
    emitLyricChange: (value: NowPlayingSnapshot): void => {
      for (const listener of [...lyricListeners]) listener(value);
    },
    emitPositionSync: (value: NowPlayingPositionSync): void => {
      for (const listener of [...positionListeners]) listener(value);
    },
    emitLyricOffsetChange: (value: NowPlayingLyricOffsetSync): void => {
      for (const listener of [...offsetListeners]) listener(value);
    },
    subscriberCounts: () => ({
      lyric: lyricListeners.size,
      position: positionListeners.size,
      offset: offsetListeners.size,
    }),
  };
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

/**
 * 构造可手动决议的 Promise，用于模拟快照请求的等待窗口
 * @returns promise 与 resolve/reject 控制函数
 */
const createDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/**
 * 构造测试用歌词行
 * @param word - 歌词文本
 * @param startTime - 行起始时间（ms）
 * @param endTime - 行结束时间（ms）
 * @param isBG - 是否为背景歌词行
 * @returns 歌词行
 */
const makeLine = (word: string, startTime: number, endTime: number, isBG = false): LyricLine => ({
  words: [{ word, startTime, endTime }],
  translatedLyric: "",
  romanLyric: "",
  startTime,
  endTime,
  isBG,
  isDuet: false,
});

/**
 * 构造测试用曲目
 * @param id - 曲目 id
 * @param duration - 时长（ms）
 * @returns 曲目
 */
const makeTrack = (id: string, duration = 60000): Track => ({
  id,
  source: "local",
  title: id,
  artists: [{ name: "tester" }],
  duration,
});

/**
 * 构造完整的播放快照，默认是暂停在 track-a 开头
 * @param overrides - 需要覆盖的快照字段
 * @returns 播放快照
 */
const makeSnapshot = (overrides: Partial<NowPlayingSnapshot> = {}): NowPlayingSnapshot => ({
  track: makeTrack("track-a"),
  lyric: [makeLine("line-0", 0, 1000), makeLine("line-1", 1000, 2000)],
  source: { source: "embedded", format: "ttml", wordTimed: false },
  position: 0,
  playing: false,
  state: "paused",
  speed: 1,
  lyricOffsetMs: 0,
  sendTimestamp: Date.now(),
  ...overrides,
});

/** 当前模拟的页面可见性 */
let visibilityState: DocumentVisibilityState = "visible";
/** 待执行的 RAF 回调 */
let rafCallbacks = new Map<number, FrameRequestCallback>();
let nextRafId = 1;
let requestRaf: ReturnType<typeof vi.fn>;
let cancelRaf: ReturnType<typeof vi.fn>;
let mountedWrappers: VueWrapper[] = [];

/**
 * 覆写 document 的可见性读取器，模拟浏览器页面隐藏
 * @param state - 初始可见性状态
 */
const installVisibility = (state: DocumentVisibilityState): void => {
  visibilityState = state;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => visibilityState !== "visible",
  });
};

/**
 * 切换页面可见性并派发 visibilitychange
 * @param state - 目标可见性状态
 */
const setVisibility = (state: "visible" | "hidden"): void => {
  visibilityState = state;
  document.dispatchEvent(new Event("visibilitychange"));
};

/**
 * 用替身 API 挂载同步组合式函数
 * @param snapshot - requestSnapshot 返回的 Promise
 * @returns 替身与 requestSnapshot 的调用记录
 */
const stubNowPlaying = (snapshot: Promise<NowPlayingSnapshot>) => {
  const mock = createNowPlayingMock(snapshot);
  vi.stubGlobal("api", { nowPlaying: mock.api });
  return mock;
};

/**
 * 在最小宿主组件中挂载同步组合式函数
 * @param pickIndex - 当前行选择函数
 * @returns 宿主包装器与同步状态
 */
const mountSync = (pickIndex: (lyric: LyricLine[], time: number) => number = () => 0) => {
  let sync: NowPlayingSync | undefined;
  const wrapper = mount(
    defineComponent({
      setup() {
        sync = useNowPlayingSync({ pickIndex, logTag: "test-sync" });
        return () => null;
      },
    }),
  );
  mountedWrappers.push(wrapper);
  if (!sync) throw new Error("useNowPlayingSync 未初始化");
  return { wrapper, sync };
};

/**
 * 卸载宿主组件并从清理列表移除
 * @param wrapper - 宿主包装器
 */
const unmount = (wrapper: VueWrapper): void => {
  mountedWrappers = mountedWrappers.filter((item) => item !== wrapper);
  wrapper.unmount();
};

/**
 * 取出并执行最早排队的 RAF 回调
 * @returns 没有待执行回调时为 false
 */
const runNextFrame = (): boolean => {
  const next = rafCallbacks.entries().next();
  if (next.done) return false;
  const [id, callback] = next.value;
  rafCallbacks.delete(id);
  callback(performance.now());
  return true;
};

beforeEach(() => {
  rafCallbacks = new Map();
  nextRafId = 1;
  requestRaf = vi.fn((callback: FrameRequestCallback) => {
    const id = nextRafId++;
    rafCallbacks.set(id, callback);
    return id;
  });
  cancelRaf = vi.fn((id: number) => {
    rafCallbacks.delete(id);
  });
  vi.stubGlobal("requestAnimationFrame", requestRaf);
  vi.stubGlobal("cancelAnimationFrame", cancelRaf);
  installVisibility("visible");
});

afterEach(() => {
  for (const wrapper of mountedWrappers) wrapper.unmount();
  mountedWrappers = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "visibilityState");
  Reflect.deleteProperty(document, "hidden");
});

describe("首次快照订阅与实时事件对账", () => {
  it("挂载即订阅，等待期间的歌词事件不被迟到的旧快照覆盖", async () => {
    const deferred = createDeferred<NowPlayingSnapshot>();
    const nowPlaying = stubNowPlaying(deferred.promise);
    const pickIndex = vi.fn((_lyric: LyricLine[], _time: number) => 0);
    const { wrapper, sync } = mountSync(pickIndex);

    expect(nowPlaying.api.requestSnapshot).toHaveBeenCalledTimes(1);
    expect(nowPlaying.subscriberCounts()).toEqual({ lyric: 1, position: 1, offset: 1 });
    expect(sync.track.value).toBeNull();

    const freshTrack = makeTrack("fresh");
    nowPlaying.emitLyricChange(
      makeSnapshot({
        track: freshTrack,
        lyric: [makeLine("fresh", 0, 3000)],
        source: { source: "online", format: "ttml", wordTimed: true },
        position: 2000,
        playing: true,
        state: "playing",
        sendTimestamp: Date.now(),
      }),
    );

    expect(sync.track.value).toBe(freshTrack);
    expect(sync.wordTimed.value).toBe(true);
    expect(sync.playing.value).toBe(true);

    deferred.resolve(
      makeSnapshot({
        track: makeTrack("stale"),
        lyric: [makeLine("stale", 0, 1000)],
        source: { source: "embedded", format: "ttml", wordTimed: false },
        position: 0,
        playing: false,
      }),
    );
    await flushPromises();

    expect(sync.track.value).toBe(freshTrack);
    expect(sync.lyric.value.map((line) => line.words[0].word)).toEqual(["fresh"]);
    expect(sync.wordTimed.value).toBe(true);
    expect(sync.playing.value).toBe(true);
    expect(nowPlaying.subscriberCounts()).toEqual({ lyric: 1, position: 1, offset: 1 });
    unmount(wrapper);
  });

  it("等待期间的歌词偏移不会被首次快照覆盖", async () => {
    const deferred = createDeferred<NowPlayingSnapshot>();
    const nowPlaying = stubNowPlaying(deferred.promise);
    const { wrapper, sync } = mountSync();

    nowPlaying.emitLyricOffsetChange({ trackId: "track-a", offsetMs: 250 });
    expect(getNowPlayingCurrentMs()).toBe(250);

    deferred.resolve(makeSnapshot({ position: 1000, playing: false, lyricOffsetMs: 0 }));
    await flushPromises();

    expect(sync.track.value?.id).toBe("track-a");
    expect(sync.lyric.value).toHaveLength(2);
    expect(getNowPlayingCurrentMs()).toBe(1250);
    unmount(wrapper);
  });

  it("等待期间的位置同步优先于快照里的旧锚点", async () => {
    const deferred = createDeferred<NowPlayingSnapshot>();
    const nowPlaying = stubNowPlaying(deferred.promise);
    const { wrapper, sync } = mountSync();

    nowPlaying.emitPositionSync({
      position: 5000,
      playing: true,
      state: "playing",
      speed: 1,
      sendTimestamp: Date.now(),
    });
    expect(sync.playing.value).toBe(true);
    expect(getNowPlayingCurrentMs()).toBeGreaterThanOrEqual(5000);

    deferred.resolve(
      makeSnapshot({
        track: makeTrack("older"),
        position: 1000,
        playing: false,
        state: "paused",
        sendTimestamp: Date.now(),
      }),
    );
    await flushPromises();

    expect(sync.playing.value).toBe(true);
    expect(getNowPlayingCurrentMs()).toBeGreaterThanOrEqual(5000);
    expect(sync.track.value?.id).toBe("older");
    expect(sync.lyric.value).toHaveLength(2);
    unmount(wrapper);
  });

  it("没有实时事件时完整应用首次快照并调度同步帧", async () => {
    const deferred = createDeferred<NowPlayingSnapshot>();
    stubNowPlaying(deferred.promise);
    const pickedIndex = 1;
    const pickIndex = vi.fn((_lyric: LyricLine[], _time: number) => pickedIndex);
    const { wrapper, sync } = mountSync(pickIndex);
    expect(requestRaf).not.toHaveBeenCalled();

    deferred.resolve(
      makeSnapshot({
        track: makeTrack("track-a", 60000),
        lyric: [
          makeLine("main-0", 0, 1000),
          makeLine("bg", 0, 1000, true),
          makeLine("main-1", 1000, 2000),
        ],
        source: { source: "embedded", format: "ttml", wordTimed: true },
        position: 1000,
        playing: false,
        state: "paused",
        lyricOffsetMs: 50,
      }),
    );
    await flushPromises();

    expect(sync.track.value?.id).toBe("track-a");
    expect(sync.lyric.value.map((line) => line.words[0].word)).toEqual(["main-0", "main-1"]);
    expect(sync.wordTimed.value).toBe(true);
    expect(sync.primaryIndex.value).toBe(-1);
    expect(getNowPlayingCurrentMs()).toBe(1050);
    expect(requestRaf).toHaveBeenCalledTimes(1);

    expect(runNextFrame()).toBe(true);
    expect(pickIndex).toHaveBeenCalledTimes(1);
    expect(pickIndex.mock.calls[0][1]).toBe(1050);
    expect(sync.primaryIndex.value).toBe(1);
    expect(requestRaf).toHaveBeenCalledTimes(1);
    expect(rafCallbacks.size).toBe(0);
    unmount(wrapper);
  });
});

describe("卸载竞态与自续 RAF", () => {
  it("等待快照期间卸载会取消订阅、丢弃快照且不启动 RAF", async () => {
    const deferred = createDeferred<NowPlayingSnapshot>();
    const nowPlaying = stubNowPlaying(deferred.promise);
    const { wrapper, sync } = mountSync();
    expect(nowPlaying.subscriberCounts()).toEqual({ lyric: 1, position: 1, offset: 1 });

    unmount(wrapper);
    expect(nowPlaying.off.lyric).toHaveBeenCalledTimes(1);
    expect(nowPlaying.off.position).toHaveBeenCalledTimes(1);
    expect(nowPlaying.off.offset).toHaveBeenCalledTimes(1);
    expect(nowPlaying.subscriberCounts()).toEqual({ lyric: 0, position: 0, offset: 0 });

    deferred.resolve(
      makeSnapshot({
        track: makeTrack("late"),
        position: 3000,
        playing: true,
        state: "playing",
      }),
    );
    await flushPromises();

    expect(sync.track.value).toBeNull();
    expect(sync.lyric.value).toEqual([]);
    expect(sync.playing.value).toBe(false);
    expect(requestRaf).not.toHaveBeenCalled();
    expect(nowPlaying.subscriberCounts()).toEqual({ lyric: 0, position: 0, offset: 0 });
  });

  it("快照请求失败时记录错误且只同步一帧", async () => {
    const deferred = createDeferred<NowPlayingSnapshot>();
    stubNowPlaying(deferred.promise);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { wrapper, sync } = mountSync();

    deferred.reject(new Error("boom"));
    await flushPromises();

    expect(errorSpy).toHaveBeenCalledWith("[test-sync] requestSnapshot failed", expect.any(Error));
    expect(sync.track.value).toBeNull();
    expect(requestRaf).toHaveBeenCalledTimes(1);
    expect(runNextFrame()).toBe(true);
    expect(requestRaf).toHaveBeenCalledTimes(1);
    unmount(wrapper);
  });

  it("播放中卸载会取消待执行 RAF，旧帧回调不再续帧", async () => {
    const deferred = createDeferred<NowPlayingSnapshot>();
    stubNowPlaying(deferred.promise);
    const pickIndex = vi.fn(() => 0);
    const { wrapper } = mountSync(pickIndex);

    deferred.resolve(makeSnapshot({ playing: true, state: "playing", position: 1000 }));
    await flushPromises();
    expect(requestRaf).toHaveBeenCalledTimes(1);
    expect(rafCallbacks.size).toBe(1);

    const pending = rafCallbacks.entries().next();
    expect(pending.done).toBe(false);
    if (pending.done) return;
    const [pendingId, pendingCallback] = pending.value;

    unmount(wrapper);
    expect(cancelRaf).toHaveBeenCalledWith(pendingId);
    expect(rafCallbacks.size).toBe(0);

    pendingCallback(performance.now());
    expect(pickIndex).not.toHaveBeenCalled();
    expect(requestRaf).toHaveBeenCalledTimes(1);
  });
});

describe("页面可见性门控 RAF", () => {
  it("页面隐藏时停止 RAF，恢复可见后立即对账并续帧", async () => {
    const deferred = createDeferred<NowPlayingSnapshot>();
    const nowPlaying = stubNowPlaying(deferred.promise);
    const pickIndex = vi.fn((_lyric: LyricLine[], _time: number) => 0);
    const { wrapper, sync } = mountSync(pickIndex);

    deferred.resolve(
      makeSnapshot({
        playing: true,
        state: "playing",
        position: 1000,
        sendTimestamp: Date.now(),
      }),
    );
    await flushPromises();
    expect(requestRaf).toHaveBeenCalledTimes(1);

    expect(runNextFrame()).toBe(true);
    expect(requestRaf).toHaveBeenCalledTimes(2);
    expect(rafCallbacks.size).toBe(1);

    setVisibility("hidden");
    expect(cancelRaf).toHaveBeenCalledTimes(1);
    expect(rafCallbacks.size).toBe(0);

    nowPlaying.emitPositionSync({
      position: 4000,
      playing: true,
      state: "playing",
      speed: 1,
      sendTimestamp: Date.now(),
    });
    expect(requestRaf).toHaveBeenCalledTimes(2);
    expect(rafCallbacks.size).toBe(0);

    const callsBeforeVisible = pickIndex.mock.calls.length;
    setVisibility("visible");
    expect(pickIndex.mock.calls.length).toBeGreaterThan(callsBeforeVisible);
    expect(requestRaf).toHaveBeenCalledTimes(3);
    expect(rafCallbacks.size).toBe(1);
    const resumedTime = pickIndex.mock.calls.at(-1)?.[1] ?? -1;
    expect(resumedTime).toBeGreaterThanOrEqual(4000);

    expect(runNextFrame()).toBe(true);
    expect(requestRaf).toHaveBeenCalledTimes(4);
    expect(sync.playing.value).toBe(true);
    unmount(wrapper);
  });

  it("挂载时页面已隐藏则不启动 RAF，恢复可见后再同步", async () => {
    installVisibility("hidden");
    const deferred = createDeferred<NowPlayingSnapshot>();
    stubNowPlaying(deferred.promise);
    let pickedIndex = 3;
    const pickIndex = vi.fn((_lyric: LyricLine[], _time: number) => pickedIndex);
    const { wrapper, sync } = mountSync(pickIndex);

    deferred.resolve(
      makeSnapshot({
        position: 2000,
        playing: true,
        state: "playing",
        sendTimestamp: Date.now(),
      }),
    );
    await flushPromises();

    expect(getNowPlayingCurrentMs()).toBeGreaterThanOrEqual(2000);
    expect(requestRaf).not.toHaveBeenCalled();
    expect(rafCallbacks.size).toBe(0);
    expect(pickIndex).not.toHaveBeenCalled();
    expect(sync.primaryIndex.value).toBe(-1);

    setVisibility("visible");
    expect(pickIndex).toHaveBeenCalledTimes(1);
    expect(sync.primaryIndex.value).toBe(3);
    expect(requestRaf).toHaveBeenCalledTimes(1);

    pickedIndex = 1;
    expect(runNextFrame()).toBe(true);
    expect(pickIndex.mock.calls.length).toBe(2);
    expect(sync.primaryIndex.value).toBe(1);
    expect(requestRaf).toHaveBeenCalledTimes(2);
    unmount(wrapper);
  });
});

describe("位置同步与歌词偏移重算", () => {
  it("偏移变化和暂停位置同步会立即重算时间与主行", async () => {
    const deferred = createDeferred<NowPlayingSnapshot>();
    const nowPlaying = stubNowPlaying(deferred.promise);
    let pickedIndex = 0;
    const pickIndex = vi.fn((_lyric: LyricLine[], _time: number) => pickedIndex);
    const { wrapper, sync } = mountSync(pickIndex);

    deferred.resolve(makeSnapshot({ position: 1000, lyricOffsetMs: 100 }));
    await flushPromises();
    expect(getNowPlayingCurrentMs()).toBe(1100);
    expect(runNextFrame()).toBe(true);
    expect(pickIndex.mock.calls.at(-1)?.[1]).toBe(1100);
    expect(sync.primaryIndex.value).toBe(0);

    pickedIndex = 1;
    nowPlaying.emitLyricOffsetChange({ trackId: "track-a", offsetMs: 300 });
    expect(getNowPlayingCurrentMs()).toBe(1300);
    expect(pickIndex.mock.calls.at(-1)?.[1]).toBe(1300);
    expect(sync.primaryIndex.value).toBe(1);

    nowPlaying.emitPositionSync({
      position: 2000,
      playing: false,
      state: "paused",
      speed: 1,
      sendTimestamp: Date.now(),
    });
    expect(getNowPlayingCurrentMs()).toBe(2300);
    expect(sync.playing.value).toBe(false);
    expect(requestRaf).toHaveBeenCalledTimes(2);

    expect(runNextFrame()).toBe(true);
    expect(pickIndex.mock.calls.at(-1)?.[1]).toBe(2300);
    expect(requestRaf).toHaveBeenCalledTimes(2);
    unmount(wrapper);
  });
});
