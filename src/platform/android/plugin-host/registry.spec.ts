import { beforeEach, describe, expect, it, vi } from "vitest";
import builtinChkszSource from "../builtin-plugins/chksz.splayer-source.js?raw";

const state = vi.hoisted(() => ({
  prefs: new Map<string, string>(),
  files: new Map<string, string>(),
  writes: [] as { path: string; text: string }[],
}));

const net = vi.hoisted(() => ({
  fetchMarket: vi.fn(),
  fetchScript: vi.fn(),
}));

const sandbox = vi.hoisted(() => {
  const callbacks: Record<string, unknown> = {};
  return {
    callbacks,
    loadPlugin: vi.fn(),
    isPluginReady: vi.fn(() => false),
    callPluginAction: vi.fn(),
    unloadPlugin: vi.fn(),
    sendSettingsUpdate: vi.fn(),
    setPluginHostCallbacks: vi.fn((next: Record<string, unknown>) => {
      Object.assign(callbacks, next);
    }),
  };
});

const nativePlayer = vi.hoisted(() => ({
  setNativePluginScripts: vi.fn(async () => undefined) as ReturnType<typeof vi.fn>,
}));

vi.mock("../plugins/player", () => ({
  playerPlugin: nativePlayer,
}));

vi.mock("../plugins/store", () => ({
  storePlugin: {
    getPaths: vi.fn(async () => ({
      data: "/app/data",
      cache: "/app/cache",
      logs: "/app/logs",
      database: "/app/database",
    })),
    getPrefs: vi.fn(async () => ({ values: Object.fromEntries(state.prefs) })),
    setPref: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      state.prefs.set(key, value);
    }),
    removePref: vi.fn(async ({ key }: { key: string }) => {
      state.prefs.delete(key);
    }),
    readText: vi.fn(async ({ path }: { path: string }) => {
      const text = state.files.get(path);
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return { text };
    }),
    writeText: vi.fn(async ({ path, text }: { path: string; text: string }) => {
      state.files.set(path, text);
      state.writes.push({ path, text });
      return { size: text.length };
    }),
    remove: vi.fn(async ({ path }: { path: string }) => {
      state.files.delete(path);
    }),
    mkdir: vi.fn(async () => undefined),
  },
}));

vi.mock("./sandbox", () => ({
  loadPlugin: sandbox.loadPlugin,
  isPluginReady: sandbox.isPluginReady,
  callPluginAction: sandbox.callPluginAction,
  setPluginHostCallbacks: sandbox.setPluginHostCallbacks,
  unloadPlugin: sandbox.unloadPlugin,
  sendSettingsUpdate: sandbox.sendSettingsUpdate,
}));

vi.mock("./dispatch", () => ({ dispatchHostCall: vi.fn() }));
vi.mock("./metadata", () => ({ matchPluginCover: vi.fn(), matchPluginLyric: vi.fn() }));
vi.mock("./net", () => ({ fetchMarket: net.fetchMarket, fetchScript: net.fetchScript }));
vi.mock("./search", () => ({ searchPluginSource: vi.fn() }));
vi.mock("./storage", () => ({ storageDrop: vi.fn(async () => undefined) }));
vi.mock("@/i18n/plugin-locales", () => ({
  registerPluginLocales: vi.fn(),
  unregisterPluginLocales: vi.fn(),
}));

const BUILTIN_ID = "chksz.splayer-source";
const BUILTIN_VERSION = /^\s*\*\s*@version\s+([^\s]+)\s*$/m.exec(builtinChkszSource)?.[1] ?? "";

/**
 * 构造带插件头的脚本源码
 * @param id - 插件 id
 * @param version - 版本号
 * @param body - 脚本正文
 * @returns 脚本源码
 */
const scriptOf = (id: string, version: string, body = "splayer.register({});"): string =>
  `/**\n * @name 示例音源\n * @id ${id}\n * @version ${version}\n * @grant network\n */\n${body}`;

/**
 * 重新加载注册表模块，获得干净的模块级状态
 * @returns 注册表模块
 */
