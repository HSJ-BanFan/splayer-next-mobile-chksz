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
import { normalizeAndroidAudioMode } from "@shared/utils/androidAudioMode";
import { setByPath } from "@shared/utils/path";
import { isRegistryUrl } from "@shared/utils/market";
import { DEFAULT_SKIP_TRACK_KEYWORDS } from "@/utils/preset/skipKeywords";
import { detectSystemLocale } from "@/i18n/detect";
import { toast } from "@/composables/useToast";
import i18n from "@/i18n";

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

    const defaultPreferences = structuredClone({
      locale: locale.value,
      appearance: toRaw(appearance),
      player: toRaw(player),
      preset: toRaw(preset),
      platform: toRaw(platform),
      lyric: toRaw(lyric),
    });

    /** 重置渲染端偏好，保留主进程维护的配置和窗口状态 */
    const $reset = (): void => {
      const defaults = structuredClone(defaultPreferences);
      locale.value = defaults.locale;
      localePicked.value = false;
      Object.assign(appearance, defaults.appearance);
      Object.assign(player, defaults.player);
      Object.assign(preset, defaults.preset);
      Object.assign(platform, defaults.platform);
      Object.assign(lyric, defaults.lyric);
      marketSources.value = defaultMarketSources();
    };

    /** 系统配置 - 传递主进程 */
    const system = reactive<SystemConfig>(structuredClone(defaultSystemConfig));

    /** 本次会话是否已拉到真实配置；持久化会带回上次会话的状态，所以只放在内存里 */
    const sessionLoaded = ref(false);

    /** 系统配置是否已从主进程加载完成；引导门禁靠它区分「默认值」与真实状态 */
    const systemLoaded = computed(() => sessionLoaded.value);

    /** 桌面歌词窗口是否打开；由主进程广播 */
    const isDesktopLyricOpen = ref(false);

    /** 灵动岛窗口是否打开；由主进程广播 */
    const isDynamicIslandOpen = ref(false);

    /** 任务栏歌词窗口是否打开；由主进程广播 */
    const isTaskbarLyricOpen = ref(false);

    /**
     * 对齐主进程快照，保留内容相同的响应式字段
     * @param target - 当前的配置镜像
     * @param source - 主进程返回的完整配置或分组
     */
    const deepAssign = (target: object, source: object): void => {
      const current = target as Record<string, unknown>;
      const incoming = source as Record<string, unknown>;
      for (const key of Object.keys(current)) {
        if (!Object.hasOwn(incoming, key)) delete current[key];
      }
      for (const key of Object.keys(incoming)) {
        const next = incoming[key];
        const cur = current[key];
        if (
          next &&
          typeof next === "object" &&
          !Array.isArray(next) &&
          cur &&
          typeof cur === "object" &&
          !Array.isArray(cur)
        ) {
          deepAssign(cur, next);
        } else if (
          Array.isArray(next) && Array.isArray(cur)
            ? JSON.stringify(cur) !== JSON.stringify(next)
            : cur !== next
        ) {
          current[key] = next;
        }
      }
    };

    let pendingWrites = Promise.resolve();
    let readSequence = 0;
    let latestApplied = 0;

    /**
     * 串行提交配置，保证快速修改和整盘操作按发起顺序生效
     * @param write - 写入并应用已确认配置的操作
     * @returns 本次操作的结果
     */
    const queueWrite = <T>(write: () => Promise<T>): Promise<T> => {
      const result = pendingWrites.then(write);
      pendingWrites = result.then(
        () => {},
        () => {},
      );
      return result;
    };

    /**
     * 应用已确认的完整配置或分组，丢弃早于已应用变更的快照
     * @param target - 当前配置镜像
     * @param snapshot - 主进程返回的同类型配置
     * @param revision - 主动读取时生成的序号，省略时为新变更
     */
    const applySystemConfig = <T extends object>(
      target: T,
      snapshot: NoInfer<T>,
      revision = ++readSequence,
    ): void => {
      if (revision < latestApplied) return;
      latestApplied = revision;
      if (target === system) {
        const config = snapshot as SystemConfig;
        deepAssign(target, {
          ...config,
          player: {
            ...config.player,
            androidAudioMode: normalizeAndroidAudioMode(config.player?.androidAudioMode),
          },
        } as T);
      } else {
        deepAssign(target, snapshot);
      }
    };

    /**
     * 拉取主进程配置，等待已发起的写入提交
     *
     * 只有成功读到配置才置 systemLoaded，失败时不置位，避免把默认值当成真实状态
     */
    const syncSystem = async (): Promise<void> => {
      await pendingWrites;
      const request = ++readSequence;
      try {
        applySystemConfig(system, await window.api.config.getAll(), request);
        sessionLoaded.value = true;
      } catch (error) {
        console.error("[settings] config.getAll failed", error);
      }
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
        applySystemConfig(system.desktopLyric, next);
      }),
      // 订阅桌面歌词窗口开关状态
      window.api.window.onDesktopLyricVisibilityChange((open) => {
        isDesktopLyricOpen.value = open;
      }),
      // 订阅灵动岛配置变化
      window.api.dynamicIsland.onConfigChange((next) => {
        applySystemConfig(system.dynamicIsland, next);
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
     * 保存配置，主进程确认落盘后再更新界面
     * @param keyPath - 主进程配置路径
     * @param value - 待保存的值
     * @returns 配置是否已保存
     */
    const setSystem = async (keyPath: string, value: unknown): Promise<boolean> => {
      try {
        const next =
          keyPath === "player.androidAudioMode"
            ? normalizeAndroidAudioMode(value)
            : structuredClone(toRaw(value));
        await queueWrite(async () => {
          await window.api.config.set(keyPath, next);
          latestApplied = ++readSequence;
          setByPath(system, keyPath, next);
        });
      } catch (error) {
        console.error("[settings] config.set failed", keyPath, error);
        toast.error(i18n.global.t("settings.saveFailed"));
        return false;
      }
      if (keyPath === "player.fadeEnabled" || keyPath === "player.fadeDuration") {
        try {
          await window.api.player.setFadeDuration(
            system.player.fadeEnabled ? system.player.fadeDuration : 0,
          );
        } catch (error) {
          console.warn("[settings] apply fade settings failed", error);
        }
      }
      if (keyPath.startsWith("player.equalizer.")) {
        const eq = system.player.equalizer;
        if (eq) {
          try {
            let result: { success: boolean } | undefined;
            if (keyPath === "player.equalizer.bands") {
              result = await window.api.player.setEqualizerBands([...eq.bands]);
            } else if (keyPath === "player.equalizer.preamp") {
              result = await window.api.player.setPreampGain(eq.preamp);
            } else if (keyPath === "player.equalizer.enabled") {
              result = await window.api.player.setEqualizerEnabled(eq.enabled);
            }
            if (result && !result.success) {
              console.error("[settings] 均衡器未能应用到当前输出", keyPath);
            }
          } catch (error) {
            console.error("[settings] 均衡器应用失败", keyPath, error);
          }
        }
      }
      return true;
    };

    /** 重置主进程配置并应用已落盘的快照 */
    const resetSystem = (): Promise<void> =>
      queueWrite(async () => {
        await window.api.config.reset();
        applySystemConfig(system, await window.api.config.getAll());
      });

    /**
     * 恢复主进程配置并应用迁移后的快照
     * @param config - 备份中的主进程配置
     */
    const restoreSystem = (config: unknown): Promise<void> =>
      queueWrite(async () => {
        await window.api.config.replaceAll(config);
        applySystemConfig(system, await window.api.config.getAll());
      });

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
      resetSystem,
      restoreSystem,
      $reset,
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
      pick: [
        "locale",
        "localePicked",
        "appearance",
        "player",
        "preset",
        "platform",
        "lyric",
        "marketSources",
      ],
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
