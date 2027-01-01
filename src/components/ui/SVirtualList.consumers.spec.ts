import { shallowMount, type VueWrapper } from "@vue/test-utils";
import { computed, nextTick, ref, shallowRef, type ComponentPublicInstance } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import SVirtualList, { type SVirtualListExposed, type SVirtualListProps } from "./SVirtualList.vue";
import SongList from "@/components/list/SongList.vue";
import QueueList from "@/components/player/shared/QueueList.vue";
import { useQueuePanel } from "@/composables/useQueuePanel";

vi.mock("@vueuse/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@vueuse/core")>()),
  useElementSize: () => ({ height: ref(100), width: ref(300) }),
}));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("vue-router", () => ({ useRoute: () => ({ name: "album" }) }));
vi.mock("@/stores/media", () => ({ useMediaStore: () => ({ track: null }) }));
vi.mock("@/stores/status", () => ({ useStatusStore: () => ({ state: "paused" }) }));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({ appearance: { songListStyle: "compact" }, player: {} }),
}));
vi.mock("@/stores/download", () => ({ useDownloadStore: () => ({ isDownloaded: () => false }) }));
vi.mock("@/composables/useSongDisplay", () => ({
  useSongDisplayIndex: () => ({ getDisplay: () => ({ cover: "" }) }),
}));
vi.mock("@/composables/useFavorite", () => ({
  useFavorite: () => ({ isLiked: () => false, isSupported: () => true }),
}));
vi.mock("@/composables/useTrackMenu", () => ({ useTrackMenu: () => ({ items: ref([]) }) }));
vi.mock("@/composables/useDownload", () => ({ useDownload: () => ({ enqueue: vi.fn() }) }));
vi.mock("@/composables/usePlaylistPicker", () => ({
  usePlaylistPicker: () => ({ open: ref(false), tracks: ref([]), mode: ref("local") }),
}));
vi.mock("@/composables/useFloatingPlayerBar", () => ({
  useFloatingPlayerBar: () => ({ isFloatingBar: ref(false), PLAYER_BAR_GAP: 80 }),
}));
vi.mock("@/composables/useResponsiveLayout", () => ({
  useResponsiveLayout: () => ({ isCompact: ref(true) }),
}));
vi.mock("@/composables/useKeyboardInset", () => ({ useKeyboardInset: () => ({ inset: ref(0) }) }));
vi.mock("@/composables/useMultiSelect", () => ({
  useMultiSelect: () => ({
    active: ref(false),
    selectedIds: ref(new Set()),
    deleteConfirmOpen: ref(false),
    deleteDialogTitle: ref(""),
    deleteDialogContent: ref(""),
    exit: vi.fn(),
    enter: vi.fn(),
  }),
}));
vi.mock("@/composables/useQueuePanel", () => ({ useQueuePanel: vi.fn() }));
vi.mock("@/composables/useDragSort", () => ({
  useDragSort: () => ({
    isDragging: ref(false),
    draggedIndex: ref(-1),
    dropIndicator: ref({ index: -1 }),
    handlePointerDown: vi.fn(),
  }),
}));
vi.mock("@/core/player", () => ({ moveInQueue: vi.fn() }));
vi.mock("@/utils/navigate", () => ({ navigateToAlbum: vi.fn(), navigateToArtist: vi.fn() }));

/**
 * 创建无网络、无播放副作用的歌曲数据
 * @param length - 曲目数量
 * @returns 本地歌曲列表
 */
const tracks = (length = 8): Track[] =>
  Array.from({ length }, (_, index) => ({
    id: String(index),
    title: "Song " + index,
    source: "local",
    path: "track" + index,
    artists: [{ id: "artist", name: "Artist" }],
    album: { id: "album", name: "Album" },
    duration: 1000,
    disc: index < 4 ? 1 : 2,
  }));

const global = {
  components: { SVirtualList },
  stubs: { SVirtualList: false },
  renderStubDefaultSlot: true,
};

type ListWrapper = VueWrapper<
  ComponentPublicInstance<SVirtualListProps<Track>> & SVirtualListExposed
>;

beforeEach(() => {
  const queue = shallowRef(tracks());
  vi.mocked(useQueuePanel).mockReturnValue({
    queue,
    queueLength: computed(() => queue.value.length),
    statusStore: { playIndex: 0, heartMode: false },
    moreRcmdSepIndex: ref(4),
    clearConfirmOpen: ref(false),
    formatArtists: () => "Artist",
    playAt: vi.fn(),
    removeAt: vi.fn(),
    clearAll: vi.fn(),
    scrollToCurrent: vi.fn(),
  } as unknown as ReturnType<typeof useQueuePanel>);
});

describe("SVirtualList 真实复用组件", () => {
  it("SongList 在多碟精确行高、固定行高和筛选之间切换后位置正确", async () => {
    const wrapper = shallowMount(SongList, {
      props: { items: tracks(), collectionType: "album" },
      global,
    });
    await nextTick();
    const list = wrapper.findComponent(SVirtualList) as unknown as ListWrapper;
    expect(list.props("itemFixed")).toBe(false);
    expect(list.vm.getItemTop(1)).toBe(100);
    expect(list.vm.getItemTop(4)).toBe(292);
    expect(list.vm.getItemTop(5)).toBe(392);
    await wrapper.setProps({ collectionType: undefined });
    expect(list.props("itemFixed")).toBe(true);
    expect(list.vm.getItemTop(4)).toBe(256);
    await wrapper.setProps({ collectionType: "album", searchQuery: "Song 5" });
    expect(list.props("items")).toHaveLength(1);
    expect(list.vm.contentRef?.parentElement?.style.height).toBe("100px");
    wrapper.unmount();
  });

  it("QueueList 保留分隔条、紧凑模式、定位与拖拽坐标", async () => {
    const wrapper = shallowMount(QueueList, { props: { compact: true }, global });
    await nextTick();
    const list = wrapper.findComponent(SVirtualList) as unknown as ListWrapper;
    expect(list.props("separatorIndex")).toBe(4);
    expect(list.vm.getItemTop(4)).toBe(348);
    expect(list.vm.getDropInfoByOffset(330)).toEqual({ index: 4, position: "top" });
    expect(list.vm.contentRef?.parentElement?.style.height).toBe("636px");
    const scrollTo = vi.fn();
    list.vm.scrollRef!.scrollTo = scrollTo;
    list.vm.scrollToIndex(4);
    expect(scrollTo).toHaveBeenCalledWith({ top: 316, behavior: "auto" });
    expect(list.find(".s-page-scroll").classes()).toContain("overscroll-contain");
    await wrapper.setProps({ compact: false });
    expect(list.vm.getItemTop(4)).toBe(352);
    wrapper.unmount();
  });
});
