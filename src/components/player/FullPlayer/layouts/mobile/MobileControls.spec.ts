import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "vue-i18n";
import { createPinia, setActivePinia } from "pinia";
import { defineComponent, h, nextTick, type Component } from "vue";
import zhCN from "@/i18n/locales/zh-CN.json";
import Toolbar from "@/components/player/Toolbar.vue";
import SIconSwap from "@/components/ui/SIconSwap.vue";
import type { Track } from "@shared/types/player";
import type { ActionBarAction } from "@/components/player/actionBar";
import type { MobileActionAvailability } from "./mobileActions";
import MobileControls from "./MobileControls.vue";

vi.mock("@/stores/media", async () => {
  const { defineStore } = await import("pinia");
  return {
    useMediaStore: defineStore("media", {
      state: () => ({
        track: null as Record<string, unknown> | null,
        detail: null as Record<string, unknown> | null,
        lyricMatchesTrack: false,
        lyricLoading: false,
        parsedLyric: [] as unknown[],
      }),
    }),
  };
});

vi.mock("@/stores/status", async () => {
  const { defineStore } = await import("pinia");
  return {
    useStatusStore: defineStore("status", {
      state: () => ({
        state: "paused",
        position: 0,
        duration: 0,
        volume: 0.7,
        trackLoading: false,
        transitioning: false,
        showLyric: false,
        currentTrack: null as Record<string, unknown> | null,
        commentsTrack: null as Record<string, unknown> | null,
        commentsOpen: false,
        fullQueueOpen: false,
        outerQueueOpen: false,
        audioInfoOpen: false,
        fmMode: false,
        heartMode: false,
        repeatMode: "list",
        shuffleMode: "off",
      }),
      actions: {
        /**
         * 记录评论弹窗对应的曲目
         * @param track - 当前播放曲目
         */
        showComments(track: Record<string, unknown>): void {
          this.commentsTrack = track;
          this.commentsOpen = true;
        },
      },
    }),
  };
});

vi.mock("@/stores/settings", async () => {
  const { defineStore } = await import("pinia");
  return {
    useSettingsStore: defineStore("settings", {
      state: () => ({
        isDesktopLyricOpen: false,
        system: { download: { enabled: true } },
        appearance: { showQualitySwitch: false },
        player: { timeFormat: "current-total" },
      }),
    }),
  };
});

vi.mock("@/composables/useFavorite", () => {
  const favorite = { isSupported: vi.fn(), isLiked: vi.fn(), toggle: vi.fn() };
  return { useFavorite: () => favorite };
});

vi.mock("@/composables/useDownload", () => {
  const download = { enqueue: vi.fn() };
  return { useDownload: () => download };
});

vi.mock("@/composables/useProgressLyric", () => ({
  useProgressLyric: () => ({ snapToNearestLyric: (value: number) => value }),
}));
vi.mock("@/composables/useTimeFormat", () => ({
  useTimeFormat: () => ({ timeDisplay: ["00:00", "00:00"], toggleTimeFormat: vi.fn() }),
}));
vi.mock("@/composables/useToastAnchor", () => ({ useToastAnchor: vi.fn() }));
vi.mock("@/core/player", () => ({
  seek: vi.fn(),
  togglePlay: vi.fn(),
  prevTrack: vi.fn(),
  nextTrack: vi.fn(),
  dislikeFmTrack: vi.fn(),
  exitHeartMode: vi.fn(),
  cyclePlayMode: vi.fn(),
}));
vi.mock("@/platform/capabilities", () => ({ can: vi.fn() }));

import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useFavorite } from "@/composables/useFavorite";
import { useDownload } from "@/composables/useDownload";
import { useGlobalPlayback } from "@/composables/useGlobalPlayback";
import { useDownloadStore } from "@/stores/download";
import { can } from "@/platform/capabilities";
import * as player from "@/core/player";

const SButtonStub = defineComponent({
  name: "SButton",
  inheritAttrs: false,
  props: {
    variant: { type: String, default: undefined },
    disabled: { type: Boolean, default: false },
    circle: { type: Boolean, default: false },
    size: { type: [Number, String], default: undefined },
    type: { type: String, default: undefined },
  },
  setup(props, { attrs, slots }) {
    return () => {
      const { onClick, ...rest } = attrs;
      return h(
        "button",
        {
          ...rest,
          type: "button",
          disabled: props.disabled || undefined,
          onClick: props.disabled ? undefined : onClick,
          "data-variant": props.variant,
        },
        [slots.icon?.(), slots.default?.()],
      );
    };
  },
});

