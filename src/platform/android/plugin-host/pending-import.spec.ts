import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  take: vi.fn(),
  subscribe: vi.fn(),
  preview: vi.fn(),
  confirm: vi.fn(),
  listPlugins: vi.fn(),
  pluginsList: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock("../plugins/system", () => ({
  consumePendingPluginScript: mocks.take,
  onScriptImportRequested: mocks.subscribe,
}));
vi.mock("./registry", () => ({
  previewPluginSource: mocks.preview,
  listPlugins: mocks.listPlugins,
}));
vi.mock("./install-preview", () => ({
  requestInstallConfirmation: mocks.confirm,
}));
vi.mock("@/composables/useToast", () => ({
  toast: { success: mocks.success, error: mocks.error, warning: mocks.warning },
}));
vi.mock("@/i18n", () => ({
  default: {
    global: {
      t: (key: string, params?: Record<string, string>) =>
        params ? `${key}:${JSON.stringify(params)}` : key,
    },
  },
}));

/** 系统送来一份可用脚本 */
const ready = { status: "ready" as const, name: "demo.js", text: "/* demo */" };

/** 装好后的插件信息，插件名来自脚本自己声明的清单 */
const pluginInfo = {
  manifest: { id: "demo", name: "示例插件" },
};

/** 导入 pending-import 模块，模块级消费队列每个用例都要重新来过 */
const importModule = async () => {
  vi.resetModules();
  return import("./pending-import");
};

/** 让挂起的 promise 链跑完 */
const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

/** 假的 document：模块用 visibilitychange 补消费，真 document 上的监听会跨用例残留 */
const createDocument = () => {
  const listeners = new Map<string, EventListener>();
  return {
    visibilityState: "visible",
    addEventListener: (type: string, listener: EventListener) => listeners.set(type, listener),
    trigger: (type: string) => listeners.get(type)?.(new Event(type)),
  };
};

let doc: ReturnType<typeof createDocument>;

/** 预览返回的清单摘要 */
const previewItem = {
  token: "token-demo",
  id: "demo",
  name: "示例插件",
  version: "1.0.0",
  description: "",
  author: "",
  homepage: "",
  grant: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  doc = createDocument();
  vi.stubGlobal("document", doc);
  window.api = { plugins: { list: mocks.pluginsList } } as never;
  mocks.pluginsList.mockResolvedValue([]);
  mocks.preview.mockResolvedValue({ ok: true, preview: previewItem });
  mocks.confirm.mockResolvedValue({ ok: true, id: "demo" });
  mocks.listPlugins.mockReturnValue([pluginInfo]);
  mocks.subscribe.mockReturnValue(vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("consumePendingPluginScript", () => {
  it("取到脚本后先初始化注册表再预览并等待确认，通过后提示插件名", async () => {
    const { consumePendingPluginScript } = await importModule();
    mocks.take.mockResolvedValue(ready);

    await consumePendingPluginScript();

    expect(mocks.preview).toHaveBeenCalledWith("/* demo */");
    expect(mocks.confirm).toHaveBeenCalledWith(previewItem);
    // 预览必须排在列表调用之后，否则注册表还没初始化就落盘
    expect(mocks.pluginsList.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.preview.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(mocks.success).toHaveBeenCalledWith(
      'settings.plugins.openWithSuccess:{"name":"示例插件"}',
    );
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("插件清单取不到名字时用来源文件名提示", async () => {
    const { consumePendingPluginScript } = await importModule();
    mocks.take.mockResolvedValue(ready);
    mocks.listPlugins.mockReturnValue([]);

    await consumePendingPluginScript();

    expect(mocks.success).toHaveBeenCalledWith(
      'settings.plugins.openWithSuccess:{"name":"demo.js"}',
    );
  });

  it("原生读取失败时只报错不预览安装", async () => {
    const { consumePendingPluginScript } = await importModule();
    mocks.take.mockResolvedValue({ status: "error", name: "big.js", error: "脚本超过 9 MB 上限" });

    await consumePendingPluginScript();

    expect(mocks.error).toHaveBeenCalledWith("脚本超过 9 MB 上限");
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
  });

  it("没有待导入脚本时什么都不做", async () => {
    const { consumePendingPluginScript } = await importModule();
    mocks.take.mockResolvedValue(null);

    await consumePendingPluginScript();

    expect(mocks.pluginsList).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("脚本解析失败时透传注册表给出的原因", async () => {
    const { consumePendingPluginScript } = await importModule();
    mocks.take.mockResolvedValue(ready);
    mocks.preview.mockResolvedValue({ ok: false, error: "脚本缺少 @name" });

    await consumePendingPluginScript();

    expect(mocks.error).toHaveBeenCalledWith("脚本缺少 @name");
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
  });

  it("用户取消安装确认时静默退出且不提示成功或失败", async () => {
    const { consumePendingPluginScript } = await importModule();
    mocks.take.mockResolvedValue(ready);
    mocks.confirm.mockResolvedValue({ ok: false, cancelled: true });

    await consumePendingPluginScript();

    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.warning).not.toHaveBeenCalled();
  });

  it("装好但首次加载失败时走既有告警文案", async () => {
    const { consumePendingPluginScript } = await importModule();
    mocks.take.mockResolvedValue(ready);
    mocks.confirm.mockResolvedValue({ ok: true, id: "demo", warning: "SyntaxError: bad" });

    await consumePendingPluginScript();

    expect(mocks.warning).toHaveBeenCalledWith(
      'settings.plugins.installWarning:{"reason":"SyntaxError: bad"}',
    );
    expect(mocks.success).not.toHaveBeenCalled();
  });

  it("同一份脚本只消费一次", async () => {
    const { consumePendingPluginScript } = await importModule();
    mocks.take.mockResolvedValueOnce(ready).mockResolvedValue(null);

    await Promise.all([consumePendingPluginScript(), consumePendingPluginScript()]);

    expect(mocks.take).toHaveBeenCalledTimes(2);
    expect(mocks.preview).toHaveBeenCalledTimes(1);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.success).toHaveBeenCalledTimes(1);
  });
});

describe("installScriptImport", () => {
  it("接上事件订阅并立刻消费一次", async () => {
    const { installScriptImport } = await importModule();
    mocks.take.mockResolvedValue(ready);

    installScriptImport();
    await flush();

    expect(mocks.subscribe).toHaveBeenCalledTimes(1);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
  });

  it("原生事件与回到前台都会补一次消费", async () => {
    const { installScriptImport } = await importModule();
    mocks.take.mockResolvedValue(ready);

    installScriptImport();
    await flush();
    expect(mocks.confirm).toHaveBeenCalledTimes(1);

    const onScriptImport = mocks.subscribe.mock.calls[0]?.[0] as () => void;
    onScriptImport();
    await flush();
    expect(mocks.confirm).toHaveBeenCalledTimes(2);

    doc.trigger("visibilitychange");
    await flush();
    expect(mocks.confirm).toHaveBeenCalledTimes(3);
  });
});
