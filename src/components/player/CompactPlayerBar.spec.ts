import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { defineComponent, h, nextTick } from "vue";
import type { Track } from "@shared/types/player";
import { formatArtists, resolveTrackCover } from "@shared/utils/track";
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";

const mocks = vi.hoisted(() => ({
  togglePlay: vi.fn(),
  setPlayerExpanded: vi.fn(),
}));

vi.mock("@/core/player", () => ({
  togglePlay: mocks.togglePlay,
  __v_isRef: false,
  __v_isReactive: false,
  __v_isReadonly: false,
}));
vi.mock("@/services/playerTransition", () => ({ setPlayerExpanded: mocks.setPlayerExpanded }));
vi.mock("@/stores/settings", async () => {
  const { defineStore } = await import("pinia");
  return {
    useSettingsStore: defineStore("settings", {
      state: () => ({
        locale: "zh-CN",
        appearance: { showQualitySwitch: false },
        lyric: {
          lyricSourcePreference: "auto",
          lyricSourceOrder: [],
          lyricFormatOrder: [],
          smartPreferOnline: false,
          preferPluginLyric: false,
          detectBackgroundLyrics: false,
          cjkTransform: "none",
          autoGenerateWordByWord: false,
        },
        system: {
          download: { enabled: false },
          desktopLyric: {},
          lyric: { enableOnlineTTMLLyric: false },
          localLyric: { enableLocalLyricOverride: false, repoDirs: [] },
        },
      }),
    }),
  };
});
vi.mock("@/components/player/FullPlayer/shared/QueuePanel.vue", () => ({
  default: defineComponent({
    name: "QueuePanel",
    emits: ["close"],
    setup(_, { emit }) {
      return () =>
        h("button", { "data-queue-panel": "true", onClick: () => emit("close") }, "关闭播放队列");
    },
  }),
}));

import CompactPlayerBar from "./CompactPlayerBar.vue";

const ButtonStub = defineComponent({
  name: "SButton",
  inheritAttrs: false,
  props: {
    size: { type: [Number, String], default: undefined },
    loading: { type: Boolean, default: false },
    disabled: { type: Boolean, default: false },
    title: { type: String, default: undefined },
  },
  setup(props, { attrs, slots }) {
    return () => {
      const { type: _type, variant: _variant, circle: _circle, ripple: _ripple, ...rest } = attrs;
      return h(
        "button",
        {
          ...rest,
          type: "button",
          title: props.title,
          disabled: props.disabled || props.loading,
          "data-size": String(props.size),
          "data-loading": props.loading ? "true" : "false",
        },
        props.loading
          ? [h("span", { "data-loading-indicator": "true" })]
          : (slots.icon?.() ?? slots.default?.()),
      );
    };
  },
});

const SwapStub = defineComponent({
  name: "SIconSwap",
  props: { active: { type: Boolean, default: false } },
  setup(props, { slots }) {
    return () =>
      h("span", { "data-swap": props.active ? "on" : "off" }, [
        props.active ? slots.on?.() : slots.off?.(),
      ]);
  },
});

const ImgStub = defineComponent({
  name: "SImg",
  props: { src: { type: String, default: "" } },
  setup(props) {
    return () => h("img", { src: props.src });
  },
});

const makeIcon = (name: string) =>
  defineComponent({
    name,
    setup: () => () => h("i", { "data-lucide": name }),
  });

const components = {
  SButton: ButtonStub,
  SIconSwap: SwapStub,
  SImg: ImgStub,
  IconLucidePause: makeIcon("IconLucidePause"),
  IconLucidePlay: makeIcon("IconLucidePlay"),
  IconLucideListMusic: makeIcon("IconLucideListMusic"),
};

const trackA: Track = {
  id: "a",
  source: "netease",
  title: "第一首",
  artists: [{ name: "甲" }, { name: "乙" }],
  duration: 180000,
  cover: "https://cover.test/a.jpg",
};
const trackB: Track = {
  id: "b",
  source: "local",
  title: "第二首 本地",
  artists: [],
  duration: 180000,
  cover: "https://cover.test/b.jpg",
};

let pinia: ReturnType<typeof createPinia>;
let status: ReturnType<typeof useStatusStore>;
let media: ReturnType<typeof useMediaStore>;
let wrapper: ReturnType<typeof mount> | undefined;

/** 挂载原始紧凑底栏并等待全局状态投影 */
const mountBar = async () => {
  const i18n = createI18n({
    legacy: false,
    locale: "zh-CN",
    messages: { "zh-CN": { playlist: { title: "播放队列", unknownArtist: "未知歌手" } } },
    missingWarn: false,
    fallbackWarn: false,
  });
  wrapper = mount(CompactPlayerBar, { global: { plugins: [pinia, i18n], components } });
  await nextTick();
  return wrapper;
};

beforeEach(() => {
  vi.clearAllMocks();
  pinia = createPinia();
  setActivePinia(pinia);
  status = useStatusStore();
  media = useMediaStore();
  status.outerQueueOpen = false;
  status.state = "paused";
  status.position = 0;
  status.duration = 0;
  Object.assign(window, { api: { nowPlaying: { update: vi.fn() } } });
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  vi.restoreAllMocks();
});

