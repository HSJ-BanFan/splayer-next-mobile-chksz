import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { defineComponent, reactive, nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentSource, MusicCommentPage, MusicCommentResponse } from "@shared/types/comment";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  sources: vi.fn(),
  get: vi.fn(),
  replies: vi.fn(),
  onStatus: vi.fn(),
  toast: vi.fn(),
  toggleVoice: vi.fn(),
  seekVoice: vi.fn(),
  stopVoice: vi.fn(),
  activeVoiceId: null as { value: string | null } | null,
  voicePlaying: null as { value: boolean } | null,
  voiceCurrentTime: null as { value: number } | null,
  voiceDuration: null as { value: number } | null,
}));
vi.mock("@/utils/voicePlayer", async () => {
  const { ref } = await import("vue");
  mocks.activeVoiceId = ref<string | null>(null);
  mocks.voicePlaying = ref(false);
  mocks.voiceCurrentTime = ref(0);
  mocks.voiceDuration = ref(0);
  return {
    activeVoiceId: mocks.activeVoiceId,
    voicePlaying: mocks.voicePlaying,
    voiceCurrentTime: mocks.voiceCurrentTime,
    voiceDuration: mocks.voiceDuration,
    toggleVoice: mocks.toggleVoice,
    seekVoice: mocks.seekVoice,
    stopVoice: mocks.stopVoice,
  };
});
vi.mock("@/stores/status", () => ({ useStatusStore: () => status }));
vi.mock("@/composables/useToast", () => ({ toast: { error: mocks.toast } }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
import MusicCommentsDialog from "./MusicCommentsDialog.vue";

enableAutoUnmount(afterEach);

const track: Track = { id: "same", source: "netease", title: "歌曲", artists: [], duration: 1000 };
const status = reactive({ commentsOpen: false, commentsTrack: track as Track | null });
const builtin: CommentSource = {
  id: "builtin:netease",
  platform: "netease",
  kind: "builtin",
  name: "网易云",
  sorts: ["recommended", "hot", "new"],
};
const plugin: CommentSource = {
  id: "plugin:demo:wy",
  platform: "netease",
  kind: "plugin",
  name: "插件",
  pluginId: "demo",
  pluginSource: "wy",
  sorts: ["hot", "new"],
};

const Dialog = defineComponent({
  props: { open: Boolean },
  template: '<div v-if="open"><slot /></div>',
});
const Button = defineComponent({ template: "<button><slot /></button>" });
const Tabs = defineComponent({
  props: { tabs: Array, modelValue: String },
  emits: ["update:modelValue"],
  template:
    '<nav><button v-for="tab in tabs" :key="tab.key" @click="$emit(\'update:modelValue\', tab.key)">{{ tab.label }}</button></nav>',
});
const Select = defineComponent({
  props: { options: Array, modelValue: String },
  emits: ["update:modelValue"],
  template:
    '<aside><button v-for="option in options" :key="option.value" @click="$emit(\'update:modelValue\', option.value)">{{ option.label }}</button></aside>',
});
const List = defineComponent({
  props: { items: Array },
  emits: ["reachBottom"],
  methods: { scrollTo: vi.fn() },
  template:
    '<section><div v-for="item in items" :key="item.id"><slot :item="item" /></div><button data-more @click="$emit(\'reachBottom\')">more</button><slot name="footer" /></section>',
});
const global = {
  // 语音进度使用可发出真实拖动事件的边界替身
  stubs: {
    SDialog: Dialog,
    SButton: Button,
    STabs: Tabs,
    SPopselect: Select,
    SVirtualList: List,
    SImg: true,
    STag: { template: "<span><slot /></span>" },
    SLoading: true,
    SSlider: {
      props: ["modelValue", "max"],
      emits: ["dragStart", "change", "dragEnd"],
      template:
        "<div><button data-seek @click=\"$emit('dragStart', 1000); $emit('change', 1500); $emit('dragEnd', 1500)\">seek</button><span>{{ modelValue }}/{{ max }}</span></div>",
    },
  },
};

/**
 * 创建成功评论响应
 * @param list - 测试评论
 * @param overrides - 分页覆盖
 * @returns 评论响应
 */
const response = (
  list: MusicCommentPage["list"],
  overrides: Partial<MusicCommentPage> = {},
): MusicCommentResponse => ({
  ok: true,
  data: { list, total: 100, page: 1, limit: 20, hasMore: false, ...overrides },
});

/**
 * 打开评论弹窗并等待首次请求完成
 * @returns 真实弹窗组件
 */
const openDialog = async () => {
  const wrapper = mount(MusicCommentsDialog, { global });
  status.commentsOpen = true;
  await flushPromises();
  return wrapper;
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.activeVoiceId!.value = null;
  mocks.voicePlaying!.value = false;
  mocks.voiceCurrentTime!.value = 0;
  mocks.voiceDuration!.value = 0;
  mocks.toggleVoice.mockReset().mockResolvedValue(undefined);
  mocks.seekVoice.mockReset().mockResolvedValue(undefined);
  status.commentsOpen = false;
  status.commentsTrack = { ...track };
  mocks.sources.mockResolvedValue([builtin, plugin]);
  mocks.get.mockResolvedValue(response([{ id: "first", userName: "用户", text: "正文" }]));
  mocks.replies.mockResolvedValue({ ok: true, data: { list: [], total: 0, hasMore: false } });
  mocks.onStatus.mockReturnValue(vi.fn());
  Object.defineProperty(window, "api", {
    configurable: true,
    value: { comments: mocks, plugins: { onStatus: mocks.onStatus } },
  });
});

describe("MusicCommentsDialog 富评论行为", () => {
  it("过滤后空页仍消费有效游标，直到取得本歌曲评论", async () => {
    mocks.get
      .mockResolvedValueOnce(response([], { hasMore: true, nextCursor: "next-1" }))
      .mockResolvedValueOnce(response([], { page: 2, hasMore: true, nextCursor: "next-2" }))
      .mockResolvedValueOnce(
        response([{ id: "own", userName: "用户", text: "本歌曲后续评论" }], {
          page: 3,
          hasMore: false,
        }),
      );
    const wrapper = await openDialog();
    expect(
      mocks.get.mock.calls.map(([query]) => ({ page: query.page, cursor: query.cursor })),
    ).toEqual([
      { page: 1, cursor: undefined },
      { page: 2, cursor: "next-1" },
      { page: 3, cursor: "next-2" },
    ]);
    expect(wrapper.text()).toContain("本歌曲后续评论");
    expect(wrapper.text()).not.toContain("comments.empty");
    wrapper.unmount();
  });

  it("空页自动推进有界，仍有有效游标时提供继续加载入口", async () => {
    mocks.get
      .mockResolvedValueOnce(response([], { hasMore: true, nextCursor: "next-1" }))
      .mockResolvedValueOnce(response([], { page: 2, hasMore: true, nextCursor: "next-2" }))
      .mockResolvedValueOnce(response([], { page: 3, hasMore: true, nextCursor: "next-3" }))
      .mockResolvedValueOnce(
        response([{ id: "own", userName: "用户", text: "第四页本歌曲评论" }], {
          page: 4,
          hasMore: false,
        }),
      );
    const wrapper = await openDialog();
    expect(mocks.get).toHaveBeenCalledTimes(3);
    expect(wrapper.text()).not.toContain("comments.empty");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "common.next")!
      .trigger("click");
    await flushPromises();
    expect(mocks.get.mock.lastCall![0]).toMatchObject({ page: 4, cursor: "next-3" });
    expect(wrapper.text()).toContain("第四页本歌曲评论");
    wrapper.unmount();
  });

  it("过滤空页遇到不前进或循环游标停止，原始空页结束不额外请求", async () => {
    mocks.get
      .mockResolvedValueOnce(response([], { hasMore: true, nextCursor: "next-1" }))
      .mockResolvedValueOnce(response([], { page: 2, hasMore: true, nextCursor: "next-1" }));
    const wrapper = await openDialog();
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain("comments.empty");
    wrapper.unmount();
    mocks.get
      .mockClear()
      .mockResolvedValueOnce(response([], { hasMore: true, nextCursor: "cycle-1" }))
      .mockResolvedValueOnce(response([], { page: 2, hasMore: true, nextCursor: "cycle-2" }))
      .mockResolvedValueOnce(response([], { page: 3, hasMore: true, nextCursor: "cycle-1" }));
    const cycle = await openDialog();
    expect(mocks.get).toHaveBeenCalledTimes(3);
    expect(cycle.text()).toContain("comments.empty");
    cycle.unmount();
    mocks.get.mockClear().mockResolvedValue(response([], { hasMore: false }));
    const empty = await openDialog();
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(empty.text()).toContain("comments.empty");
    empty.unmount();
  });

  it("新启用就绪插件更新来源，同时保留有效选择、排序和评论", async () => {
    mocks.sources.mockResolvedValueOnce([builtin]);
    const wrapper = await openDialog();
    expect(wrapper.findComponent(Tabs).props("tabs")).toHaveLength(1);
    mocks.sources.mockResolvedValue([builtin, plugin]);
    mocks.onStatus.mock.lastCall![0]({
      manifest: { id: "demo" },
      enabled: true,
      status: { state: "ready" },
    });
    await flushPromises();
    expect(wrapper.findComponent(Tabs).props("tabs")).toHaveLength(2);
    expect(wrapper.findComponent(Tabs).props("modelValue")).toBe(builtin.id);
    expect(wrapper.text()).toContain("正文");
    expect(mocks.get).toHaveBeenCalledTimes(1);
    await wrapper.findComponent(Tabs).findAll("button")[1].trigger("click");
    await flushPromises();
    expect(mocks.get.mock.lastCall![0]).toMatchObject({ sourceId: plugin.id, sort: "hot" });
    wrapper.unmount();
  });
  it("只请求来源的默认排序，切换热门/最新并按游标连续加载、去重和结束", async () => {
    const wrapper = await openDialog();
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.get.mock.lastCall![0].sort).toBe("recommended");
    mocks.get.mockResolvedValueOnce(
      response([{ id: "first", userName: "用户", text: "最新" }], {
        hasMore: true,
        nextCursor: "next",
      }),
    );
    await wrapper.findComponent(Select).findAll("button")[2].trigger("click");
    await flushPromises();
    expect(mocks.get.mock.lastCall![0].sort).toBe("new");
    mocks.get.mockResolvedValueOnce(
      response(
        [
          { id: "first", userName: "用户", text: "重复" },
          { id: "second", userName: "用户", text: "追加" },
        ],
        { page: 2, hasMore: false },
      ),
    );
    await wrapper.find("[data-more]").trigger("click");
    await flushPromises();
    expect(mocks.get.mock.lastCall![0]).toMatchObject({ page: 2, cursor: "next" });
    expect(wrapper.text()).toContain("追加");
    expect(wrapper.text()).not.toContain("重复");
    const count = mocks.get.mock.calls.length;
    await wrapper.find("[data-more]").trigger("click");
    await flushPromises();
    expect(mocks.get).toHaveBeenCalledTimes(count);
    wrapper.unmount();
  });

  it("主创、图片、纯语音与转写存在，语音按钮和拖动接入独立播放器", async () => {
    mocks.get.mockResolvedValue(
      response([
        {
          id: "voice",
          userName: "主创",
          text: "",
          isCreator: true,
          images: ["https://a.png"],
          voice: { url: "https://a.mp3", duration: 3000, transcript: "转写内容", tag: "12人听过" },
        },
      ]),
    );
    const wrapper = await openDialog();
    expect(wrapper.text()).toContain("comments.creator");
    expect(wrapper.text()).toContain("转写内容");
    expect(wrapper.text()).toContain("comments.voice");
    await wrapper.find('[data-voice-id="voice"]').trigger("click");
    expect(mocks.toggleVoice).toHaveBeenCalledWith(
      "voice",
      "https://a.mp3",
      expect.objectContaining({ duration: 3000 }),
    );
    await wrapper.find("[data-seek]").trigger("click");
    expect(mocks.seekVoice).toHaveBeenCalledWith(
      "voice",
      "https://a.mp3",
      1500,
      expect.objectContaining({ duration: 3000 }),
    );
    mocks.activeVoiceId!.value = "voice";
    mocks.voicePlaying!.value = true;
    mocks.voiceCurrentTime!.value = 2000;
    mocks.voiceDuration!.value = 4500;
    await nextTick();
    expect(wrapper.find('[data-voice-id="voice"]').attributes("aria-label")).toBe("common.pause");
    expect(wrapper.find("s-img-stub").exists()).toBe(true);
    const toggle = wrapper.find(".transcript-toggle");
    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("true");
    wrapper.unmount();
    expect(mocks.stopVoice).toHaveBeenCalled();
  });

  it("语音失败显示重试状态，关闭和评论上下文变化停止预览", async () => {
    mocks.get.mockResolvedValue(
      response([
        {
          id: "voice",
          userName: "用户",
          text: "",
          voice: { url: "https://a.mp3", duration: 3000 },
        },
      ]),
    );
    mocks.toggleVoice.mockImplementation(async (_id, _url, options) => {
      options.onError(new Error("decode failed"));
    });
    const wrapper = await openDialog();
    await wrapper.find('[data-voice-id="voice"]').trigger("click");
    expect(wrapper.find('[role="alert"]').text()).toBe("comments.voiceFailed");
    expect(mocks.toast).toHaveBeenCalledWith("comments.voiceFailed");
    const stops = mocks.stopVoice.mock.calls.length;
    status.commentsTrack = { ...track, id: "new-song" };
    await flushPromises();
    expect(mocks.stopVoice.mock.calls.length).toBeGreaterThan(stops);
    const beforeClose = mocks.stopVoice.mock.calls.length;
    status.commentsOpen = false;
    await nextTick();
    expect(mocks.stopVoice.mock.calls.length).toBeGreaterThan(beforeClose);
    wrapper.unmount();
  });

  it("楼层使用实际线程、时间游标；分页失败保留缓存并支持重试", async () => {
    mocks.get.mockResolvedValue(
      response([
        {
          id: "parent",
          threadId: "R_SO_4_9",
          userName: "用户",
          text: "父评论",
          replyTotal: 8,
          hasMoreReply: true,
        },
      ]),
    );
    mocks.replies.mockResolvedValueOnce({
      ok: true,
      data: {
        list: [{ id: "r1", userName: "回复者", text: "首批回复" }],
        total: 8,
        hasMore: true,
        nextCursor: "123",
      },
    });
    const wrapper = await openDialog();
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("comments.expandReplies"))!
      .trigger("click");
    await flushPromises();
    expect(mocks.replies.mock.lastCall![0]).toMatchObject({
      commentId: "parent",
      threadId: "R_SO_4_9",
      cursor: undefined,
    });
    mocks.replies.mockResolvedValueOnce({ ok: false, error: "楼层拒绝" });
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("comments.loadMoreReplies"))!
      .trigger("click");
    await flushPromises();
    expect(mocks.replies.mock.lastCall![0].cursor).toBe("123");
    expect(wrapper.text()).toContain("首批回复");
    expect(wrapper.text()).toContain("楼层拒绝");
    expect(wrapper.find('[role="alert"]').text()).toContain("common.retry");
    wrapper.unmount();
  });

  it("切换来源后迟到响应不得覆盖新来源，插件没有推荐与联网楼层入口", async () => {
    let resolve!: (value: MusicCommentResponse) => void;
    mocks.get.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const wrapper = await openDialog();
    mocks.get.mockResolvedValueOnce(
      response([
        { id: "plugin", userName: "插件", text: "插件结果", replyTotal: 2, hasMoreReply: true },
      ]),
    );
    await wrapper.findComponent(Tabs).findAll("button")[1].trigger("click");
    await flushPromises();
    resolve(response([{ id: "late", userName: "旧源", text: "迟到结果" }]));
    await flushPromises();
    expect(wrapper.text()).toContain("插件结果");
    expect(wrapper.text()).not.toContain("迟到结果");
    expect(wrapper.findComponent(Select).props("options")).toHaveLength(2);
    expect(wrapper.text()).not.toContain("comments.expandReplies");
    wrapper.unmount();
  });

  it("同 ID 切歌到另一平台后旧响应与来源不可写回", async () => {
    let resolve!: (value: MusicCommentResponse) => void;
    mocks.get.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const wrapper = await openDialog();
    status.commentsTrack = { ...track, source: "qqmusic" };
    await flushPromises();
    resolve(response([{ id: "late", userName: "旧曲", text: "迟到歌曲" }]));
    await flushPromises();
    expect(wrapper.text()).not.toContain("迟到歌曲");
    expect(wrapper.text()).toContain("comments.noSource");
    expect(wrapper.findComponent(Tabs).exists()).toBe(false);
    wrapper.unmount();
  });

  it("停用插件使进行中的响应失效并重新选择可用来源", async () => {
    mocks.sources.mockResolvedValue([plugin]);
    let resolve!: (value: MusicCommentResponse) => void;
    mocks.get.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const wrapper = await openDialog();
    mocks.sources.mockResolvedValue([builtin]);
    mocks.get.mockResolvedValueOnce(
      response([{ id: "builtin", userName: "用户", text: "内置结果" }]),
    );
    mocks.onStatus.mock.lastCall![0]({ manifest: { id: "demo" }, enabled: false });
    await flushPromises();
    resolve(response([{ id: "late", userName: "插件", text: "停用后的迟到" }]));
    await flushPromises();
    expect(wrapper.text()).toContain("内置结果");
    expect(wrapper.text()).not.toContain("停用后的迟到");
    wrapper.unmount();
  });

  it("业务错误展示可重试结果，关闭弹窗后迟到失败不弹错误", async () => {
    mocks.get.mockResolvedValueOnce({ ok: false, error: "业务拒绝" });
    const wrapper = await openDialog();
    expect(wrapper.text()).toContain("业务拒绝");
    let reject!: (error: Error) => void;
    mocks.get.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("common.retry"))!
      .trigger("click");
    status.commentsOpen = false;
    await nextTick();
    reject(new Error("迟到失败"));
    await flushPromises();
    expect(mocks.toast).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});
