import { mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { createMemoryHistory, createRouter } from "vue-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, type PropType } from "vue";
import type { Track } from "@shared/types/player";
import { songDisplayKey } from "@/services/songDisplayIndex";
import zhCN from "@/i18n/locales/zh-CN.json";
import { useSettingsStore } from "@/stores/settings";
import SongList from "./SongList.vue";

vi.mock("@/core/player", () => ({
  playFrom: vi.fn(),
  playNow: vi.fn(),
  togglePlay: vi.fn(),
}));

vi.mock("@/utils/navigate", () => ({
  navigateToAlbum: vi.fn(),
  navigateToArtist: vi.fn(),
}));

vi.mock("@/stores/media", async () => {
  const { defineStore } = await import("pinia");
  return {
    useMediaStore: defineStore("song-list-test-media", {
      state: () => ({ track: null as Track | null }),
    }),
  };
});

vi.mock("@/stores/status", async () => {
  const { defineStore } = await import("pinia");
  return {
    useStatusStore: defineStore("song-list-test-status", {
      state: () => ({ isPlaying: false }),
    }),
  };
});

vi.mock("@/stores/download", async () => {
  const { defineStore } = await import("pinia");
  return {
    useDownloadStore: defineStore("song-list-test-download", {
      actions: {
        /** 判断测试曲目是否已下载 */
        isDownloaded: () => false,
      },
    }),
  };
});

vi.mock("@/stores/settings", async () => {
  const { defineStore } = await import("pinia");
  return {
    useSettingsStore: defineStore("song-list-test-settings", {
      state: () => ({
        appearance: { songListStyle: "default" },
        preset: {
          hideExplicitTag: false,
          hideQualityTag: false,
          hideVipTag: false,
          showSubtitle: true,
        },
        player: { searchPlayBehavior: "all", songListPlayBehavior: "all" },
        system: { download: { enabled: true } },
      }),
    }),
  };
});

vi.mock("@/composables/useFavorite", () => ({
  useFavorite: () => ({
    isSupported: () => true,
    isLiked: () => false,
    toggle: vi.fn(),
  }),
}));

vi.mock("@/composables/useTrackMenu", () => ({
  useTrackMenu: () => ({ items: [], handleSelect: vi.fn() }),
}));

vi.mock("@/composables/useDownload", () => ({
  useDownload: () => ({ enqueue: vi.fn() }),
}));

vi.mock("@/composables/useMultiSelect", async () => {
  const { ref } = await import("vue");
  return {
    useMultiSelect: () => ({
      active: ref(false),
      selectedIds: ref(new Set<string>()),
      selectedItems: ref([]),
      selected: ref(new Set<string>()),
      selectedCount: ref(0),
      isAllSelected: ref(false),
      isPartial: ref(false),
      canRemove: ref(true),
      canRemoveFromCloud: ref(false),
      collectionTypeLabel: ref(""),
      deleteConfirmOpen: ref(false),
      deleteDialogTitle: ref(""),
      deleteDialogContent: ref(""),
      enter: vi.fn(),
      exit: vi.fn(),
      toggle: vi.fn(),
      toggleSelectAll: vi.fn(),
      invert: vi.fn(),
      invertSelection: vi.fn(),
      addToQueue: vi.fn(),
      batchDownload: vi.fn(),
      batchRemove: vi.fn(),
      batchRemoveFromCloud: vi.fn(),
      batchDelete: vi.fn(),
      requestDelete: vi.fn(),
      cancelDelete: vi.fn(),
      confirmDelete: vi.fn(),
    }),
  };
});

vi.mock("@/composables/usePlaylistPicker", async () => {
  const { ref } = await import("vue");
  return {
    usePlaylistPicker: () => ({
      open: ref(false),
      tracks: ref([]),
      mode: ref("add"),
      openPicker: vi.fn(),
    }),
  };
});

vi.mock("@/composables/useFloatingPlayerBar", () => ({
  useFloatingPlayerBar: () => ({ isFloatingBar: false, PLAYER_BAR_GAP: 64 }),
}));

vi.mock("@/composables/useResponsiveLayout", async () => {
  const { ref } = await import("vue");
  return { useResponsiveLayout: () => ({ isCompact: ref(false) }) };
});

vi.mock("@/composables/useKeyboardInset", async () => {
  const { ref } = await import("vue");
  return { useKeyboardInset: () => ({ inset: ref(0) }) };
});

const ImgStub = defineComponent({
  name: "SImg",
  inheritAttrs: false,
  props: {
    src: { type: String, default: undefined },
    alt: { type: String, default: undefined },
  },
  setup(props, { attrs }) {
    return () => h("img", { ...attrs, src: props.src, alt: props.alt, "data-test-cover": "" });
  },
});

const ButtonStub = defineComponent({
  name: "SButton",
  inheritAttrs: false,
  setup(_, { attrs, slots }) {
    return () => h("button", { ...attrs, type: "button" }, [slots.icon?.(), slots.default?.()]);
  },
});

const TagStub = defineComponent({
  name: "STag",
  inheritAttrs: false,
  setup(_, { slots }) {
    return () => h("span", slots.default?.());
  },
});

const ContextMenuStub = defineComponent({
  name: "SContextMenu",
  setup(_, { slots }) {
    return () => h("div", [slots.header?.(), slots.default?.()]);
  },
});

const VirtualListStub = defineComponent({
  name: "SVirtualList",
  inheritAttrs: false,
  props: {
    items: { type: Array as PropType<Track[]>, required: true },
    getItemKey: {
      type: Function as PropType<(item: Track, index: number) => string | number>,
      default: undefined,
    },
  },
  setup(props, { slots, expose }) {
    expose({ scrollTo: vi.fn(), scrollToIndex: vi.fn(), getItemTop: () => 0 });
    return () =>
      h("div", { "data-test-virtual-list": "" }, [
        slots.header?.(),
        ...props.items.map((item, index) => {
          const key = props.getItemKey?.(item, index) ?? item.id;
          return h(
            "div",
            { key, "data-test-row": "", "data-item-key": String(key) },
            slots.default?.({ item, index }),
          );
        }),
        slots.footer?.(),
        props.items.length === 0 ? slots.empty?.() : undefined,
      ]);
  },
});

const SongDisplayMetaStub = defineComponent({
  name: "SongDisplayMeta",
  setup() {
    return () => h("div", { "data-song-display-meta": "" }, "评分 分面 暂无 实验性");
  },
});

const wrappers: VueWrapper[] = [];

/**
 * 挂载歌曲列表并注入展示元信息哨兵
 * @param items - 列表曲目
 * @param style - 列表外观样式
 * @returns 已挂载的列表包装器
 */
const mountSongList = async (
  items: Track[],
  style: "comfortable" | "compact" = "comfortable",
): Promise<VueWrapper> => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore(pinia).appearance.songListStyle = style;
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", name: "song-list-test", component: { template: "<div />" } }],
  });
  await router.push("/");
  await router.isReady();
  const wrapper = mount(SongList, {
    props: { items },
    global: {
      plugins: [
        pinia,
        createI18n({
          legacy: false,
          locale: "zh-CN",
          messages: { "zh-CN": zhCN },
          missingWarn: false,
          fallbackWarn: false,
        }),
        router,
      ],
      stubs: {
        SContextMenu: ContextMenuStub,
        SVirtualList: VirtualListStub,
        SImg: ImgStub,
        SButton: ButtonStub,
        STag: TagStub,
        SongDisplayMeta: SongDisplayMetaStub,
        SIconSwap: true,
        SDialog: true,
        PlaylistPickerDialog: true,
        TagEditorDialog: true,
        CloudMatchDialog: true,
        SPopover: true,
        SRadio: true,
        SRadioGroup: true,
        SCheckbox: true,
        SDivider: true,
        SLoading: true,
        IconLucidePlay: true,
        IconLucideMusic: true,
        IconLucidePause: true,
        IconLucideCloud: true,
        IconLucideCheck: true,
        IconLucideSearchX: true,
        IconLucideArrowUpDown: true,
        IconLucideArrowUpAz: true,
        IconLucideArrowLeftRight: true,
        IconLucideListEnd: true,
        IconLucideDownload: true,
        IconLucideListPlus: true,
        IconLucideListMinus: true,
        IconLucideCloudOff: true,
        IconLucideTrash2: true,
        IconLucideX: true,
        IconLucideDisc3: true,
        IconLucideArrowUp: true,
        IconLucideLocate: true,
        IconSpExplicit: true,
        IconMaterialSymbolsFavoriteRounded: true,
        IconMaterialSymbolsFavoriteOutlineRounded: true,
      },
    },
  });
  wrappers.push(wrapper);
  await nextTick();
  return wrapper;
};

