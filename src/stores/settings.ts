import type {
  PlayerSettings,
  LyricSettings,
  AppearanceSettings,
  SidebarNavGroup,
  SidebarPlaylistOrder,
  SpringPreset,
  PresetSettings,
  PlatformPrefs,
} from "@/types/settings";
import {
  DEFAULT_LYRIC_FORMAT_ORDER,
  DEFAULT_LYRIC_SOURCE_ORDER,
  DEFAULT_PLATFORM_PREFS,
  DEFAULT_SIDEBAR_NAV_GROUPS,
  SIDEBAR_GROUP_MY_PLAYLISTS,
  SIDEBAR_GROUP_SUBSCRIBED,
  SPRING_PRESETS,
} from "@/types/settings";
import type { SystemConfig, LocaleId } from "@shared/types/settings";
import type { PluginMarketSource } from "@shared/types/plugin";
import { ALL_PLATFORMS } from "@shared/types/platform";
import { defaultMarketSources } from "@shared/defaults/plugin-api";
import { defaultSystemConfig } from "@shared/defaults/settings";
import { setByPath } from "@shared/utils/path";
import { isRegistryUrl } from "@shared/utils/market";
import { DEFAULT_SKIP_TRACK_KEYWORDS } from "@/utils/preset/skipKeywords";
import { detectSystemLocale } from "@/i18n/detect";

/**
 * 对账插件市场索引：内置索引按默认顺序补回缺失项，
 * 自定义索引排在后面并剔除地址重复项，避免升级后用户看不到新增的内置索引
 * @param stored - 存档索引列表
 * @returns 对账后的索引列表
 */
export const reconcileMarketSources = (stored: unknown): PluginMarketSource[] => {
  const defaults = defaultMarketSources();
  const saved = Array.isArray(stored) ? (stored as PluginMarketSource[]) : [];
  const byUrl = new Map<string, PluginMarketSource>();
  for (const item of saved) {
    if (!item?.url || byUrl.has(item.url)) continue;
    const builtin = defaults.find((source) => source.url === item.url);
    byUrl.set(item.url, {
      id: item.id || builtin?.id || item.url,
      name: item.name || builtin?.name || item.url,
      url: item.url,
      enabled: item.enabled !== false,
      builtin: Boolean(builtin) || item.builtin === true,
    });
  }
  const merged = defaults.map((source) => byUrl.get(source.url) ?? source);
  for (const item of byUrl.values()) {
    if (!item.builtin) merged.push(item);
  }
  return merged;
};

/**
 * 对账有序集合：保留存档中仍有效的项（顺序不变），
 * 末尾补上完整集合里缺失的新项，剔除已失效的项
 * 用于平台/格式偏好——新增平台或格式时无需用户手动重置即可生效
 * @param stored - 存档顺序
 * @param all - 当前完整集合
 * @returns 对账后的顺序
 */
const reconcileOrder = <T>(stored: T[], all: readonly T[]): T[] => {
  const known = stored.filter((item) => all.includes(item));
  const missing = all.filter((item) => !known.includes(item));
  return [...known, ...missing];
};

/**
 * 对账侧边栏导航分组：仅保留已知导航项并去重（空组保留），
 * 新增的导航项补到末组，存档无效时回退默认分组
 * @param stored - 存档分组
 * @returns 对账后的分组
 */
