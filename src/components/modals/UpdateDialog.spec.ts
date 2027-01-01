// @vitest-environment jsdom
// 与发布说明净化测试使用同一 DOM 实现，覆盖 HTML 插入弹窗后的实际结构

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { reactive } from "vue";
import { parseLatestReleaseAtom } from "@/apis/github";
import { openExternal } from "@/utils/url";
import UpdateDialog from "./UpdateDialog.vue";

/** 弹窗只需要版本号和发布页地址，其余字段按需缺省 */
type MockMeta = { version: string; htmlUrl?: string; releaseNotes?: string } | null;

const mocks = vi.hoisted(() => ({
  store: {
    visible: true,
    progressOpen: false,
    downloadIconVisible: false,
    phase: "available",
    errorSource: undefined as string | undefined,
    errorMessage: "",
    canInstall: true,
    meta: null as MockMeta,
    percent: 0,
    bytes: 0,
    total: 0,
    startDownload: vi.fn(),
    install: vi.fn(),
    ignore: vi.fn(),
    openDownloadPage: vi.fn(),
    closeDialog: vi.fn(),
  },
  settings: {
    system: { update: { useMirror: false, mirrors: [] as string[] } },
    setSystem: vi.fn(),
  },
}));
vi.mock("@/stores/update", () => ({ useUpdateStore: () => mocks.store }));
vi.mock("@/stores/settings", () => ({ useSettingsStore: () => mocks.settings }));
vi.mock("@/utils/config", () => ({ APP_VERSION: "1.0.0", IS_APPX: false }));
vi.mock("@/utils/format", () => ({ formatFileSize: () => "0 B" }));
vi.mock("@/utils/url", () => ({ openExternal: vi.fn() }));

const mountDialog = () =>
  mount(UpdateDialog, {
    global: {
      plugins: [
        createI18n({ legacy: false, locale: "zh-CN", missingWarn: false, fallbackWarn: false }),
      ],
      components: {
        SDialog: { template: '<div><slot/><slot name="footer" :close="() => {}"/></div>' },
        SButton: { props: ["disabled"], template: '<button :disabled="disabled"><slot/></button>' },
        UpdateMirrorDialog: {
          props: ["open"],
          template: '<div class="mirror-dialog" :data-open="open" />',
        },
      },
    },
  });

/** 按文案找按钮 */
const findButton = (wrapper: ReturnType<typeof mountDialog>, text: string) =>
  wrapper.findAll("button").find((button) => button.text() === text);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.store = reactive({
    ...mocks.store,
    visible: true,
    progressOpen: false,
    downloadIconVisible: false,
    phase: "available",
    errorSource: undefined,
    errorMessage: "",
    canInstall: true,
    meta: null,
    percent: 0,
    bytes: 0,
    total: 0,
  });
  mocks.settings.system.update.useMirror = false;
});