const OWN_COVER = "https://cdn.example/own.jpg";
const ALBUM_COVER = "https://cdn.example/album.jpg";
const ARTIST_AVATAR = "https://cdn.example/artist.jpg";

/**
 * 构造带原始元数据的在线曲目
 * @param patch - 覆盖字段
 * @returns 用于列表展示的曲目
 */
const makeTrack = (patch: Record<string, unknown>): Track =>
  ({
    id: "track",
    source: "netease",
    title: "曲目",
    artists: [],
    duration: 60_000,
    ...patch,
  }) as Track;

const tracks: Track[] = [
  makeTrack({
    id: "own",
    title: "星河入梦",
    artists: [{ id: "artist-1", name: "林间", avatar: ARTIST_AVATAR }],
    album: { id: "album-1", name: "盛夏专辑", cover: ALBUM_COVER },
    cover: OWN_COVER,
    duration: 215_000,
    rating: 9.2,
    ratingMax: 10,
    facets: { genre: ["流行"] },
  }),
  makeTrack({
    id: "album",
    title: "晚风",
    artists: [{ id: "artist-2", name: "海边" }],
    album: { id: "album-2", name: "暮色专辑", cover: ALBUM_COVER },
    duration: 185_000,
    rating: 8.6,
    facets: { mood: ["舒缓"] },
  }),
  makeTrack({
    id: "avatar",
    title: "雨后",
    artists: [{ id: "artist-3", name: "山谷", avatar: ARTIST_AVATAR }],
    album: { id: "album-3", name: "远山专辑" },
    duration: 95_000,
  }),
  makeTrack({
    id: "empty",
    title: "无封面曲目",
    artists: [{ id: "artist-4", name: "夜空" }],
    album: { id: "album-4", name: "静夜专辑" },
    duration: 65_000,
  }),
];

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
});

