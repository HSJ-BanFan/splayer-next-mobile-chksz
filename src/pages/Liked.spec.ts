import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { defineComponent, h } from "vue";
import type { Track } from "@shared/types/player";
import zhCN from "@/i18n/locales/zh-CN.json";
import Liked from "./Liked.vue";

const holder = vi.hoisted(() => {
  const tracks: Track[] = [
    { id: "a", source: "netease", title: "你在不在", artists: [], duration: 1_000 },
    { id: "b", source: "netease", title: "另一首", artists: [], duration: 1_000 },
  ];
  return {
    tracks,
    status: null as unknown as { heartMode: boolean; likedPageTab: "local" | "online" },
    user: null as unknown as {
      isLoggedIn: boolean;
      likedPlaylistId: string | null;
      likedPlaylistTracks: Track[];
      ensureLikedPlaylist: ReturnType<typeof vi.fn>;
    },
    library: null as unknown as {
      initialized: boolean;
      tracks: Track[];
      likedOrderedIds: string[];
      load: ReturnType<typeof vi.fn>;
    },
    playFrom: vi.fn(),
    playNow: vi.fn(),
    enterHeartMode: vi.fn(),
  };
});

const tracks = holder.tracks;

vi.mock("@/platform/capabilities", () => ({ can: () => true }));
vi.mock("@/stores/status", async () => {
  const { reactive } = await import("vue");
  holder.status = reactive({ heartMode: false, likedPageTab: "online" });
  return { useStatusStore: () => holder.status };
});
vi.mock("@/stores/user", async () => {
  const { reactive } = await import("vue");
  holder.user = reactive({
    isLoggedIn: true,
    likedPlaylistId: "456",
    likedPlaylistTracks: holder.tracks,
    ensureLikedPlaylist: vi.fn(),
  });
  return { useUserStore: () => holder.user };
});
vi.mock("@/stores/library", async () => {
  const { reactive } = await import("vue");
  holder.library = reactive({
    initialized: true,
    tracks: [],
    likedOrderedIds: [],
    load: vi.fn(),
  });
  return { useLibraryStore: () => holder.library };
});
vi.mock("@/core/player", () => ({ playFrom: holder.playFrom, playNow: holder.playNow }));
vi.mock("@/composables/useHeartMode", () => ({
  useHeartMode: () => ({ enterHeartMode: holder.enterHeartMode }),
}));

const SongListStub = defineComponent({
  name: "SongList",
  props: {
    items: { type: Array, default: () => [] },
    playTrack: { type: Function, default: undefined },
    searchQuery: { type: String, default: "" },
    source: { type: String, default: "local" },
    collectionId: { type: String, default: undefined },
    playbackContext: { type: Object, default: undefined },
    collectionType: { type: String, default: undefined },
    sortKey: { type: String, default: undefined },
    enableSort: { type: Boolean, default: false },
    showSize: { type: Boolean, default: false },
    showAlbum: { type: Boolean, default: true },
    showDuration: { type: Boolean, default: true },
  },
  setup(_, { expose }) {
    expose({ enterBatch: vi.fn(), exitBatch: vi.fn(), batchActive: false });
    return () => h("div", { class: "song-list" });
  },
});

const SButtonStub = defineComponent({
  name: "SButton",
  emits: ["click"],
  setup(_, { slots, emit }) {
    return () =>
      h(
        "button",
        { class: "s-button-stub", onClick: (event: MouseEvent) => emit("click", event) },
        [slots.icon?.(), slots.default?.()],
      );
  },
});

const mountPage = () =>
  mount(Liked, {
    global: {
      plugins: [
        createI18n({
          legacy: false,
          locale: "zh-CN",
          messages: { "zh-CN": zhCN },
          missingWarn: false,
          fallbackWarn: false,
        }),
      ],
      stubs: {
        SongList: SongListStub,
        SButton: SButtonStub,
        SInput: true,
        SDropdownMenu: { template: "<div><slot name='trigger' /></div>" },
        IconLucideCloud: true,
        IconLucideHardDrive: true,
        IconLucideListChecks: true,
        IconLucideRefreshCw: true,
        IconLucidePlay: true,
        IconLucideMusic: true,
        IconMaterialSymbolsFavoriteOutlineRounded: true,
        IconLucideSearch: true,
        IconLucideEllipsis: true,
      },
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  holder.status.heartMode = false;
  holder.status.likedPageTab = "online";
  holder.playFrom.mockResolvedValue(undefined);
  holder.enterHeartMode.mockResolvedValue(undefined);
});

describe("喜欢页播放交互", () => {
  it("普通模式下不覆盖歌曲列表的默认播放行为", () => {
    const wrapper = mountPage();
    const list = wrapper.findComponent(SongListStub);
    expect(list.props("playTrack")).toBeUndefined();
    wrapper.unmount();
  });

  it("心动模式下点击喜欢歌曲会以该曲为新种子保持心动模式", async () => {
    holder.status.heartMode = true;
    const wrapper = mountPage();
    const list = wrapper.findComponent(SongListStub);
    const playTrack = list.props("playTrack") as (track: Track) => Promise<void>;
    expect(playTrack).toBeTypeOf("function");

    await playTrack(tracks[1]!);

    expect(holder.enterHeartMode).toHaveBeenCalledWith(tracks[1]);
    expect(holder.playFrom).not.toHaveBeenCalled();
    expect(holder.playNow).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("心动模式下在线喜欢页点击播放全部保持心动模式重开整轮", async () => {
    holder.status.heartMode = true;
    const wrapper = mountPage();
    await flushPromises();
    const playAll = wrapper
      .findAll("button.s-button-stub")
      .find(
        (button) =>
          button.text().includes(zhCN.liked.title) || button.text().includes(zhCN.common.playAll),
      );
    expect(playAll).toBeTruthy();

    await playAll!.trigger("click");

    expect(holder.enterHeartMode).toHaveBeenCalledWith(undefined, { fromPlayAll: true });
    expect(holder.playFrom).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("普通模式下点击播放全部沿用普通喜欢列表播放", async () => {
    const wrapper = mountPage();
    await flushPromises();
    const playAll = wrapper
      .findAll("button.s-button-stub")
      .find(
        (button) =>
          button.text().includes(zhCN.liked.title) || button.text().includes(zhCN.common.playAll),
      );
    expect(playAll).toBeTruthy();

    await playAll!.trigger("click");

    expect(holder.playFrom).toHaveBeenCalledWith(tracks, {
      context: expect.objectContaining({ provider: "netease", originId: "456" }),
    });
    expect(holder.enterHeartMode).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("心动模式下本地喜欢页点击播放全部仍走普通列表播放", async () => {
    holder.status.heartMode = true;
    holder.status.likedPageTab = "local";
    holder.library.tracks = [
      { id: "local-1", source: "local", title: "本地曲目", artists: [], duration: 1_000 },
    ];
    holder.library.likedOrderedIds = ["local-1"];
    const wrapper = mountPage();
    await flushPromises();
    const playAll = wrapper
      .findAll("button.s-button-stub")
      .find(
        (button) =>
          button.text().includes(zhCN.liked.title) || button.text().includes(zhCN.common.playAll),
      );
    expect(playAll).toBeTruthy();

    await playAll!.trigger("click");

    expect(holder.playFrom).toHaveBeenCalledWith(holder.library.tracks, {
      context: expect.objectContaining({ originId: "liked", originType: "page" }),
    });
    expect(holder.enterHeartMode).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});