describe("更新弹窗的阶段动作", () => {
  it("可用版本显示下载操作", async () => {
    const wrapper = mountDialog();
    await findButton(wrapper, "update.download")!.trigger("click");
    expect(mocks.store.startDownload).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it("下载中切换为进度窗口并提示后台继续", () => {
    mocks.store.downloadIconVisible = true;
    mocks.store.phase = "downloading";
    mocks.store.percent = 42;
    mocks.store.total = 1024;
    const wrapper = mountDialog();

    expect(wrapper.text()).toContain("42%");
    expect(wrapper.text()).toContain("update.backgroundHint");
    expect(findButton(wrapper, "update.continueInBackground")).toBeTruthy();
    expect(findButton(wrapper, "update.download")).toBeUndefined();
    wrapper.unmount();
  });

  it("下载完成后由用户手动点安装", async () => {
    mocks.store.downloadIconVisible = true;
    mocks.store.progressOpen = true;
    mocks.store.phase = "downloaded";
    mocks.store.percent = 100;
    const wrapper = mountDialog();

    expect(wrapper.text()).toContain("update.installHint");
    await findButton(wrapper, "update.install")!.trigger("click");
    expect(mocks.store.install).toHaveBeenCalledOnce();
    expect(mocks.store.startDownload).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("下载失败就地重试下载", async () => {
    mocks.store.downloadIconVisible = true;
    mocks.store.phase = "error";
    mocks.store.errorSource = "download";
    const wrapper = mountDialog();

    await findButton(wrapper, "update.retryDownload")!.trigger("click");
    expect(mocks.store.startDownload).toHaveBeenCalledOnce();
    expect(mocks.store.install).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("安装失败仍展示安装重试，不误触发重新下载", async () => {
    mocks.store.downloadIconVisible = true;
    mocks.store.phase = "downloaded";
    mocks.store.errorSource = "install";
    const wrapper = mountDialog();

    await findButton(wrapper, "update.install")!.trigger("click");
    expect(mocks.store.install).toHaveBeenCalledOnce();
    expect(mocks.store.startDownload).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("安装失败展示原生给出的具体原因，并隐藏下载完成提示", () => {
    mocks.store.downloadIconVisible = true;
    mocks.store.progressOpen = true;
    mocks.store.phase = "downloaded";
    mocks.store.errorSource = "install";
    mocks.store.errorMessage = "请在系统设置中允许本应用安装未知应用，返回后再次点击「安装」";
    const wrapper = mountDialog();

    expect(wrapper.text()).toContain(
      "请在系统设置中允许本应用安装未知应用，返回后再次点击「安装」",
    );
    expect(wrapper.text()).not.toContain("update.installHint");
    expect(wrapper.text()).not.toContain("update.failed");
    wrapper.unmount();
  });

  it("没有具体原因时错误提示回退到通用文案", () => {
    mocks.store.downloadIconVisible = true;
    mocks.store.progressOpen = true;
    mocks.store.phase = "downloaded";
    mocks.store.errorSource = "install";
    const wrapper = mountDialog();

    expect(wrapper.text()).toContain("update.failed");
    wrapper.unmount();
  });

  it("下载失败时展示具体原因且不误显示下载完成提示", () => {
    mocks.store.downloadIconVisible = true;
    mocks.store.phase = "error";
    mocks.store.errorSource = "download";
    mocks.store.errorMessage = "返回网页而不是安装包";
    const wrapper = mountDialog();

    expect(wrapper.text()).toContain("返回网页而不是安装包");
    expect(wrapper.text()).not.toContain("update.installHint");
    wrapper.unmount();
  });

  it.each(["checking", "cancelling", "idle"])("%s 不提供下载或安装操作", (phase) => {
    mocks.store.phase = phase;
    const wrapper = mountDialog();
    expect(wrapper.text()).not.toContain("update.downloadTitle");
    expect(findButton(wrapper, "update.download")).toBeUndefined();
    expect(findButton(wrapper, "update.install")).toBeUndefined();
    wrapper.unmount();
  });

  it("忽略按钮关闭弹窗并记住该版本", async () => {
    mocks.store.meta = { version: "2.0.0" };
    const wrapper = mountDialog();

    await findButton(wrapper, "update.ignore")!.trigger("click");
    expect(mocks.store.ignore).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it("发布页按钮优先使用检查结果里的原地址", async () => {
    const htmlUrl = "https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/tag/v2.0.0";
    mocks.store.meta = { version: "2.0.0", htmlUrl };
    const wrapper = mountDialog();

    await findButton(wrapper, "update.releasePage")!.trigger("click");
    expect(vi.mocked(openExternal)).toHaveBeenCalledWith(htmlUrl);
    wrapper.unmount();
  });

  it("缺少原地址时按版本号拼出发布页，说明为空也不影响按钮", async () => {
    mocks.store.meta = { version: "2.0.0", releaseNotes: "" };
    const wrapper = mountDialog();

    expect(wrapper.text()).toContain("update.notesTitle");
    await findButton(wrapper, "update.releasePage")!.trigger("click");
    expect(vi.mocked(openExternal)).toHaveBeenCalledWith(`${__APP_REPO_URL__}/releases/tag/v2.0.0`);
    wrapper.unmount();
  });

  it("开启加速下载时提示镜像风险，并可直接跳转 GitHub Release", async () => {
    const htmlUrl = "https://github.com/LiuyeStudio/SPlayer-Next-Mobile/releases/tag/v2.0.0";
    mocks.settings.system.update.useMirror = true;
    mocks.store.meta = { version: "2.0.0", htmlUrl };
    const wrapper = mountDialog();

    expect(wrapper.text()).toContain("update.mirrorWarning");
    await findButton(wrapper, "update.goGitHubRelease")!.trigger("click");
    expect(vi.mocked(openExternal)).toHaveBeenCalledWith(htmlUrl);
    wrapper.unmount();
  });

  it("未开启加速下载时不提示镜像风险", () => {
    mocks.store.meta = { version: "2.0.0" };
    const wrapper = mountDialog();

    expect(wrapper.text()).not.toContain("update.mirrorWarning");
    wrapper.unmount();
  });

  it("下载进度页提供加速入口，点击打开共用的配置弹窗", async () => {
    mocks.store.downloadIconVisible = true;
    mocks.store.phase = "downloading";
    const wrapper = mountDialog();

    expect(wrapper.find(".mirror-dialog").attributes("data-open")).toBe("false");
    await findButton(wrapper, "update.slowHint")!.trigger("click");
    expect(wrapper.find(".mirror-dialog").attributes("data-open")).toBe("true");
    wrapper.unmount();
  });

  it("已启用加速下载时进度页不再提示启用加速", () => {
    mocks.settings.system.update.useMirror = true;
    mocks.store.downloadIconVisible = true;
    mocks.store.phase = "downloading";
    const wrapper = mountDialog();

    expect(findButton(wrapper, "update.slowHint")).toBeUndefined();
    wrapper.unmount();
  });

  it("Atom 发布说明在弹窗中显示标题、引用和列表，不显示 HTML 标签", () => {
    const detail = parseLatestReleaseAtom(
      `<feed><entry>
        <updated>2027-01-01T12:00:00Z</updated>
        <link rel="alternate" href="${__APP_REPO_URL__}/releases/tag/v1.5.0"/>
        <content type="html">&lt;h1&gt;SPlayer-Next v1.5.0&lt;/h1&gt;
          &lt;blockquote&gt;&lt;p&gt;正式 v1.5.0 / Android versionCode 20&lt;/p&gt;&lt;/blockquote&gt;
          &lt;ul&gt;&lt;li&gt;修复首页推荐&lt;/li&gt;&lt;li&gt;改善评论布局&lt;/li&gt;&lt;/ul&gt;
        </content>
      </entry></feed>`,
      __APP_REPO_URL__,
    );
    expect(detail).not.toBeNull();
    mocks.store.meta = { version: detail!.version, releaseNotes: detail!.notes };
    const wrapper = mountDialog();
    const notes = wrapper.find(".markdown-body");

    expect(notes.find("h1").exists()).toBe(true);
    expect(notes.find("h1").text()).toBe("SPlayer-Next v1.5.0");
    expect(notes.find("blockquote p").text()).toContain("Android versionCode 20");
    expect(notes.findAll("ul li").map((item) => item.text())).toEqual([
      "修复首页推荐",
      "改善评论布局",
    ]);
    expect(notes.text()).not.toContain("<h1>");
    wrapper.unmount();
  });

  it("发布说明中的脚本、事件处理器与危险协议链接不会进入 DOM", () => {
    mocks.store.meta = {
      version: "2.0.0",
      releaseNotes: [
        "## 更新内容",
        '<img src=x onerror="alert(1)">',
        '<script>window.api.system.openExternal("https://evil.example")</script>',
        "[脚本](javascript:alert(1))",
        "[发布页](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases)",
      ].join("\n\n"),
    };
    const wrapper = mountDialog();
    const notes = wrapper.find(".markdown-body");

    expect(notes.find("h2").text()).toBe("更新内容");
    expect(notes.find("script").exists()).toBe(false);
    expect(notes.find("img").exists()).toBe(false);
    expect(notes.find("[onerror]").exists()).toBe(false);
    expect(notes.find("a[href^='javascript' i]").exists()).toBe(false);
    expect(notes.text()).not.toContain("<script>");
    expect(notes.find("a").attributes("href")).toBe(
      "https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/releases",
    );
    expect(notes.find("a").attributes("rel")).toBe("noopener noreferrer");
    wrapper.unmount();
  });
});