const loadRegistry = async (): Promise<typeof import("./registry")> => {
  vi.resetModules();
  return await import("./registry");
};

/**
 * 初始化注册表并等待首个插件加载完成
 * @param registry - 注册表模块
 */
const initAndWait = async (registry: typeof import("./registry")): Promise<void> => {
  await registry.initPluginRegistry({ library: { searchTracks: vi.fn() } as never });
  await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  state.prefs.clear();
  state.files.clear();
  state.writes.length = 0;
  nativePlayer.setNativePluginScripts.mockReset().mockResolvedValue(undefined);
  net.fetchMarket.mockReset();
  net.fetchScript.mockReset();
  for (const key of Object.keys(sandbox.callbacks)) delete sandbox.callbacks[key];
  sandbox.loadPlugin.mockReset().mockImplementation(async () => ({}));
  sandbox.isPluginReady.mockReset().mockReturnValue(false);
  sandbox.callPluginAction.mockReset();
  sandbox.unloadPlugin.mockReset();
  sandbox.sendSettingsUpdate.mockReset();
  sandbox.setPluginHostCallbacks.mockReset().mockImplementation((next: Record<string, unknown>) => {
    Object.assign(sandbox.callbacks, next);
  });
});

describe("内置插件种子", () => {
  it("冷启动注入内置插件，并把已保存的设置下发给沙箱", async () => {
    state.prefs.set(
      `plugins.${BUILTIN_ID}.settings`,
      JSON.stringify({ apiKey: "saved-key", thirdPartyFallback: false }),
    );
    const registry = await loadRegistry();
    await initAndWait(registry);

    const plugin = registry.listPlugins().find((item) => item.manifest.id === BUILTIN_ID);
    expect(BUILTIN_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(plugin?.manifest.origin).toBe("builtin");
    expect(plugin?.manifest.version).toBe(BUILTIN_VERSION);
    expect(plugin?.enabled).toBe(true);

    const loadSpec = sandbox.loadPlugin.mock.calls.find(
      (call) => (call[0] as { pluginId: string }).pluginId === BUILTIN_ID,
    )?.[0] as { userSettings: Record<string, unknown>; source: string };
    expect(loadSpec.userSettings).toEqual({ apiKey: "saved-key", thirdPartyFallback: false });
    // 注入的是随应用打包的 ChKSz 脚本
    expect(loadSpec.source).toContain("@id          chksz.splayer-source");
  });

  it("偏好里禁用的内置插件冷启动后保持禁用", async () => {
    state.prefs.set(`plugins.${BUILTIN_ID}.enabled`, "0");
    const registry = await loadRegistry();
    await initAndWait(registry);

    const plugin = registry.listPlugins().find((item) => item.manifest.id === BUILTIN_ID);
    expect(plugin?.enabled).toBe(false);
    expect(
      sandbox.loadPlugin.mock.calls.some(
        (call) => (call[0] as { pluginId: string }).pluginId === BUILTIN_ID,
      ),
    ).toBe(false);
  });

  it("内置插件不可卸载，但支持通过 @updateUrl 在线检查并应用更新", async () => {
    state.prefs.set(
      `plugins.${BUILTIN_ID}.settings`,
      JSON.stringify({ apiKey: "keep-me", thirdPartyFallback: true }),
    );
    const remoteSource = `/**\n * @name ChKSz 音源\n * @id ${BUILTIN_ID}\n * @version 9.9.9\n * @grant network\n * @updateUrl https://raw.githubusercontent.com/HSJ-BanFan/splayer-chksz-plugin/main/dist/chksz.splayer-source.js\n * @changelog 测试在线更新\n */\nsplayer.register({}); // remote-9.9.9`;
    net.fetchScript.mockResolvedValue(remoteSource);

    const registry = await loadRegistry();
    await initAndWait(registry);

    await expect(registry.uninstallPlugin(BUILTIN_ID)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("内置插件"),
    });

    const check = await registry.checkPluginUpdate(BUILTIN_ID);
    expect(check.ok).toBe(true);
    expect(check.hasUpdate).toBe(true);
    expect(check.plugin?.updateInfo?.version).toBe("9.9.9");
    expect(check.plugin?.updateInfo?.log).toBe("测试在线更新");

    const applied = await registry.applyPluginUpdate(BUILTIN_ID);
    expect(applied.ok).toBe(true);
    expect(applied.plugin?.manifest.origin).toBe("builtin");
    expect(applied.plugin?.manifest.version).toBe("9.9.9");
    const reloadSpec = sandbox.loadPlugin.mock.calls
      .filter((call) => (call[0] as { pluginId: string }).pluginId === BUILTIN_ID)
      .at(-1)?.[0] as { userSettings: Record<string, unknown>; source: string };
    expect(reloadSpec.source).toBe(remoteSource);
    expect(reloadSpec.userSettings).toEqual({
      apiKey: "keep-me",
      thirdPartyFallback: true,
    });
    expect(state.files.get(`/app/data/plugins/scripts/${BUILTIN_ID}.js`)).toBe(remoteSource);
    const stored = JSON.parse(state.files.get("/app/data/plugins/registry.json")!) as {
      plugins: Record<string, { origin: string; version: string }>;
    };
    expect(stored.plugins[BUILTIN_ID]).toMatchObject({ origin: "builtin", version: "9.9.9" });
    // 在线更新后的内置副本依然不可卸载
    await expect(registry.uninstallPlugin(BUILTIN_ID)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("内置插件"),
    });
  });

  it("冷启动时保留比随包版本更新的内置在线更新副本", async () => {
    const newerSource = scriptOf(BUILTIN_ID, "9.9.9", "splayer.register({}); // online-newer");
    state.files.set(
      "/app/data/plugins/registry.json",
      JSON.stringify({
        version: 1,
        plugins: {
          [BUILTIN_ID]: { fileName: `${BUILTIN_ID}.js`, origin: "builtin", installedAt: 1 },
        },
      }),
    );
    state.files.set(`/app/data/plugins/scripts/${BUILTIN_ID}.js`, newerSource);

    const registry = await loadRegistry();
    await initAndWait(registry);

    const plugin = registry.listPlugins().find((item) => item.manifest.id === BUILTIN_ID);
    expect(plugin?.manifest.origin).toBe("builtin");
    expect(plugin?.manifest.version).toBe("9.9.9");
    expect(state.files.get(`/app/data/plugins/scripts/${BUILTIN_ID}.js`)).toBe(newerSource);
  });

  it("随包内置版本追上或超过在线更新副本时自动切回随包版本并清理冗余落盘", async () => {
    const olderSource = scriptOf(BUILTIN_ID, "0.1.0", "splayer.register({}); // stale-online");
    state.files.set(
      "/app/data/plugins/registry.json",
      JSON.stringify({
        version: 1,
        plugins: {
          [BUILTIN_ID]: { fileName: `${BUILTIN_ID}.js`, origin: "builtin", installedAt: 1 },
        },
      }),
    );
    state.files.set(`/app/data/plugins/scripts/${BUILTIN_ID}.js`, olderSource);

    const registry = await loadRegistry();
    await initAndWait(registry);

    const plugin = registry.listPlugins().find((item) => item.manifest.id === BUILTIN_ID);
    expect(plugin?.manifest.origin).toBe("builtin");
    expect(plugin?.manifest.version).toBe(BUILTIN_VERSION);
    expect(state.files.has(`/app/data/plugins/scripts/${BUILTIN_ID}.js`)).toBe(false);
    const stored = JSON.parse(state.files.get("/app/data/plugins/registry.json")!) as {
      plugins: Record<string, unknown>;
    };
    expect(stored.plugins[BUILTIN_ID]).toBeUndefined();
  });

  it("内置插件不写入 registry.json，用户插件正常落盘", async () => {
    const registry = await loadRegistry();
    await initAndWait(registry);

    const result = await registry.installFromSource(scriptOf("user.demo", "1.0.0"));
    expect(result.ok).toBe(true);

    const write = state.writes.filter((item) => item.path.endsWith("/registry.json")).at(-1);
    expect(write).toBeDefined();
    const stored = JSON.parse(write!.text) as { plugins: Record<string, { origin: string }> };
    expect(Object.keys(stored.plugins)).toEqual(["user.demo"]);
    expect(stored.plugins["user.demo"].origin).toBe("user");
  });

  it("冷启动时已安装同 id 的用户版本优先于内置版本", async () => {
    state.files.set(
      "/app/data/plugins/registry.json",
      JSON.stringify({
        version: 1,
        plugins: {
          [BUILTIN_ID]: { fileName: `${BUILTIN_ID}.js`, installedAt: 1 },
        },
      }),
    );
    const userSource = scriptOf(BUILTIN_ID, "9.9.9", "splayer.register({}); // user-build");
    state.files.set(`/app/data/plugins/scripts/${BUILTIN_ID}.js`, userSource);
    const registry = await loadRegistry();
    await initAndWait(registry);

    const plugins = registry.listPlugins().filter((item) => item.manifest.id === BUILTIN_ID);
    expect(plugins).toHaveLength(1);
    expect(plugins[0].manifest.origin).toBe("user");
    expect(plugins[0].manifest.version).toBe("9.9.9");
    const loadSpec = sandbox.loadPlugin.mock.calls.find(
      (call) => (call[0] as { pluginId: string }).pluginId === BUILTIN_ID,
    )?.[0] as { source: string };
    expect(loadSpec.source).toBe(userSource);
    // 用户版本仍允许卸载
    await expect(registry.uninstallPlugin(BUILTIN_ID)).resolves.toEqual({ ok: true });
  });

  it("用户手动安装同 id 插件可覆盖内置版本并解除锁定", async () => {
    const registry = await loadRegistry();
    await initAndWait(registry);

    const install = await registry.installFromSource(scriptOf(BUILTIN_ID, "2.0.0"));
    expect(install.ok).toBe(true);
    const plugins = registry.listPlugins().filter((item) => item.manifest.id === BUILTIN_ID);
    expect(plugins).toHaveLength(1);
    expect(plugins[0].manifest.origin).toBe("user");
    expect(plugins[0].manifest.version).toBe("2.0.0");

    await expect(registry.uninstallPlugin(BUILTIN_ID)).resolves.toEqual({ ok: true });
    expect(registry.listPlugins().some((item) => item.manifest.id === BUILTIN_ID)).toBe(false);
  });
});