const SDropdownMenuStub = defineComponent({
  name: "SDropdownMenu",
  props: { items: { type: Array, default: () => [] } },
  emits: ["select"],
  setup(props, { slots, emit }) {
    type MenuItem = { key: string; label: string; icon?: Component; disabled?: boolean };
    return () =>
      h("div", { "data-dropdown-menu": "" }, [
        slots.trigger?.(),
        ...(props.items as MenuItem[]).map((item) =>
          h(
            "button",
            {
              type: "button",
              "data-menu-item": item.key,
              "data-disabled": String(!!item.disabled),
              disabled: !!item.disabled || undefined,
              onClick: () => {
                if (!item.disabled) emit("select", item.key);
              },
            },
            [item.icon ? h(item.icon, { "data-menu-icon": item.key }) : null, item.label],
          ),
        ),
      ]);
  },
});

const FmModeDialogStub = defineComponent({
  name: "FmModeDialog",
  props: { open: { type: Boolean, default: false } },
  setup: (props) => () => h("div", { "data-fm-dialog": String(props.open) }),
});

const DownloadQualityDialogStub = defineComponent({
  name: "DownloadQualityDialog",
  props: { open: { type: Boolean, default: false }, track: { type: Object, default: null } },
  emits: ["update:open", "select"],
  setup: (props) => () =>
    h("div", {
      "data-download-dialog": String(props.open),
      "data-dialog-track": (props.track as { id?: string } | null)?.id ?? "",
    }),
});

const wrappers: VueWrapper[] = [];
const track: Track = {
  id: "t1",
  source: "netease",
  title: "Song",
  artists: [{ name: "Artist" }],
  duration: 180000,
};
let pinia: ReturnType<typeof createPinia>;

/**
 * 挂载移动端底部控制条并替换与布局无关的子组件
 * @param props - 平台可用性与追加动作
 * @returns 已挂载的控制条包装器
 */
const mountControls = (
  props: {
    actionAvailability?: MobileActionAvailability;
    extraActions?: readonly ActionBarAction[];
  } = {},
): VueWrapper => {
  const wrapper = mount(MobileControls, {
    props,
    global: {
      components: { Toolbar },
      plugins: [
        pinia,
        createI18n({
          legacy: false,
          locale: "zh-CN",
          messages: { "zh-CN": zhCN },
          missingWarn: false,
          fallbackWarn: false,
        }),
      ],
      stubs: {
        SButton: SButtonStub,
        SDropdownMenu: SDropdownMenuStub,
        SSlider: true,
        SPopover: true,
        PlayerControls: true,
        QualityControl: true,
        QueueList: true,
        FmModeDialog: FmModeDialogStub,
        DownloadQualityDialog: DownloadQualityDialogStub,
        EqualizerDialog: true,
        SpeedDialog: true,
        AutoCloseDialog: true,
        AbLoopDialog: true,
        IconLucideHeartOff: true,
        IconSpHeartMode: true,
        IconLucideShuffle: true,
        IconLucideRepeat1: true,
        IconLucideRepeat: true,
        IconLucideListMusic: true,
        IconLucideVolumeX: true,
        IconLucideVolume1: true,
        IconLucideVolume2: true,
        IconLucideCaptions: true,
        IconLucideSkipBack: true,
        IconLucideSkipForward: true,
        IconLucidePlay: true,
        IconLucidePause: true,
      },
    },
  });
  wrappers.push(wrapper);
  return wrapper;
};

const actionIds = (wrapper: VueWrapper): (string | undefined)[] =>
  wrapper.findAll("[data-mobile-action]").map((button) => button.attributes("data-mobile-action"));

