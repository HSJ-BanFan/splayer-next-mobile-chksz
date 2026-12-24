import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, ref } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import persistedState from "pinia-plugin-persistedstate";
import { createI18n } from "vue-i18n";
import { createMemoryHistory, createRouter } from "vue-router";
import type { Track } from "@shared/types/player";
import { useMediaStore } from "@/stores/media";
import { fullPlayerContextKey } from "@/components/player/FullPlayer/context";
import SongDisplayMeta from "@/components/song/SongDisplayMeta.vue";
import DetailCover from "@/components/collection/DetailCover.vue";
import defaultFallback from "@/assets/images/song.jpg";
import MobileCoverPage from "./MobileCoverPage.vue";

const MarqueeStub = defineComponent({
  name: "SMarquee",
  setup(_, { slots }) {
    return () => h("div", { "data-marquee": "true" }, slots.default?.());
  },
});

vi.mock("@/utils/navigate", () => ({ navigateToArtist: vi.fn() }));
vi.mock("@/services/playerTransition", () => ({ setPlayerExpanded: vi.fn() }));

const mockWindowApi = {
  desktopLyric: { onConfigChange: vi.fn(() => () => {}) },
  taskbarLyric: { onConfigChange: vi.fn(() => () => {}) },
  dynamicIsland: { onConfigChange: vi.fn(() => () => {}) },
  nowPlaying: {
    update: vi.fn().mockResolvedValue(undefined),
    updatePlaybackState: vi.fn().mockResolvedValue(undefined),
    updateLyricLine: vi.fn().mockResolvedValue(undefined),
  },
  window: {
    onDesktopLyricVisibilityChange: vi.fn(() => () => {}),
    onDynamicIslandVisibilityChange: vi.fn(() => () => {}),
    onTaskbarLyricVisibilityChange: vi.fn(() => () => {}),
    isDesktopLyricOpen: vi.fn().mockResolvedValue(false),
    isDynamicIslandOpen: vi.fn().mockResolvedValue(false),
    isTaskbarLyricOpen: vi.fn().mockResolvedValue(false),
  },
};

/**
 * 创建含封面与展示字段的测试曲目
 * @param id - 曲目 ID
 * @param overrides - 按用例覆盖的字段
 * @returns 测试曲目
 */
const createTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
  id,
  source: "netease",
  title: `曲目 ${id}`,
  artists: [{ id: "artist-1", name: "测试歌手", avatar: "artist-avatar.jpg" }],
  album: {
    id: "album-1",
    name: "测试专辑",
    cover: "album-thumb.jpg",
    coverOriginal: "album-original.jpg",
  },
  duration: 200000,
  cover: "track-thumb.jpg",
  coverOriginal: "track-original.jpg",
  rating: { score: 9.2, max: 10 },
  facets: { genre: ["Rock"], mood: "Chill" },
  ...overrides,
});

/**
 * 挂载移动封面页，可按用例选择真实封面组件或占位
 * @param tracks - 预置曲目，可多于一首以验证切换
 * @param realCover - 是否渲染真实封面组件
 * @returns 挂载后的组件包装器
 */
const mountPage = (tracks: Track[] = [], realCover = false): VueWrapper => {
  const pinia = createPinia().use(persistedState);
  setActivePinia(pinia);
  const media = useMediaStore();
  tracks.forEach((track) => media.setTrack(track));
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component: { template: "<div />" } }],
  });
  return mount(MobileCoverPage, {
    global: {
      provide: {
        [fullPlayerContextKey as symbol]: {
          immersive: ref(false),
          playerVisible: ref(true),
          lyricMounted: ref(true),
          contentActive: ref(true),
          onLyricReady: vi.fn(),
          onBarEnter: vi.fn(),
          onBarLeave: vi.fn(),
        },
      },
      plugins: [
        pinia,
        router,
        createI18n({ legacy: false, locale: "zh-CN", missingWarn: false, fallbackWarn: false }),
      ],
      stubs: { PlayerCover: !realCover, SMarquee: MarqueeStub },
      components: { DetailCover },
    },
  });
};

describe("移动全屏封面页", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // @ts-expect-error 测试用的最小 API 外壳
    window.api = mockWindowApi;
  });

  it("只保留原播放页信息，不再渲染评分、分面或暂无提示", async () => {
    const track = createTrack("full-clean-layout");
    const wrapper = mountPage([track]);
    try {
      useMediaStore().setLyric(
        { source: "embedded", format: "lrc" },
        { content: "[00:00.00]原播放页歌词", format: "lrc" },
      );
      await flushPromises();
      expect(wrapper.text()).toContain(track.title);
      expect(wrapper.text()).toContain(track.artists[0].name);
      expect(wrapper.text()).toContain("原播放页歌词");
      expect(wrapper.findComponent(SongDisplayMeta).exists()).toBe(false);
      expect(wrapper.find('[data-field="rating"]').exists()).toBe(false);
      expect(wrapper.find('[data-field="facets"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("评分");
      expect(wrapper.text()).not.toContain("分面");
      expect(wrapper.text()).not.toContain("暂无");
    } finally {
      wrapper.unmount();
    }
  });

  it("评分分面字段缺失的本地曲目也不出现占位，仍展示曲名歌手", async () => {
    const online = createTrack("full-online");
    const local = createTrack("full-local", {
      source: "local",
      title: "本地无元数据",
      path: "/music/no-meta.flac",
      artists: [{ name: "独立音乐人" }],
      album: undefined,
      cover: undefined,
      coverOriginal: undefined,
      rating: undefined,
      facets: undefined,
    });
    const wrapper = mountPage([online, local]);
    try {
      await flushPromises();
      expect(wrapper.text()).toContain(local.title);
      expect(wrapper.text()).toContain("独立音乐人");
      expect(wrapper.findComponent(SongDisplayMeta).exists()).toBe(false);
      expect(wrapper.text()).not.toContain("评分");
      expect(wrapper.text()).not.toContain("分面");
      expect(wrapper.text()).not.toContain("暂无");
    } finally {
      wrapper.unmount();
    }
  });

  it("封面原图加载失败时保留兜底图，兜底图失效后回退内置占位", async () => {
    const track = createTrack("cover-image-fallback");
    const wrapper = mountPage([track], true);
    try {
      await flushPromises();
      const cover = wrapper.find('[data-player-cover="full"]');
      expect(cover.exists()).toBe(true);
      const primary = cover.get("img[data-cover-image]");
      const fallback = cover
        .findAll("img")
        .find((image) => image.attributes("data-cover-image") === undefined);
      expect(primary.attributes("src")).toBe("track-original.jpg");
      expect(fallback?.attributes("src")).toBe("track-thumb.jpg");

      await primary.trigger("error");
      await flushPromises();
      expect(cover.find("img[data-cover-image]").exists()).toBe(true);
      expect(fallback?.attributes("src")).toBe("track-thumb.jpg");

      await fallback?.trigger("error");
      await flushPromises();
      expect(cover.findAll("img").map((image) => image.attributes("src"))).toContain(
        defaultFallback,
      );
      expect(wrapper.findComponent(SongDisplayMeta).exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
});