describe("SongList 展示层级", () => {
  it.each(["comfortable", "compact"] as const)(
    "%s 样式保留标题、歌手、专辑、封面和时长，不渲染评分分面区域",
    async (style) => {
      const wrapper = await mountSongList(tracks, style);
      const rows = wrapper.findAll("[data-song-item]");
      expect(rows).toHaveLength(tracks.length);
      expect(
        wrapper.findAll("[data-test-row]").map((row) => row.attributes("data-item-key")),
      ).toEqual(tracks.map((track) => songDisplayKey(track)));
      expect(wrapper.find("[data-song-display-meta]").exists()).toBe(false);
      expect(wrapper.find('[data-field="rating"]').exists()).toBe(false);
      expect(wrapper.find('[data-field="facets"]').exists()).toBe(false);
      expect(wrapper.text()).not.toMatch(/评分|分面|暂无|实验/);

      expect(rows[0].text()).toContain("星河入梦");
      expect(rows[0].text()).toContain("林间");
      expect(rows[0].text()).toContain("盛夏专辑");
      expect(rows[0].text()).toContain("3:35");
      expect(rows[1].text()).toContain("晚风");
      expect(rows[1].text()).toContain("海边");
      expect(rows[1].text()).toContain("暮色专辑");
      expect(rows[1].text()).toContain("3:05");

      const covers = wrapper.findAll("img[data-test-cover]");
      expect(covers).toHaveLength(tracks.length);
      expect(covers.map((cover) => cover.attributes("src"))).toEqual([
        OWN_COVER,
        ALBUM_COVER,
        ARTIST_AVATAR,
        undefined,
      ]);
      expect(wrapper.findAll("button")).toHaveLength(tracks.length);
    },
  );

  it("搜索过滤后仍只显示匹配曲目且不恢复元信息区域", async () => {
    const wrapper = await mountSongList(tracks);
    await wrapper.setProps({ searchQuery: "暮色专辑" });
    const rows = wrapper.findAll("[data-song-item]");
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toContain("晚风");
    expect(rows[0].text()).not.toContain("星河入梦");
    expect(wrapper.find("[data-song-display-meta]").exists()).toBe(false);
    expect(wrapper.text()).not.toMatch(/评分|分面|暂无|实验/);
  });
});
