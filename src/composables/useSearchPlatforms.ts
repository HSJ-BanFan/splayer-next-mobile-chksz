import { PLATFORM_SHORT_NAME } from "@shared/types/platform";
import {
  buildPlatformTabs,
  collectPlatformOptions,
  orderPlatformTabs,
  type BuiltinPlatformTab,
  type PlatformOption,
  type PlatformTab,
} from "@/pages/search/platform-tabs";
import { can, searchablePlatforms } from "@/platform/capabilities";
import { usePluginsStore } from "@/stores/plugins";
import { useSettingsStore } from "@/stores/settings";

/**
 * 组装平台切换条：内置平台在前、独立插件入口在后，最终顺序按用户排序偏好排列
 *
 * 设置页与搜索页共用同一份派生结果，避免两处对顺序的理解不一致
 * @returns 排好序的平台 tab、设置页可调整的平台项与能力开关
 */
export const useSearchPlatforms = () => {
  const { t } = useI18n();
  const settings = useSettingsStore();
  const plugins = usePluginsStore();

  /** 在线平台能力，移动端为 false */
  const onlineAvailable = can("onlinePlatform");

  /** 插件搜索能力，移动端为 false */
  const pluginsAvailable = can("plugins");

  /** 内置平台 tab，文案走 i18n */
  const builtinTabs = computed<BuiltinPlatformTab[]>(() => {
    if (!onlineAvailable) return [];
    return searchablePlatforms.map((platform) => ({
      key: platform,
      label: PLATFORM_SHORT_NAME[platform],
      title: t(`search.platformNames.${platform}`),
      platform,
    }));
  });

  /**
   * 默认顺序的平台 tab：内置平台始终保留，插件入口独立追加
   *
   * 只有脚本自己声明了搜索的音源才生成插件入口；插件未就绪时由 store 的
   * knownSources 快照兜底，入口不会整块消失
   */
  const defaultTabs = computed<PlatformTab[]>(() =>
    buildPlatformTabs({
      builtin: builtinTabs.value,
      plugins: pluginsAvailable ? plugins.list : [],
      knownSources: plugins.knownSources,
      pluginLabel: t("search.plugins"),
    }),
  );

  /** 按用户偏好排列后的平台 tab，被移出的平台不出现 */
  const tabs = computed<PlatformTab[]>(() =>
    orderPlatformTabs(defaultTabs.value, settings.platform),
  );

  /** 设置页可调整的平台项，顺序为默认顺序 */
  const options = computed<PlatformOption[]>(() => collectPlatformOptions(defaultTabs.value));

  return { onlineAvailable, pluginsAvailable, tabs, options };
};
