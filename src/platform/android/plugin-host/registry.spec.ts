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