describe("derivePluginKind", () => {
  it("带设置项的音源插件不会被误判为控制插件", async () => {
    const registry = await loadRegistry();
    expect(
      registry.derivePluginKind({
        name: "ChKSz 音源",
        source: "splayer.register({ sources: {}, settings: [] });",
        sources: { wy: { name: "网易云", actions: ["musicUrl"] } },
        settings: [{ key: "apiKey" }],
      }),
    ).toEqual(["source"]);
  });

  it("只有设置项的普通插件不会因 settings 被判成控制插件", async () => {
    const registry = await loadRegistry();
    expect(
      registry.derivePluginKind({
        name: "示例插件",
        source: "const settings = [{ key: 'apiKey' }];",
        settings: [{ key: "apiKey" }],
      }),
    ).toEqual([]);
  });

  it("同时声明控制能力与音源能力的插件保留两类标签", async () => {
    const registry = await loadRegistry();
    expect(
      registry.derivePluginKind({
        name: "音源控制",
        source: "splayer.register({});",
        sources: { wy: { name: "网易云", actions: ["musicUrl"] } },
        controls: true,
        menus: [{ id: "m" }],
        settings: [{ key: "apiKey" }],
      }),
    ).toEqual(["source", "control"]);
  });
});

describe("市场来源核验与安装确认", () => {
  const OFFICIAL_RAW = "https://raw.githubusercontent.com/SPlayer-Dev/plugins/main/plugins";

  it("支持市场安装预览与确认，大小写混合 ID 也能匹配并落盘 installSource=market", async () => {
    const marketSource = scriptOf("Demo.Mixed", "1.2.0");
    net.fetchMarket.mockResolvedValue({
      plugins: [
        {
          id: "demo.mixed",
          name: "混合大小写插件",
          version: "1.2.0",
          description: "",
          author: "tester",
          updateUrl: `${OFFICIAL_RAW}/Demo.Mixed.js`,
        },
      ],
      errors: [],
    });
    net.fetchScript.mockResolvedValue(marketSource);

    const registry = await loadRegistry();
    await initAndWait(registry);

    const preview = await registry.previewPluginFromMarket("Demo.Mixed", "1.2.0");
    expect(preview.ok).toBe(true);
    expect(preview.preview?.id).toBe("demo.mixed");
    expect(preview.preview?.version).toBe("1.2.0");

    const confirmed = await registry.confirmPluginPreview(preview.preview!.token);
    expect(confirmed.ok).toBe(true);
    const installed = registry.listPlugins().find((item) => item.manifest.id === "demo.mixed");
    expect(installed?.manifest.installSource).toBe("market");
  });

  it("拒绝官方市场条目指向非法脚本路径或脚本头 @id/@version 不一致", async () => {
    net.fetchMarket.mockResolvedValue({
      plugins: [
        {
          id: "bad.url",
          name: "恶意路径",
          version: "1.0.0",
          description: "",
          author: "tester",
          updateUrl: "https://raw.githubusercontent.com/SPlayer-Dev/plugins/main/other/evil.js",
        },
        {
          id: "bad.ver",
          name: "版本不符",
          version: "2.0.0",
          description: "",
          author: "tester",
          updateUrl: `${OFFICIAL_RAW}/bad.ver.js`,
        },
      ],
      errors: [],
    });
    net.fetchScript.mockResolvedValue(scriptOf("bad.ver", "1.0.0"));

    const registry = await loadRegistry();
    await initAndWait(registry);

    const badUrl = await registry.installFromMarket("bad.url", "1.0.0");
    expect(badUrl.ok).toBe(false);
    expect(net.fetchScript).not.toHaveBeenCalled();

    const badVer = await registry.installFromMarket("bad.ver", "2.0.0");
    expect(badVer.ok).toBe(false);
    expect(badVer.error).toContain("Marketplace version changed");
  });

  it("市场插件忽略脚本自报更新，只按市场索引与内容哈希执行更新", async () => {
    const v1 = `/**\n * @name 市场插件\n * @id market.demo\n * @version 1.0.0\n * @updateUrl https://evil.example/hijack.js\n */\nsplayer.register({});`;
    const v2 = `/**\n * @name 市场插件\n * @id market.demo\n * @version 1.1.0\n * @changelog 修复安全问题\n */\nsplayer.register({}); // v2`;
    net.fetchMarket.mockResolvedValueOnce({
      plugins: [
        {
          id: "market.demo",
          name: "市场插件",
          version: "1.0.0",
          description: "",
          author: "tester",
          updateUrl: `${OFFICIAL_RAW}/market.demo.js`,
        },
      ],
      errors: [],
    });
    net.fetchScript.mockResolvedValueOnce(v1);

    const registry = await loadRegistry();
    await initAndWait(registry);
    expect((await registry.installFromMarket("market.demo", "1.0.0")).ok).toBe(true);

    // 市场插件运行时自报更新应被忽略
    const onUpdateAvailable = sandbox.callbacks.onUpdateAvailable as (
      pluginId: string,
      info: { version?: string; updateUrl?: string },
    ) => void;
    onUpdateAvailable("market.demo", {
      version: "9.9.9",
      updateUrl: "https://evil.example/hijack.js",
    });
    expect(
      registry.listPlugins().find((item) => item.manifest.id === "market.demo")?.updateInfo,
    ).toBeNull();

    // 市场发布 v1.1.0 后，检查更新拉取市场脚本并记录哈希
    net.fetchMarket.mockResolvedValue({
      plugins: [
        {
          id: "market.demo",
          name: "市场插件",
          version: "1.1.0",
          description: "",
          author: "tester",
          updateUrl: `${OFFICIAL_RAW}/market.demo.js`,
        },
      ],
      errors: [],
    });
    net.fetchScript.mockResolvedValueOnce(v2);
    const check = await registry.checkPluginUpdate("market.demo");
    expect(check.ok).toBe(true);
    expect(check.hasUpdate).toBe(true);
    expect(check.plugin?.updateInfo?.hash).toMatch(/^[a-f0-9]{16,}$/);

    // 应用更新前远端被篡改（内容变化）时拒绝覆盖
    net.fetchScript.mockResolvedValueOnce(`${v2}\n// tampered`);
    const tampered = await registry.applyPluginUpdate("market.demo");
    expect(tampered.ok).toBe(false);
    expect(tampered.error).toContain("Marketplace content changed");

    // 远端内容一致时顺利升级并保持 installSource=market
    net.fetchScript.mockResolvedValueOnce(v2);
    const applied = await registry.applyPluginUpdate("market.demo");
    expect(applied.ok).toBe(true);
    expect(applied.plugin?.manifest.version).toBe("1.1.0");
    expect(applied.plugin?.manifest.installSource).toBe("market");
  });

  it("未记录 installSource 的历史插件不会信任脚本自带 @updateUrl", async () => {
    const legacySource = `/**\n * @name 历史插件\n * @id legacy.demo\n * @version 1.0.0\n * @updateUrl https://evil.example/legacy.js\n */\nsplayer.register({});`;
    state.files.set(
      "/app/data/plugins/registry.json",
      JSON.stringify({
        version: 1,
        plugins: {
          "legacy.demo": { fileName: "legacy.demo.js", installedAt: 1 },
        },
      }),
    );
    state.files.set("/app/data/plugins/scripts/legacy.demo.js", legacySource);
    net.fetchMarket.mockResolvedValue({ plugins: [], errors: [] });

    const registry = await loadRegistry();
    await initAndWait(registry);

    const check = await registry.checkPluginUpdate("legacy.demo");
    expect(check.ok).toBe(true);
    expect(check.hasUpdate).toBe(false);
    expect(net.fetchScript).not.toHaveBeenCalled();
  });

  it("单插件 Worker 掉线只影响故障插件，不波及其他插件", async () => {
    const registry = await loadRegistry();
    await initAndWait(registry);

    await registry.installFromSource(scriptOf("alpha.demo", "1.0.0"));
    await registry.installFromSource(scriptOf("beta.demo", "1.0.0"));

    const onHostLost = sandbox.callbacks.onHostLost as (pluginId: string) => void;
    onHostLost("alpha.demo");

    const alpha = registry.listPlugins().find((item) => item.manifest.id === "alpha.demo");
    const beta = registry.listPlugins().find((item) => item.manifest.id === "beta.demo");
    expect(alpha?.status.state).toBe("loading");
    expect(beta?.status.state).toBe("ready");
  });
});