let media: ReturnType<typeof useMediaStore>;
let status: ReturnType<typeof useStatusStore>;
let settings: ReturnType<typeof useSettingsStore>;
let favorite: ReturnType<typeof useFavorite>;
let download: ReturnType<typeof useDownload>;
let toggleDesktopLyric: ReturnType<typeof vi.fn>;

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  media = useMediaStore();
  status = useStatusStore();
  settings = useSettingsStore();
  favorite = useFavorite();
  download = useDownload();
  media.track = null;
  Object.assign(status, {
    state: "paused",
    position: 0,
    duration: 0,
    volume: 0.7,
    trackLoading: false,
    transitioning: false,
    showLyric: false,
    currentTrack: null,
    commentsTrack: null,
    commentsOpen: false,
    fmMode: false,
    heartMode: false,
    repeatMode: "list",
    shuffleMode: "off",
  });
  media.detail = null;
  settings.isDesktopLyricOpen = false;
  settings.system.download.enabled = true;
  vi.mocked(can).mockReset().mockReturnValue(true);
  vi.mocked(favorite.isSupported).mockReset().mockReturnValue(true);
  vi.mocked(favorite.isLiked).mockReset().mockReturnValue(false);
  vi.mocked(favorite.toggle).mockReset();
  vi.mocked(download.enqueue).mockReset();
  toggleDesktopLyric = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, "api", {
    value: { window: { toggleDesktopLyric }, nowPlaying: { update: vi.fn() } },
    writable: true,
    configurable: true,
  });
});

