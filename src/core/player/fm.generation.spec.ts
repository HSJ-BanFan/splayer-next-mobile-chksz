import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  status: { fmOptions: undefined as { mode?: string; submode?: string } | undefined },
  submitFmTrash: vi.fn(),
  fetchPersonalFm: vi.fn(),
}));

vi.mock("@/stores/status", () => ({ useStatusStore: () => mocks.status }));
vi.mock("@/apis/recommend/netease", () => ({
  fetchPersonalFm: mocks.fetchPersonalFm,
  submitFmTrash: mocks.submitFmTrash,
}));

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const tracks = (prefix: string, count = 2): Track[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index + 1}`,
    title: `${prefix}-${index + 1}`,
  })) as unknown as Track[];

/** 重新加载 FM 状态机，避免池内容跨测试残留 */
const loadFm = async () => {
  vi.resetModules();
  return import("./fm");
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.status.fmOptions = undefined;
  mocks.fetchPersonalFm.mockResolvedValue([]);
});

describe("私人 FM 异步代次", () => {
  it("切换模式后旧拉取响应不污染新池，也不改变旧调用的结果", async () => {
    const oldFetch = deferred<Track[]>();
    const newFetch = deferred<Track[]>();
    mocks.fetchPersonalFm
      .mockImplementationOnce(() => oldFetch.promise)
      .mockImplementationOnce(() => newFetch.promise);
    const fm = await loadFm();

    const staleStart = fm.start({ mode: "FOCUS" as never });
    await Promise.resolve();
    expect(mocks.fetchPersonalFm).toHaveBeenCalledTimes(1);

    const freshStart = fm.start({ mode: "DEFAULT" as never });
    await Promise.resolve();
    expect(mocks.fetchPersonalFm).toHaveBeenCalledTimes(2);
    expect(mocks.fetchPersonalFm).toHaveBeenLastCalledWith({ mode: "DEFAULT" });

    const fresh = tracks("fresh");
    newFetch.resolve(fresh);
    await expect(freshStart).resolves.toBe(fresh[0]);

    const stale = tracks("stale");
    oldFetch.resolve(stale);
    await expect(staleStart).resolves.toBeNull();
    expect(fm.current()).toBe(fresh[0]);
    expect(fm.hasTracks()).toBe(true);
  });

  it("推进请求在途时切换模式，旧响应晚到不会覆盖或弹出新池曲目", async () => {
    const oldFetch = deferred<Track[]>();
    const newFetch = deferred<Track[]>();
    const first = tracks("first", 1);
    mocks.fetchPersonalFm
      .mockImplementationOnce(() => Promise.resolve(first))
      .mockImplementationOnce(() => oldFetch.promise)
      .mockImplementationOnce(() => newFetch.promise);
    const fm = await loadFm();

    await expect(fm.start({ mode: "FOCUS" as never })).resolves.toBe(first[0]);
    const advancing = fm.next();
    await Promise.resolve();
    expect(mocks.fetchPersonalFm).toHaveBeenCalledTimes(2);

    const fresh = tracks("fresh");
    const restarting = fm.start({ mode: "DEFAULT" as never });
    await Promise.resolve();
    expect(mocks.fetchPersonalFm).toHaveBeenCalledTimes(3);
    newFetch.resolve(fresh);
    await expect(restarting).resolves.toBe(fresh[0]);

    const stale = tracks("stale");
    oldFetch.resolve(stale);
    await expect(advancing).resolves.toBeNull();
    expect(fm.current()).toBe(fresh[0]);
    await expect(fm.next()).resolves.toBe(fresh[1]);
  });

  it("被作废的旧拉取失败保持静默，不影响新池", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const oldFetch = deferred<Track[]>();
    const newFetch = deferred<Track[]>();
    mocks.fetchPersonalFm
      .mockImplementationOnce(() => oldFetch.promise)
      .mockImplementationOnce(() => newFetch.promise);
    const fm = await loadFm();

    const staleStart = fm.start({ mode: "FOCUS" as never });
    await Promise.resolve();
    const fresh = tracks("fresh");
    const freshStart = fm.start({ mode: "DEFAULT" as never });
    await Promise.resolve();
    newFetch.resolve(fresh);
    await expect(freshStart).resolves.toBe(fresh[0]);

    oldFetch.reject(new Error("stale transport failed"));
    await expect(staleStart).resolves.toBeNull();
    expect(log).not.toHaveBeenCalled();
    expect(fm.current()).toBe(fresh[0]);
    log.mockRestore();
  });
});