const reconcileNavGroups = (stored: unknown): SidebarNavGroup[] => {
  const all = DEFAULT_SIDEBAR_NAV_GROUPS.flatMap((group) => group.keys);
  const seen = new Set<string>();
  const groups: SidebarNavGroup[] = [];
  for (const raw of Array.isArray(stored) ? stored : []) {
    const record = raw as Partial<SidebarNavGroup> | null;
    if (!Array.isArray(record?.keys)) continue;
    const keys: string[] = [];
    for (const key of record.keys) {
      if (!all.includes(key) || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    groups.push({
      name: typeof record.name === "string" ? record.name : "",
      showName: record.showName === true,
      keys,
    });
  }
  if (groups.length === 0)
    return DEFAULT_SIDEBAR_NAV_GROUPS.map((group) => ({ ...group, keys: [...group.keys] }));
  const missing = all.filter((key) => !seen.has(key));
  if (missing.length > 0) groups[groups.length - 1].keys.push(...missing);
  return groups;
};

/**
 * 对账侧边栏隐藏键：仅保留有效的导航项、歌单分组与歌单路由键，首页不可隐藏
 * @param stored - 存档隐藏键
 * @returns 对账后的隐藏键
 */
const reconcileHiddenKeys = (stored: string[]): string[] => {
  const valid = new Set([
    ...DEFAULT_SIDEBAR_NAV_GROUPS.flatMap((group) => group.keys),
    SIDEBAR_GROUP_MY_PLAYLISTS,
    SIDEBAR_GROUP_SUBSCRIBED,
  ]);
  return stored.filter((key) => key !== "/" && (valid.has(key) || key.startsWith("/collection/")));
};

/**
 * 对账侧边栏歌单顺序：剔除非法存档，保证各字段均为字符串数组
 * @param stored - 存档顺序
 * @returns 对账后的顺序
 */
const reconcilePlaylistOrder = (stored: unknown): SidebarPlaylistOrder => {
  const record = (stored ?? {}) as Partial<Record<keyof SidebarPlaylistOrder, unknown>>;
  const orderOf = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((key) => typeof key === "string") : [];
  return {
    myLocal: orderOf(record.myLocal),
    myOnline: orderOf(record.myOnline),
    subscribed: orderOf(record.subscribed),
  };
};

export const useSettingsStore = defineStore(
  "settings",
  () => {
    /** 界面语言，内置语言或插件注册的语言 */
    const locale = ref<LocaleId>("zh-CN");

    /** 界面语言是否由用户手动选过；false 表示仍是默认值，可被系统语言覆盖 */
    const localePicked = ref(false);

    /**
     * 记录用户手动选择的界面语言
     * @param next - 目标语言，内置语言或插件注册的语言
     */
    const pickLocale = (next: LocaleId): void => {
      locale.value = next;
      localePicked.value = true;
    };

    /** 外观 */
    const appearance = reactive<AppearanceSettings>({
      layoutMode: "default",
      songListStyle: "comfortable",
      routeTransition: "fade",
      seamlessTransition: false,
      reduceMotion: false,
      sidebarCollapsed: false,
      sidebarPlaylistCover: false,
      sidebarNavGroups: DEFAULT_SIDEBAR_NAV_GROUPS.map((group) => ({
        ...group,
        keys: [...group.keys],
      })),
      sidebarHiddenKeys: [],
      sidebarKeepEmptyDivider: false,
      sidebarNameWithDivider: false,
      sidebarPlaylistOrder: { myLocal: [], myOnline: [], subscribed: [] },
      showQualitySwitch: false,
      closeAction: "hide",
      rememberCloseChoice: false,
      fontFamily: "",
      showPerformanceMonitor: false,
    });

    const systemMotion = usePreferredReducedMotion();
    const reducedMotion = computed(
      () => appearance.reduceMotion || systemMotion.value === "reduce",
    );

    /** 播放器 */
    const player = reactive<PlayerSettings>({
      playerBgType: "blur",
      playerBgRenderer: "mesh",
      playerBgFps: 30,
      playerBgFlowSpeed: 4,
      playerBgRenderScale: 0.5,
      playerBgFreezeOnPause: false,
      playerBgBeat: false,
      playerBgTitaniumPaletteAlgorithm: "auto",
      playerBgTitaniumGrain: 0.7,
      playerBgTitaniumSparkle: 0.75,
      playerBgTitaniumSheen: 0.5,
      playerBgTitaniumMetalness: 0.35,
      playerBgTitaniumCrestShiftMs: 2000,
      playerBgTitaniumDithering: true,
      layout: "classic",
      coverLyricRatio: 0.45,
      autoCenterCover: true,
      showPlaybackSource: false,
      followCoverColor: true,
      motionCoverSource: "off",
      autoImmersive: true,
      outputDevice: null,
      pauseOnDeviceSwitch: false,
      rememberDeviceVolume: false,
      enableSpectrum: false,
      spectrumBarWidth: 4,
      reverseSpectrum: false,
      songLevel: "hq",
      allowTrialPlay: false,
      timeFormat: "current-total",
      showProgressTooltip: true,
      showProgressLyric: false,
      snapToLyric: false,
      showLyricInBar: true,
      barLyricMode: "translation",
      preloadNextTrack: false,
      transitionMode: "none",
      transitionPreference: "standard",
      automixCrossfadeFallback: true,
      searchPlayBehavior: "current",
      songListPlayBehavior: "current",
    });

    /** 强迫症设置 */
    const preset = reactive<PresetSettings>({
      skipKeywordsSongs: false,
      skipTrackKeywords: [...DEFAULT_SKIP_TRACK_KEYWORDS],
      hideVipTag: false,
      hideQualityTag: false,
      hideExplicitTag: false,
      showSubtitle: true,
    });

    /** 平台切换条的排序与显示偏好 */
    const platform = reactive<PlatformPrefs>({
      order: [...DEFAULT_PLATFORM_PREFS.order],
      hidden: [...DEFAULT_PLATFORM_PREFS.hidden],
    });

    /** 歌词 */
    const lyric = reactive<LyricSettings>({
      lyricSourcePreference: "auto",
      lyricSourceOrder: [...DEFAULT_LYRIC_SOURCE_ORDER],
      lyricFormatOrder: [...DEFAULT_LYRIC_FORMAT_ORDER],
      smartPreferOnline: true,
      preferPluginLyric: false,
      detectBackgroundLyrics: true,
      autoGenerateWordByWord: false,
      cjkTransform: "none",
      adaptiveFontSize: true,
      fontSize: 48,
      translationFontSizeFollowMain: true,
      translationFontSize: 24,
      fontWeight: 700,
      lyricBlendMode: "normal",
      fontFamily: "",
      fontFamilyLatin: "",
      fontFamilyJapanese: "",
      fontFamilyKorean: "",
      fontFamilyChinese: "",
      showTranslation: true,
      showRuby: true,
      showRomanization: true,
      showWordRomanization: true,
      enableScale: true,
      bgAlwaysBelow: false,
      enableBalancedWrap: true,
      enableWordHighlight: true,
      enableFloatAnimation: false,
      enableEmphasizeEffect: false,
      enableBlur: false,
      hidePassedLines: false,
      springPreset: "default",
      springMass: 0.9,
      springDamping: 15,
      springStiffness: 90,
      alignPosition: 0.35,
      alignment: "auto",
      wordFadeWidth: 0.5,
      inactiveAlpha: 0.2,
      enableExcludeLyrics: true,
      excludeLyricsUserKeywords: [],
      excludeLyricsUserRegexes: [],
      engine: "physics",
      useAMSpring: true,
      amllVerticalSpringMass: 1,
      amllVerticalSpringDamping: 15,
      amllVerticalSpringStiffness: 100,
      amllVerticalSpringSoft: false,
      amllScaleSpringMass: 1,
      amllScaleSpringDamping: 20,
      amllScaleSpringStiffness: 100,
      amllScaleSpringSoft: false,
      amllCleanUnintentionalOverlaps: true,
      amllTryAdvanceStartTime: true,
      amllSyncMainAndBackgroundLines: true,
      amllNormalizeSpaces: true,
      amllResetLineTimestamps: true,
    });

    /** 系统配置 - 传递主进程 */
    const system = reactive<SystemConfig>(structuredClone(defaultSystemConfig));

    /** 本次会话是否已拉到真实配置；持久化会带回上次会话的状态，所以只放在内存里 */
    const sessionLoaded = ref(false);

    /** 系统配置是否已从主进程加载完成；引导门禁靠它区分「默认值」与真实状态 */
    const systemLoaded = computed(() => sessionLoaded.value);

    /** 进行中的系统配置拉取，并发调用复用同一次请求 */
    let systemLoadTask: Promise<void> | null = null;

    /** 桌面歌词窗口是否打开；由主进程广播 */
    const isDesktopLyricOpen = ref(false);

    /** 灵动岛窗口是否打开；由主进程广播 */
    const isDynamicIslandOpen = ref(false);

    /** 任务栏歌词窗口是否打开；由主进程广播 */
    const isTaskbarLyricOpen = ref(false);

    /**
     * 深合并：嵌套对象原地 mutate，叶子值不变就不写
     * 避免浅 Object.assign 替换嵌套引用，导致依赖路径的 watcher 误触
     */
    const deepAssign = (target: Record<string, unknown>, source: Record<string, unknown>): void => {
      for (const key of Object.keys(source)) {
        const next = source[key];
        const cur = target[key];
        if (
          next &&
          typeof next === "object" &&
          !Array.isArray(next) &&
          cur &&
          typeof cur === "object" &&
          !Array.isArray(cur)
        ) {
          deepAssign(cur as Record<string, unknown>, next as Record<string, unknown>);
        } else if (cur !== next) {
          target[key] = next;
        }
      }
    };

    /**
     * 从主进程拉取后端配置
     *
     * 只有成功读到配置才置 systemLoaded，失败时不置位，避免把默认值当成真实状态
     */
    const syncSystem = async (): Promise<void> => {
      systemLoadTask ??= (async () => {
        try {
          deepAssign(
            system as unknown as Record<string, unknown>,
            (await window.api.config.getAll()) as unknown as Record<string, unknown>,
          );
          sessionLoaded.value = true;
        } catch (err) {
          console.error("[settings] config.getAll failed", err);
        }
      })().finally(() => {
        systemLoadTask = null;
      });
      await systemLoadTask;
    };

    /**
     * 等待系统配置首次加载完成
     *
     * 已加载过则立即返回，供路由门禁在冷启动时等待真实状态
     */
    const ensureSystemLoaded = async (): Promise<void> => {
      if (!systemLoaded.value) await syncSystem();
    };

    /** IPC 订阅取消回调集合 */
    const unsubscribers: Array<() => void> = [
      // 订阅桌面歌词配置变化：歌词窗口点锁定按钮等场景需要回流到主窗口设置页
      window.api.desktopLyric.onConfigChange((next) => {
        Object.assign(system.desktopLyric, next as object);
      }),
      // 订阅桌面歌词窗口开关状态
      window.api.window.onDesktopLyricVisibilityChange((open) => {
        isDesktopLyricOpen.value = open;
      }),
      // 订阅灵动岛配置变化
      window.api.dynamicIsland.onConfigChange((next) => {
        Object.assign(system.dynamicIsland, next as object);
      }),
      // 订阅灵动岛窗口开关状态
      window.api.window.onDynamicIslandVisibilityChange((open) => {
        isDynamicIslandOpen.value = open;
      }),
      // 订阅任务栏歌词窗口开关状态
      window.api.window.onTaskbarLyricVisibilityChange((open) => {
        isTaskbarLyricOpen.value = open;
      }),
    ];

    onScopeDispose(() => {
      for (const off of unsubscribers) off();
      unsubscribers.length = 0;
    });

    // 拉取窗口初始开关状态
    window.api.window
      .isDesktopLyricOpen()
      .then((open) => {
        isDesktopLyricOpen.value = open;
      })
      .catch(() => {});
    window.api.window
      .isDynamicIslandOpen()
      .then((open) => {
        isDynamicIslandOpen.value = open;
      })
      .catch(() => {});
    window.api.window
      .isTaskbarLyricOpen()
      .then((open) => {
        isTaskbarLyricOpen.value = open;
      })
      .catch(() => {});

    /**
     * 写入后端配置并同步本地
     * 先就地 mutate 叶子保证 UI 即时反馈，IPC 落盘异步执行
     */
    const setSystem = async (keyPath: string, value: unknown): Promise<void> => {
      setByPath(system, keyPath, value);
      try {
        await window.api.config.set(keyPath, value);
      } catch (err) {
        console.error("[settings] config.set failed", keyPath, err);
      }
      if (keyPath === "player.fadeEnabled" || keyPath === "player.fadeDuration") {
        await window.api.player.setFadeDuration(
          system.player.fadeEnabled ? system.player.fadeDuration : 0,
        );
      }
    };

    /** 插件市场索引，顺序即合并优先级，同 id 以靠前者为准 */
    const marketSources = ref<PluginMarketSource[]>(defaultMarketSources());

    /** 参与合并的索引地址，按优先级排列 */
    const marketSourceUrls = computed(() =>
      marketSources.value.filter((item) => item.enabled).map((item) => item.url),
    );

    /**
     * 启用或停用某个索引
     * @param id - 索引 id
     * @param enabled - 目标启用状态
     */
    const setMarketSourceEnabled = (id: string, enabled: boolean): void => {
      marketSources.value = marketSources.value.map((item) =>
        item.id === id ? { ...item, enabled } : item,
      );
    };

    /**
     * 删除自定义索引，内置索引只能停用不能删除
     * @param id - 索引 id
     */
    const removeMarketSource = (id: string): void => {
      marketSources.value = marketSources.value.filter((item) => item.builtin || item.id !== id);
    };

    /**
     * 添加自定义索引
     * @param name - 索引显示名，留空时用地址兜底
     * @param url - registry.json 地址
     * @returns 是否添加成功；地址非法或已存在时返回 false
     */
    const addMarketSource = (name: string, url: string): boolean => {
      const target = url.trim();
      if (!isRegistryUrl(target)) return false;
      if (marketSources.value.some((item) => item.url === target)) return false;
      marketSources.value = [
        ...marketSources.value,
        {
          id: `custom-${marketSources.value.length}-${target}`,
          name: name.trim() || target,
          url: target,
          enabled: true,
          builtin: false,
        },
      ];
      return true;
    };

    /** 恢复内置索引列表并删除全部自定义索引 */
    const resetMarketSources = (): void => {
      marketSources.value = defaultMarketSources();
    };

    /** 本地配置写入后处理 */
    const afterLocalChange = (path: string, value: unknown): void => {
      if (path === "locale") localePicked.value = true;
      if (path === "lyric.springPreset" && value !== "custom") {
        const params = SPRING_PRESETS[value as Exclude<SpringPreset, "custom">];
        lyric.springMass = params.mass;
        lyric.springDamping = params.damping;
        lyric.springStiffness = params.stiffness;
      }
    };

    return {
      locale,
      localePicked,
      pickLocale,
      appearance,
      reducedMotion,
      player,
      preset,
      platform,
      lyric,
      system,
      systemLoaded,
      isDesktopLyricOpen,
      isDynamicIslandOpen,
      isTaskbarLyricOpen,
      syncSystem,
      ensureSystemLoaded,
      setSystem,
      afterLocalChange,
      marketSources,
      marketSourceUrls,
      setMarketSourceEnabled,
      removeMarketSource,
      addMarketSource,
      resetMarketSources,
    };
  },
  {
    persist: {
      storage: localStorage,
      omit: ["system"],
      afterHydrate: ({ store }) => {
        const { lyric, appearance, player } = store as unknown as {
          lyric: LyricSettings;
          appearance: AppearanceSettings;
          player: PlayerSettings;
        };
        lyric.lyricSourceOrder = reconcileOrder(lyric.lyricSourceOrder, ALL_PLATFORMS);
        lyric.lyricFormatOrder = reconcileOrder(lyric.lyricFormatOrder, DEFAULT_LYRIC_FORMAT_ORDER);
        appearance.sidebarNavGroups = reconcileNavGroups(appearance.sidebarNavGroups ?? []);
        appearance.sidebarHiddenKeys = reconcileHiddenKeys(appearance.sidebarHiddenKeys ?? []);
        appearance.sidebarPlaylistOrder = reconcilePlaylistOrder(appearance.sidebarPlaylistOrder);
        if (!["mesh", "isolation", "titanium"].includes(player.playerBgRenderer)) {
          player.playerBgRenderer = "mesh";
        }
        // 内置索引可能随版本增减，存档缺失时补回默认项
        store.marketSources = reconcileMarketSources(
          (store as unknown as { marketSources?: unknown }).marketSources,
        );
        // 用户未手动选过语言、且仍是简体默认值时，按系统语言初始化，避免覆盖已有的英文选择
        if (!store.localePicked && store.locale === "zh-CN") store.locale = detectSystemLocale();
      },
    },
  },
);