describe("移动端底部控制与全局播放投影一致", () => {
  it("播放中曲目的进度、音质、收藏、下载与歌词展示全部来自共享投影", async () => {
    const quality = {
      sampleRate: 96000,
      channels: 2,
      bitsPerSample: 24,
      bitRate: 4608000,
      codec: "flac",
    };
    media.track = track;
    media.detail = { quality } as never;
    media.$patch({ lyricMatchesTrack: true, parsedLyric: [{ time: 0, text: "第一句" }] } as never);
    status.state = "playing";
    status.position = 61000;
    status.duration = 180000;
    status.showLyric = true;
    vi.mocked(favorite.isSupported).mockReturnValue(true);
    vi.mocked(favorite.isLiked).mockReturnValue(true);
    const downloads = useDownloadStore();
    downloads.historyTasks = [
      { taskId: "done-1", track, status: "done", filePath: "/music/song.flac" } as never,
    ];

    const wrapper = mountControls();
    const playback = useGlobalPlayback();
    await nextTick();
    const view = playback.view.value;
    expect(view.isPlaying).toBe(true);
    expect(view.playToggle).toMatchObject({ playing: true, loading: false, disabled: false });
    expect(view.favorite).toMatchObject({ active: true, supported: true, disabled: false });
    expect(view.download).toMatchObject({ active: true, supported: true, disabled: true });
    expect(view.progress).toMatchObject({ position: 61000, duration: 180000, disabled: false });
    expect(view.quality.value).toBe("Hi-Res");
    expect(view.lyric).toMatchObject({ shown: true, active: true, disabled: false });

    expect(wrapper.attributes("data-playback-identity")).toBe(view.identity);
    expect(wrapper.attributes("data-quality")).toBe(view.quality.value);
    expect(wrapper.attributes("data-lyric-shown")).toBe(String(view.lyric.shown));
    const playButton = wrapper.get("[data-mobile-play]");
    expect(playButton.attributes("data-playing")).toBe(String(view.playToggle.playing));
    expect(playButton.attributes("data-loading")).toBe(String(view.playToggle.loading));
    expect(playButton.attributes("disabled")).toBeUndefined();
    expect(playButton.findComponent(SIconSwap).props("active")).toBe(true);
    const slider = wrapper.findComponent({ name: "SSlider" });
    expect(slider.vm.$attrs).toMatchObject({
      "model-value": view.progress.position,
      max: view.progress.duration,
      disabled: view.progress.disabled,
    });

    const favoriteButton = wrapper.get('[data-mobile-action="favorite"]');
    expect(favoriteButton.attributes("disabled")).toBeUndefined();
    expect(favoriteButton.attributes("data-variant")).toBe("ghost");
    expect(favoriteButton.attributes("title")).toBe(zhCN.liked.action.remove);
    expect(favoriteButton.findComponent(SIconSwap).props("active")).toBe(view.favorite.active);
    const downloadButton = wrapper.get('[data-mobile-action="download"]');
    expect(downloadButton.attributes("disabled")).toBeDefined();
    expect(downloadButton.attributes("data-variant")).toBe("tertiary");
    expect(wrapper.text()).toContain("1:01");
    expect(wrapper.text()).toContain("3:00");
  });

  it("加载期间控件与投影同步禁用，完成后恢复并沿用统一动作与本地 seek", async () => {
    media.track = track;
    status.state = "playing";
    status.trackLoading = true;
    const wrapper = mountControls();
    const playback = useGlobalPlayback();
    await nextTick();

    expect(playback.view.value.playToggle).toMatchObject({
      playing: true,
      loading: true,
      disabled: true,
    });
    expect(playback.view.value.favorite.disabled).toBe(true);
    expect(playback.view.value.download.disabled).toBe(true);
    expect(playback.view.value.download.loading).toBe(false);
    const playButton = wrapper.get("[data-mobile-play]");
    expect(playButton.attributes("data-loading")).toBe("true");
    expect(playButton.attributes("data-playing")).toBe("true");
    expect(playButton.attributes("disabled")).toBeDefined();
    expect(wrapper.get('[data-mobile-action="favorite"]').attributes("disabled")).toBeDefined();
    expect(wrapper.get('[data-mobile-action="download"]').attributes("disabled")).toBeDefined();

    await playButton.trigger("click");
    await wrapper.get('[data-mobile-action="favorite"]').trigger("click");
    await wrapper.get('[data-mobile-action="download"]').trigger("click");
    expect(player.togglePlay).not.toHaveBeenCalled();
    expect(favorite.toggle).not.toHaveBeenCalled();
    expect(wrapper.get("[data-download-dialog]").attributes("data-download-dialog")).toBe("false");

    status.trackLoading = false;
    status.transitioning = false;
    await nextTick();
    expect(playback.view.value.playToggle).toMatchObject({ loading: false, disabled: false });
    expect(playback.view.value.favorite.disabled).toBe(false);
    expect(playback.view.value.download).toMatchObject({
      disabled: false,
      loading: false,
      active: false,
    });
    expect(playButton.attributes("data-loading")).toBe("false");
    expect(playButton.attributes("disabled")).toBeUndefined();

    await playButton.trigger("click");
    expect(player.togglePlay).toHaveBeenCalledTimes(1);
    await wrapper.get('[data-mobile-action="favorite"]').trigger("click");
    expect(favorite.toggle).toHaveBeenCalledWith(track);
    await wrapper.get('[data-mobile-action="download"]').trigger("click");
    expect(wrapper.get("[data-download-dialog]").attributes("data-download-dialog")).toBe("true");

    const slider = wrapper.findComponent({ name: "SSlider" });
    expect(slider.vm.$attrs.disabled).toBe(false);
    slider.vm.$emit("drag-end", 42000);
    await nextTick();
    expect(player.seek).toHaveBeenCalledWith(42000);
  });

  it("同曲已有下载任务时仅禁用下载入口并显示处理状态，不改变其他控件", async () => {
    media.track = track;
    const downloads = useDownloadStore();
    downloads.activeTasks = [{ taskId: "pending-1", track, status: "downloading" } as never];
    const wrapper = mountControls();
    const playback = useGlobalPlayback();
    await nextTick();
    const view = playback.view.value;
    expect(view.download).toMatchObject({
      active: false,
      loading: true,
      disabled: true,
      supported: true,
    });
    expect(view.playToggle.disabled).toBe(false);
    expect(view.favorite.disabled).toBe(false);
    const downloadButton = wrapper.get('[data-mobile-action="download"]');
    expect(downloadButton.attributes("disabled")).toBeDefined();
    expect(downloadButton.attributes("data-variant")).toBe("ghost");
    await downloadButton.trigger("click");
    expect(wrapper.get("[data-download-dialog]").attributes("data-download-dialog")).toBe("false");
  });

  it("无曲目时进度、播放与可见动作均由投影禁用，切歌后恢复", async () => {
    const wrapper = mountControls();
    const playback = useGlobalPlayback();
    await nextTick();
    expect(playback.view.value.playToggle).toMatchObject({
      playing: false,
      loading: false,
      disabled: true,
    });
    expect(wrapper.attributes("data-playback-identity")).toBe("");
    expect(wrapper.attributes("data-quality")).toBe(playback.view.value.quality.value);
    const playButton = wrapper.get("[data-mobile-play]");
    expect(playButton.attributes("disabled")).toBeDefined();
    expect(playButton.attributes("data-playing")).toBe("false");
    expect(playButton.attributes("data-loading")).toBe("false");
    expect(wrapper.get("[data-mobile-prev]").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-mobile-next]").attributes("disabled")).toBeDefined();
    expect(wrapper.find('[data-mobile-action="favorite"]').exists()).toBe(false);
    expect(wrapper.find('[data-mobile-action="download"]').exists()).toBe(false);
    const slider = wrapper.findComponent({ name: "SSlider" });
    expect(slider.vm.$attrs).toMatchObject({ "model-value": 0, max: 0, disabled: true });
    await playButton.trigger("click");
    expect(player.togglePlay).not.toHaveBeenCalled();

    media.track = track;
    await nextTick();
    expect(playback.view.value.identity).toBe("netease:t1");
    expect(wrapper.attributes("data-playback-identity")).toBe(playback.view.value.identity);
    expect(playButton.attributes("disabled")).toBeUndefined();
    expect(wrapper.get("[data-mobile-prev]").attributes("disabled")).toBeUndefined();
    expect(wrapper.get("[data-mobile-next]").attributes("disabled")).toBeUndefined();
    expect(wrapper.find('[data-mobile-action="favorite"]').exists()).toBe(true);
    expect(wrapper.find('[data-mobile-action="download"]').exists()).toBe(true);
    expect(slider.vm.$attrs.disabled).toBe(false);
    await playButton.trigger("click");
    expect(player.togglePlay).toHaveBeenCalledTimes(1);
  });
});

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
});

