import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, reactive } from "vue";
import type { CoverItem } from "@/types/artist";

const mocks = vi.hoisted(() => ({
  user: { isLoggedIn: false },
  recommend: vi.fn<() => Promise<CoverItem[]>>(),
  radar: vi.fn<() => Promise<CoverItem[]>>(),
  artists: vi.fn<() => Promise<CoverItem[]>>(),
  albums: vi.fn<() => Promise<CoverItem[]>>(),
}));

vi.mock("@/stores/user", () => ({ useUserStore: () => mocks.user }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/apis/recommend/netease", () => ({
  fetchRecommendPlaylists: mocks.recommend,
  fetchRadarPlaylists: mocks.radar,
  fetchArtists: mocks.artists,
  fetchNewAlbums: mocks.albums,
}));

const card: CoverItem = { id: "1", title: "恢复后的推荐", trackCount: 1 };
const requests = [mocks.recommend, mocks.radar, mocks.artists, mocks.albums];
const scopes: ReturnType<typeof effectScope>[] = [];
let now: number;

/**
 * 在独立页面作用域中创建首页推荐，保留模块缓存以模拟重新进入
 * @returns 首页推荐状态和页面作用域
 */
const createDiscover = async () => {
  const { useHomeDiscover } = await import("./useHomeDiscover");
  const scope = effectScope();
  scopes.push(scope);
  return { scope, home: scope.run(() => useHomeDiscover())! };
};

beforeEach(() => {
  vi.resetModules();
  mocks.user = reactive({ isLoggedIn: true });
  now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const request of requests) request.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
});

describe("首页推荐缓存", () => {
  it.each(["再次加载", "重新进入页面"])("首次全部失败后%s可立即恢复推荐", async (retry) => {
    for (const request of requests) request.mockRejectedValueOnce(new Error("网络不可用"));
    mocks.recommend.mockResolvedValue([card]);
    const first = await createDiscover();
    await first.home.load();
    expect(first.home.recommendPlaylists.value).toEqual([]);

    if (retry === "重新进入页面") first.scope.stop();
    const home = retry === "重新进入页面" ? (await createDiscover()).home : first.home;
    await home.load();

    expect(home.recommendPlaylists.value).toEqual([card]);
    for (const request of requests) expect(request).toHaveBeenCalledTimes(2);
  });

  it("正常返回全空数组后，下次加载仍请求并显示恢复内容", async () => {
    const { home } = await createDiscover();
    await home.load();
    mocks.albums.mockResolvedValue([card]);
    await home.load();

    expect(home.newAlbums.value).toEqual([card]);
    for (const request of requests) expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["推荐歌单", "recommend", "recommendPlaylists"],
    ["雷达歌单", "radar", "radarPlaylists"],
    ["歌手", "artists", "artists"],
    ["新碟", "albums", "newAlbums"],
  ] as const)("只有%s成功时可展示，并在原 TTL 内复用", async (_label, requestKey, viewKey) => {
    for (const request of requests) request.mockRejectedValue(new Error("区块请求失败"));
    mocks[requestKey].mockResolvedValue([card]);
    const first = await createDiscover();
    await first.home.load();
    expect(first.home[viewKey].value).toEqual([card]);
    first.scope.stop();

    now += 30 * 60 * 1000 - 1;
    const second = await createDiscover();
    await second.home.load();
    expect(second.home[viewKey].value).toEqual([card]);
    for (const request of requests) expect(request).toHaveBeenCalledTimes(1);
  });

  it("登录态切换自动重新请求，游客不请求雷达", async () => {
    mocks.user.isLoggedIn = false;
    mocks.recommend.mockResolvedValue([card]);
    const { home } = await createDiscover();
    await home.load();
    expect(mocks.recommend).toHaveBeenLastCalledWith(false);
    expect(mocks.radar).not.toHaveBeenCalled();

    mocks.user.isLoggedIn = true;
    mocks.radar.mockResolvedValue([card]);
    await nextTick();
    await vi.waitFor(() => expect(home.radarPlaylists.value).toEqual([card]));
    expect(mocks.recommend).toHaveBeenLastCalledWith(true);
    expect(mocks.recommend).toHaveBeenCalledTimes(2);
    expect(mocks.radar).toHaveBeenCalledTimes(1);
  });

  it("旧缓存过期后全失败会清空当前展示，下次立即重试而不延长 TTL", async () => {
    mocks.recommend.mockResolvedValue([card]);
    const { home } = await createDiscover();
    await home.load();
    now += 30 * 60 * 1000;
    for (const request of requests) request.mockRejectedValueOnce(new Error("网络不可用"));
    await home.load();
    expect(home.recommendPlaylists.value).toEqual([]);

    await home.load();
    expect(home.recommendPlaylists.value).toEqual([card]);
    for (const request of requests) expect(request).toHaveBeenCalledTimes(3);
  });
});