describe("主页紧凑播放栏还原回归", () => {
  it("空队列保留原单行布局、封面占位和禁用的播放键，列表按钮仍可操作", async () => {
    const bar = await mountBar();
    const row = bar.find(".min-h-16 > .flex.items-center");

    expect(row.classes()).toEqual(
      expect.arrayContaining(["flex", "flex-1", "items-center", "gap-3", "px-4"]),
    );
    expect(row.find('[data-player-cover="bar"]').classes()).toEqual(
      expect.arrayContaining(["size-11", "shrink-0", "rounded-lg"]),
    );
    expect(row.find('[data-player-cover="bar"] img').exists()).toBe(true);

    const toggle = bar.find("[data-player-bar-toggle]");
    expect(toggle.attributes("disabled")).toBe("");
    expect(toggle.attributes("data-size")).toBe("44");
    expect(toggle.attributes("data-loading")).toBe("false");
    expect(toggle.find('[data-swap="off"]').exists()).toBe(true);

    const queue = bar.find("[data-player-bar-queue]");
    expect(queue.attributes("disabled")).toBeUndefined();
    expect(queue.attributes("title")).toBe("播放队列");
    expect(queue.attributes("data-size")).toBe("44");
    expect(queue.find('[data-lucide="IconLucideListMusic"]').exists()).toBe(true);

    expect(bar.find("[data-player-bar-actions]").exists()).toBe(false);
    expect(bar.find("[data-player-bar-lyric]").exists()).toBe(false);
    expect(bar.text()).not.toMatch(/收藏|下载|音质|评分|分面/);
    expect(
      (bar.find('[aria-hidden="true"]').element.firstElementChild as HTMLElement).style.width,
    ).toBe("0%");
  });

  it("曲名与歌手共用左侧紧凑列，切换歌曲后同列重算并保持播放与队列可用", async () => {
    media.setTrack(trackA);
    status.state = "playing";
    status.position = 45000;
    status.duration = 120000;
    const bar = await mountBar();
    const text = bar.find(".min-w-0.flex-1");
    const spans = text.findAll("span");
    const cover = bar.find('[data-player-cover="bar"] img');

    expect(text.classes()).toEqual(
      expect.arrayContaining(["flex", "min-w-0", "flex-1", "flex-col", "items-start", "gap-0.5"]),
    );
    expect(spans).toHaveLength(2);
    expect(spans[0].classes()).toContain("text-sm");
    expect(spans[1].classes()).toContain("text-xs");
    expect(spans.every((span) => span.classes().includes("leading-tight"))).toBe(true);
    expect(spans[0].text()).toBe("第一首");
    expect(spans[1].text()).toBe(formatArtists(trackA.artists));
    expect(cover.attributes("src")).toBe(resolveTrackCover(trackA));
    expect(
      (bar.find('[aria-hidden="true"]').element.firstElementChild as HTMLElement).style.width,
    ).toBe("37.5%");
    expect(bar.find("[data-player-bar-toggle]").find('[data-swap="on"]').exists()).toBe(true);
    expect(bar.find("[data-player-bar-toggle]").attributes("disabled")).toBeUndefined();

    status.state = "paused";
    media.setTrack(trackB);
    await nextTick();
    expect(text.findAll("span")[0].text()).toBe(trackB.title);
    expect(text.findAll("span")[1].text()).toBe("未知歌手");
    expect(bar.find('[data-player-cover="bar"] img').attributes("src")).toBe(
      resolveTrackCover(trackB),
    );
    expect(bar.find("[data-player-bar-toggle]").find('[data-swap="off"]').exists()).toBe(true);
    expect(bar.find("[data-player-bar-queue]").exists()).toBe(true);
  });

  it("点击播放、封面与曲目信息、队列按钮及关闭动作均调用对应全局操作", async () => {
    media.setTrack(trackA);
    const bar = await mountBar();

    await bar.find("[data-player-bar-toggle]").trigger("click");
    expect(mocks.togglePlay).toHaveBeenCalledTimes(1);

    await bar.find('[data-player-cover="bar"]').trigger("click");
    await bar.find(".min-w-0.flex-1").trigger("click");
    expect(mocks.setPlayerExpanded).toHaveBeenCalledTimes(2);
    expect(mocks.setPlayerExpanded).toHaveBeenLastCalledWith(true);

    const queue = bar.find("[data-player-bar-queue]");
    await queue.trigger("click");
    await nextTick();
    expect(status.outerQueueOpen).toBe(true);
    expect(bar.find("[data-queue-panel]").exists()).toBe(true);
    expect(queue.classes()).not.toContain("text-on-surface-variant");

    await bar.find("[data-queue-panel]").trigger("click");
    await nextTick();
    expect(status.outerQueueOpen).toBe(false);
    expect(bar.find("[data-queue-panel]").exists()).toBe(false);
    expect(queue.classes()).toContain("text-on-surface-variant");

    await queue.trigger("click");
    await nextTick();
    expect(status.outerQueueOpen).toBe(true);
    await queue.trigger("click");
    await nextTick();
    expect(status.outerQueueOpen).toBe(false);
  });
});