describe("移动端底部功能行", () => {
  it("核心入口全部可见时按原顺序直显，只保留一个更多入口并延续原行为", async () => {
    media.track = track;
    status.fmMode = true;
    const wrapper = mountControls();

    expect(actionIds(wrapper)).toEqual([
      "comments",
      "favorite",
      "download",
      "desktopLyric",
      "fmMode",
    ]);
    const actions = wrapper.findAll("[data-mobile-action]");
    [
      zhCN.comments.name,
      zhCN.liked.action.add,
      zhCN.download.button,
      zhCN.player.desktopLyric,
      zhCN.player.fm.modeTooltip,
    ].forEach((label, index) => {
      expect(actions[index].attributes("title")).toBe(label);
      expect(actions[index].attributes("aria-label")).toBe(label);
      expect(actions[index].attributes("data-variant")).toBe("ghost");
    });

    const moreButtons = wrapper.findAll("[data-toolbar-more]");
    expect(moreButtons).toHaveLength(1);
    expect(moreButtons[0].attributes("title")).toBe(zhCN.common.more);
    expect(moreButtons[0].attributes("aria-label")).toBe(zhCN.common.more);
    expect(wrapper.findAll("[data-menu-item^='action-bar:']")).toHaveLength(0);
    expect(wrapper.findAll("[data-fm-dialog]")).toHaveLength(1);
    expect(
      wrapper
        .findAll("button")
        .filter((button) => button.attributes("title") === zhCN.player.fm.modeTooltip),
    ).toHaveLength(1);

    await actions[0].trigger("click");
    expect(status.commentsTrack).toEqual(track);
    expect(status.commentsOpen).toBe(true);

    await actions[1].trigger("click");
    expect(favorite.toggle).toHaveBeenCalledWith(track);

    await actions[2].trigger("click");
    expect(wrapper.get("[data-download-dialog]").attributes("data-download-dialog")).toBe("true");
    wrapper.findComponent(DownloadQualityDialogStub).vm.$emit("select", "lossless");
    await nextTick();
    expect(download.enqueue).toHaveBeenCalledWith(track, { quality: "lossless" });

    await actions[3].trigger("click");
    expect(toggleDesktopLyric).toHaveBeenCalledTimes(1);

    await actions[4].trigger("click");
    expect(wrapper.get("[data-fm-dialog]").attributes("data-fm-dialog")).toBe("true");
    expect(actions[4].attributes("data-variant")).toBe("tertiary");
  });

  it("随曲目、FM 状态和下载开关增减直显入口，隐藏动作不计数", async () => {
    vi.mocked(can).mockImplementation((capability) => capability !== "desktopLyric");
    const wrapper = mountControls();
    expect(actionIds(wrapper)).toEqual([]);
    expect(wrapper.find("[data-toolbar-more]").exists()).toBe(true);

    media.track = track;
    await nextTick();
    expect(actionIds(wrapper)).toEqual(["comments", "favorite", "download"]);
    expect(wrapper.findAll("[data-toolbar-more]")).toHaveLength(1);

    status.fmMode = true;
    await nextTick();
    expect(actionIds(wrapper)).toEqual(["comments", "favorite", "download", "fmMode"]);
    const fmButton = wrapper.get('[data-mobile-action="fmMode"]');
    expect(fmButton.attributes("data-variant")).toBe("ghost");
    await fmButton.trigger("click");
    expect(wrapper.get("[data-fm-dialog]").attributes("data-fm-dialog")).toBe("true");
    expect(wrapper.get('[data-mobile-action="fmMode"]').attributes("data-variant")).toBe(
      "tertiary",
    );

    settings.system.download.enabled = false;
    await nextTick();
    expect(actionIds(wrapper)).toEqual(["comments", "favorite", "fmMode"]);

    media.track = null;
    status.fmMode = false;
    await nextTick();
    expect(actionIds(wrapper)).toEqual([]);
    expect(wrapper.findAll("[data-toolbar-more]")).toHaveLength(1);
  });

  it("激活态沿用原图标表达，平台可用性可动态隐藏和恢复入口", async () => {
    media.track = track;
    status.fmMode = true;
    const wrapper = mountControls();
    expect(actionIds(wrapper)).toEqual([
      "comments",
      "favorite",
      "download",
      "desktopLyric",
      "fmMode",
    ]);
    const favoriteIcon = () =>
      wrapper.get('[data-mobile-action="favorite"]').findComponent(SIconSwap);
    expect(favoriteIcon().props("active")).toBe(false);

    settings.isDesktopLyricOpen = true;
    await nextTick();
    const activeLyric = wrapper.get('[data-mobile-action="desktopLyric"]');
    expect(activeLyric.attributes("data-variant")).toBe("tertiary");
    expect(activeLyric.classes()).not.toContain("text-cover/50");

    settings.isDesktopLyricOpen = false;
    await nextTick();
    expect(wrapper.get('[data-mobile-action="desktopLyric"]').classes()).toContain("text-cover/50");

    vi.mocked(favorite.isLiked).mockReturnValue(true);
    media.track = { ...track };
    await nextTick();
    const likedFavorite = wrapper.get('[data-mobile-action="favorite"]');
    expect(likedFavorite.attributes("data-variant")).toBe("ghost");
    expect(likedFavorite.attributes("title")).toBe(zhCN.liked.action.remove);
    expect(likedFavorite.attributes("aria-label")).toBe(zhCN.liked.action.remove);
    expect(favoriteIcon().props("active")).toBe(true);

    await wrapper.setProps({ actionAvailability: { favorite: false, desktopLyric: false } });
    expect(actionIds(wrapper)).toEqual(["comments", "download", "fmMode"]);

    await wrapper.setProps({ actionAvailability: { comments: false } });
    expect(actionIds(wrapper)).toEqual(["favorite", "download", "desktopLyric", "fmMode"]);
  });

  it("追加动作与核心动作共用优先级，溢出项保留顺序、激活态、禁用态和原行为", async () => {
    media.track = track;
    status.fmMode = true;
    settings.isDesktopLyricOpen = true;

    /**
     * 生成可辨认的扩展动作图标
     * @param marker - 图标标记
     * @returns 渲染标记节点的图标组件
     */
    const createExtraIcon = (marker: string): Component =>
      defineComponent({
        name: `ExtraIcon_${marker}`,
        setup: () => () => h("i", { "data-extra-icon": marker }),
      });
    /**
     * 生成扩展动作描述
     * @param id - 动作标识
     * @param label - 菜单文案
     * @param priority - 排序优先级
     * @param icon - 动作图标
     * @param extra - 其他覆盖字段
     * @returns 动作描述符
     */
    const createExtraAction = (
      id: string,
      label: string,
      priority: number,
      icon: Component,
      extra: Partial<ActionBarAction> = {},
    ): ActionBarAction => ({
      id,
      label,
      icon,
      priority,
      visible: true,
      handler: vi.fn(),
      ...extra,
    });

    const extraActive = createExtraAction(
      "extra-active",
      "扩展激活",
      200,
      createExtraIcon("active"),
      {
        active: true,
        title: "扩展激活提示",
        ariaLabel: "扩展激活无障碍",
      },
    );
    const extraDisabled = createExtraAction(
      "extra-disabled",
      "扩展禁用",
      190,
      createExtraIcon("disabled"),
      { disabled: true, title: "扩展禁用提示", ariaLabel: "扩展禁用无障碍" },
    );
    const extraHidden = createExtraAction(
      "extra-hidden",
      "扩展隐藏",
      999,
      createExtraIcon("hidden"),
      {
        visible: false,
      },
    );
    const extraDisabledOverflow = createExtraAction(
      "extra-disabled-overflow",
      "溢出禁用",
      55,
      createExtraIcon("disabled-overflow"),
      { disabled: true },
    );
    const extraPlain = createExtraAction("extra-plain", "扩展普通", 10, createExtraIcon("plain"));

    const wrapper = mountControls({
      extraActions: [extraHidden, extraPlain, extraDisabledOverflow, extraDisabled, extraActive],
    });

    expect(actionIds(wrapper)).toEqual([
      "extra-active",
      "extra-disabled",
      "comments",
      "favorite",
      "download",
    ]);
    expect(wrapper.findAll("[data-mobile-action]")).toHaveLength(5);
    expect(wrapper.findAll("[data-toolbar-more]")).toHaveLength(1);
    expect(
      wrapper
        .findAll("button")
        .filter(
          (button) =>
            button.attributes("data-mobile-action") !== undefined ||
            button.attributes("data-toolbar-more") !== undefined,
        ),
    ).toHaveLength(6);

    const activeButton = wrapper.get('[data-mobile-action="extra-active"]');
    expect(activeButton.attributes("data-variant")).toBe("tertiary");
    expect(activeButton.attributes("title")).toBe("扩展激活提示");
    expect(activeButton.attributes("aria-label")).toBe("扩展激活无障碍");
    expect(activeButton.find('[data-extra-icon="active"]').exists()).toBe(true);

    const disabledButton = wrapper.get('[data-mobile-action="extra-disabled"]');
    expect(disabledButton.attributes("data-variant")).toBe("ghost");
    expect(disabledButton.attributes("title")).toBe("扩展禁用提示");
    expect(disabledButton.attributes("aria-label")).toBe("扩展禁用无障碍");
    expect(disabledButton.find('[data-extra-icon="disabled"]').exists()).toBe(true);
    expect((disabledButton.element as HTMLButtonElement).disabled).toBe(true);

    await activeButton.trigger("click");
    expect(extraActive.handler).toHaveBeenCalledTimes(1);
    await disabledButton.trigger("click");
    expect(extraDisabled.handler).not.toHaveBeenCalled();

    const menuItems = wrapper.findAll("[data-menu-item^='action-bar:']");
    expect(menuItems.map((item) => item.attributes("data-menu-item"))).toEqual([
      "action-bar:desktopLyric",
      "action-bar:fmMode",
      "action-bar:extra-disabled-overflow",
      "action-bar:extra-plain",
    ]);
    expect(menuItems.map((item) => item.text())).toEqual([
      zhCN.player.desktopLyric,
      zhCN.player.fm.modeTooltip,
      "溢出禁用",
      "扩展普通",
    ]);

    const lyricItem = wrapper.get('[data-menu-item="action-bar:desktopLyric"]');
    const fmItem = wrapper.get('[data-menu-item="action-bar:fmMode"]');
    expect(lyricItem.find("[data-action-active-indicator]").exists()).toBe(true);
    expect(fmItem.find("[data-action-active-indicator]").exists()).toBe(false);
    expect(
      wrapper.find('[data-menu-item="action-bar:extra-plain"] [data-extra-icon="plain"]').exists(),
    ).toBe(true);

    const disabledOverflowItem = wrapper.get(
      '[data-menu-item="action-bar:extra-disabled-overflow"]',
    );
    expect((disabledOverflowItem.element as HTMLButtonElement).disabled).toBe(true);
    expect(disabledOverflowItem.attributes("data-disabled")).toBe("true");

    await lyricItem.trigger("click");
    expect(toggleDesktopLyric).toHaveBeenCalledTimes(1);

    await fmItem.trigger("click");
    expect(wrapper.get("[data-fm-dialog]").attributes("data-fm-dialog")).toBe("true");
    expect(
      wrapper
        .get('[data-menu-item="action-bar:fmMode"]')
        .find("[data-action-active-indicator]")
        .exists(),
    ).toBe(true);

    await wrapper.get('[data-menu-item="action-bar:extra-plain"]').trigger("click");
    expect(extraPlain.handler).toHaveBeenCalledTimes(1);

    await disabledOverflowItem.trigger("click");
    wrapper
      .findComponent(SDropdownMenuStub)
      .vm.$emit("select", "action-bar:extra-disabled-overflow");
    await nextTick();
    expect(extraDisabledOverflow.handler).not.toHaveBeenCalled();
    expect(extraHidden.handler).not.toHaveBeenCalled();
  });
});