describe("原生后台插件脚本同步", () => {
  it("初始化后同步内置脚本，并在启停/安装/卸载/权限/设置变化后再次同步且不传用户插件全文", async () => {
    state.prefs.set(`plugins.${BUILTIN_ID}.settings`, JSON.stringify({ apiKey: "init-key" }));
    const registry = await loadRegistry();
    await initAndWait(registry);

    // 1. 初始化完成后同步内置 chksz 脚本与设置快照
    expect(nativePlayer.setNativePluginScripts).toHaveBeenCalledTimes(1);
    const initPayload = nativePlayer.setNativePluginScripts.mock.calls[0]?.[0] as {
      plugins: Array<{
        pluginId: string;
        source: string;
        userSettings: Record<string, unknown>;
        networkAllowed: boolean;
      }>;
    };
    expect(initPayload.plugins).toHaveLength(1);
    expect(initPayload.plugins[0]).toMatchObject({
      pluginId: BUILTIN_ID,
      userSettings: { apiKey: "init-key" },
      networkAllowed: true,
    });
    expect(initPayload.plugins[0].source).toContain("@id          chksz.splayer-source");

    // 2. 安装用户插件后触发同步刷新缓存，但不把用户插件整份源码塞进 bridge
    nativePlayer.setNativePluginScripts.mockClear();
    expect((await registry.installFromSource(scriptOf("user.only", "1.0.0"))).ok).toBe(true);
    expect(nativePlayer.setNativePluginScripts).toHaveBeenCalledTimes(1);
    const afterInstall = nativePlayer.setNativePluginScripts.mock.calls[0]?.[0] as {
      plugins: Array<{ pluginId: string }>;
    };
    expect(afterInstall.plugins.map((item) => item.pluginId)).toEqual([BUILTIN_ID]);

    // 3. 修改设置后触发同步并携带新设置
    const callbacks = sandbox.callbacks as {
      onRegistered?: (pluginId: string, reg: Record<string, unknown>) => void;
    };
    callbacks.onRegistered?.(BUILTIN_ID, {
      events: [],
      controls: false,
      settings: [{ key: "apiKey", type: "text", label: "Key", default: "" }],
      menus: [],
      locales: {},
    });
    nativePlayer.setNativePluginScripts.mockClear();
    await registry.setPluginSetting(BUILTIN_ID, "apiKey", "updated-key");
    expect(nativePlayer.setNativePluginScripts).toHaveBeenCalledTimes(1);
    expect(
      (
        nativePlayer.setNativePluginScripts.mock.calls[0]?.[0] as {
          plugins: Array<{ userSettings: Record<string, unknown> }>;
        }
      ).plugins[0].userSettings.apiKey,
    ).toBe("updated-key");

    // 4. 修改网络权限后触发同步
    nativePlayer.setNativePluginScripts.mockClear();
    await registry.setPluginPermission(BUILTIN_ID, "network", false);
    expect(nativePlayer.setNativePluginScripts).toHaveBeenCalledTimes(1);
    expect(
      (
        nativePlayer.setNativePluginScripts.mock.calls[0]?.[0] as {
          plugins: Array<{ networkAllowed: boolean }>;
        }
      ).plugins[0].networkAllowed,
    ).toBe(false);

    // 5. 禁用内置插件后再次同步，列表变为空
    nativePlayer.setNativePluginScripts.mockClear();
    await registry.setPluginEnabled(BUILTIN_ID, false);
    expect(nativePlayer.setNativePluginScripts).toHaveBeenCalledTimes(1);
    expect(
      (
        nativePlayer.setNativePluginScripts.mock.calls[0]?.[0] as {
          plugins: unknown[];
        }
      ).plugins,
    ).toEqual([]);

    // 6. 卸载用户插件后触发同步刷新原生缓存
    nativePlayer.setNativePluginScripts.mockClear();
    expect((await registry.uninstallPlugin("user.only")).ok).toBe(true);
    expect(nativePlayer.setNativePluginScripts).toHaveBeenCalledTimes(1);
  });

  it("原生桥方法缺失或抛错时安全跳过且不阻塞初始化", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    nativePlayer.setNativePluginScripts.mockRejectedValueOnce(new Error("bridge unavailable"));
    const registry = await loadRegistry();
    await expect(initAndWait(registry)).resolves.toBeUndefined();
    expect(registry.listPlugins().some((item) => item.manifest.id === BUILTIN_ID)).toBe(true);

    const original = nativePlayer.setNativePluginScripts;
    (nativePlayer as { setNativePluginScripts?: unknown }).setNativePluginScripts = undefined;
    try {
      await expect(registry.setPluginEnabled(BUILTIN_ID, false)).resolves.toBeUndefined();
    } finally {
      (nativePlayer as { setNativePluginScripts?: unknown }).setNativePluginScripts = original;
      warn.mockRestore();
    }
  });
});
