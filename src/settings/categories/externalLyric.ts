import type { SettingCategory, SettingSection } from "@/types/settings-schema";
import { useSettingsStore } from "@/stores/settings";
import { isMac } from "@/utils/config";
import { can, platform } from "@/platform/capabilities";
import ExternalLyricFontWeight from "@/components/settings/custom/ExternalLyricFontWeight.vue";
import {
  resolveExternalLyricAlignOptions,
  resolveExternalLyricAvailability,
} from "@/settings/appearanceAvailability";
import IconLucideMonitor from "~icons/lucide/monitor";

const isAndroid = platform === "android";

/** 读取当前平台与排列方向下 Android 浮窗真实支持的样式选项 */
const currentLyricAvailability = () =>
  resolveExternalLyricAvailability({
    isAndroid,
    orientation: useSettingsStore().system.desktopLyric.orientation,
  });

const desktopLyricSection: SettingSection = {
  id: "desktopLyric",
  tag: { text: "Beta" },
  // 桌面歌词在桌面端是独立窗口，Android 上是系统悬浮窗
  visible: () => can("desktopLyric"),
  items: [
    {
      key: "desktopLyricEnabled",
      type: "switch",
      binding: { store: "settings", path: "isDesktopLyricOpen" },
      defaultValue: false,
    },
    {
      key: "desktopLyricOrientation",
      type: "select",
      binding: { store: "settings", path: "system.desktopLyric.orientation" },
      options: [
        { value: "horizontal", labelKey: "settings.desktopLyricOrientation.horizontal" },
        { value: "vertical", labelKey: "settings.desktopLyricOrientation.vertical" },
      ],
      defaultValue: "horizontal",
    },
    {
      key: "desktopLyricFontSize",
      type: "select",
      binding: { store: "settings", path: "system.desktopLyric.fontSize" },
      defaultValue: 24,
      options: Array.from({ length: 96 - 20 + 1 }, (_, i) => {
        const n = 20 + i;
        return { value: n, label: `${n} px` };
      }),
    },
    ...(isAndroid
      ? [
          {
            key: "desktopLyricFontWeight",
            type: "custom" as const,
            component: ExternalLyricFontWeight,
            descriptionKey: "settings.desktopLyricFontWeight.androidDescription",
          },
        ]
      : [
          {
            key: "desktopLyricFontWeight",
            type: "slider" as const,
            binding: { store: "settings" as const, path: "system.desktopLyric.fontWeight" },
            min: 100,
            max: 900,
            step: 100,
            defaultValue: 600,
            marks: { 100: "100", 400: "400", 700: "700", 900: "900" },
          },
        ]),
    {
      key: "desktopLyricDoubleLine",
      type: "switch",
      binding: { store: "settings", path: "system.desktopLyric.doubleLine" },
      visible: () => currentLyricAvailability().doubleLine,
      defaultValue: true,
    },
    {
      key: "desktopLyricOpacity",
      type: "slider",
      binding: { store: "settings", path: "system.desktopLyric.opacity" },
      min: 0.2,
      max: 1,
      step: 0.05,
      defaultValue: 1,
      marks: { 0.2: "20%", 0.6: "60%", 1: "100%" },
      visible: () => platform === "android",
    },
    {
      key: "desktopLyricMaxWidth",
      type: "slider",
      binding: { store: "settings", path: "system.desktopLyric.maxWidth" },
      min: 0,
      max: 720,
      step: 10,
      unit: "dp",
      defaultValue: 0,
      marks: { 0: "0", 120: "120", 360: "360", 720: "720" },
      visible: () => platform === "android",
    },
    {
      key: "desktopLyricMaxHeight",
      type: "slider",
      binding: { store: "settings", path: "system.desktopLyric.maxHeight" },
      min: 0,
      max: 720,
      step: 10,
      unit: "dp",
      defaultValue: 0,
      marks: { 0: "0", 120: "120", 360: "360", 720: "720" },
      visible: () => platform === "android",
    },
    {
      key: "desktopLyricAlign",
      type: "select",
      binding: { store: "settings", path: "system.desktopLyric.align" },
      options: resolveExternalLyricAlignOptions(isAndroid),
      defaultValue: "center",
    },
    {
      key: "desktopLyricWordByWord",
      type: "switch",
      binding: { store: "settings", path: "system.desktopLyric.wordByWord" },
      visible: () => currentLyricAvailability().wordByWord,
      defaultValue: true,
    },
    {
      key: "desktopLyricShowTranslation",
      type: "switch",
      binding: { store: "settings", path: "system.desktopLyric.showTranslation" },
      defaultValue: true,
    },
    {
      key: "desktopLyricPlayedColor",
      type: "color",
      binding: { store: "settings", path: "system.desktopLyric.playedColor" },
      defaultValue: "#ffffff",
      showAlpha: false,
    },
    {
      key: "desktopLyricUnplayedColor",
      type: "color",
      binding: { store: "settings", path: "system.desktopLyric.unplayedColor" },
      defaultValue: "#7d7d7d",
      showAlpha: false,
    },
    {
      key: "desktopLyricStrokeColor",
      type: "color",
      binding: { store: "settings", path: "system.desktopLyric.strokeColor" },
      defaultValue: "rgba(0, 0, 0, 0.5)",
    },
    {
      key: "desktopLyricBackgroundMask",
      type: "switch",
      binding: { store: "settings", path: "system.desktopLyric.backgroundMask" },
      defaultValue: false,
      children: [
        {
          key: "desktopLyricBackgroundMaskColor",
          type: "color",
          binding: { store: "settings", path: "system.desktopLyric.backgroundMaskColor" },
          defaultValue: "rgba(0, 0, 0, 0.3)",
        },
      ],
    },
    {
      key: "desktopLyricAlwaysShowSongInfo",
      type: "switch",
      binding: { store: "settings", path: "system.desktopLyric.alwaysShowSongInfo" },
      defaultValue: false,
      visible: () => platform !== "android",
    },
    {
      key: "desktopLyricAnimation",
      type: "switch",
      binding: { store: "settings", path: "system.desktopLyric.animation" },
      defaultValue: true,
    },
    {
      key: "desktopLyricLimitBounds",
      type: "switch",
      binding: { store: "settings", path: "system.desktopLyric.limitBounds" },
      defaultValue: false,
      visible: () => platform !== "android",
    },
    {
      key: "desktopLyricAlwaysOnTop",
      type: "switch",
      binding: { store: "settings", path: "system.desktopLyric.alwaysOnTop" },
      defaultValue: true,
      visible: () => platform !== "android",
    },
    {
      key: "desktopLyricLocked",
      type: "switch",
      binding: { store: "settings", path: "system.desktopLyric.locked" },
      defaultValue: false,
    },
    {
      key: "desktopLyricUseCSSDrag",
      type: "switch",
      binding: { store: "settings", path: "system.desktopLyric.useCSSDrag" },
      defaultValue: false,
      visible: () => platform !== "android",
    },
  ],
};

const dynamicIslandSection: SettingSection = {
  id: "dynamicIsland",
  tag: { text: "Beta" },
  // 灵动岛为桌面悬浮窗口
  visible: () => can("dynamicIsland"),
  items: [
    {
      key: "dynamicIslandEnabled",
      type: "switch",
      binding: { store: "settings", path: "isDynamicIslandOpen" },
      defaultValue: false,
    },
    {
      key: "dynamicIslandScale",
      type: "slider",
      binding: { store: "settings", path: "system.dynamicIsland.scale" },
      min: 0.5,
      max: 2,
      step: 0.05,
      defaultValue: 1,
      marks: { 0.5: "50%", 1: "100%", 2: "200%" },
    },
    {
      key: "dynamicIslandFontWeight",
      type: "slider",
      binding: { store: "settings", path: "system.dynamicIsland.fontWeight" },
      min: 100,
      max: 900,
      step: 100,
      defaultValue: 500,
      marks: { 100: "100", 500: "500", 900: "900" },
    },
    {
      key: "dynamicIslandWordByWord",
      type: "switch",
      binding: { store: "settings", path: "system.dynamicIsland.wordByWord" },
      defaultValue: true,
    },
    {
      key: "dynamicIslandTransition",
      type: "select",
      binding: { store: "settings", path: "system.dynamicIsland.transition" },
      options: [
        { value: "bounce", labelKey: "settings.dynamicIslandTransition.bounce" },
        { value: "smooth", labelKey: "settings.dynamicIslandTransition.smooth" },
      ],
      defaultValue: "bounce",
    },
    {
      key: "dynamicIslandDoubleLine",
      type: "switch",
      binding: { store: "settings", path: "system.dynamicIsland.doubleLine" },
      defaultValue: false,
    },
    {
      key: "dynamicIslandShowTranslation",
      type: "switch",
      binding: { store: "settings", path: "system.dynamicIsland.showTranslation" },
      defaultValue: false,
    },
    {
      key: "dynamicIslandPlayedColor",
      type: "color",
      binding: { store: "settings", path: "system.dynamicIsland.playedColor" },
      defaultValue: "rgba(255, 255, 255, 1)",
      showAlpha: false,
    },
    {
      key: "dynamicIslandUnplayedColor",
      type: "color",
      binding: { store: "settings", path: "system.dynamicIsland.unplayedColor" },
      defaultValue: "rgba(255, 255, 255, 0.5)",
    },
    {
      key: "dynamicIslandBackgroundColor",
      type: "color",
      binding: { store: "settings", path: "system.dynamicIsland.backgroundColor" },
      defaultValue: "rgba(0, 0, 0, 1)",
    },
    {
      key: "dynamicIslandAlwaysOnTop",
      type: "switch",
      binding: { store: "settings", path: "system.dynamicIsland.alwaysOnTop" },
      defaultValue: true,
    },
    ...(isMac
      ? [
          {
            key: "dynamicIslandNotchFusion",
            type: "switch" as const,
            binding: { store: "settings" as const, path: "system.dynamicIsland.notchFusion" },
            defaultValue: false,
          },
        ]
      : []),
    {
      key: "dynamicIslandSnapCentered",
      type: "switch",
      binding: { store: "settings", path: "system.dynamicIsland.snapCentered" },
      defaultValue: true,
      disabled: () => useSettingsStore().system.dynamicIsland.notchFusion,
    },
    {
      key: "dynamicIslandNonOcclusive",
      type: "switch",
      binding: { store: "settings", path: "system.dynamicIsland.nonOcclusive" },
      defaultValue: false,
    },
    {
      key: "dynamicIslandUseCSSDrag",
      type: "switch",
      binding: { store: "settings", path: "system.dynamicIsland.useCSSDrag" },
      defaultValue: false,
    },
  ],
};

/** Win 平台限定 */
const taskbarLyricSection: SettingSection = {
  id: "taskbarLyric",
  tag: { text: "Beta" },
  items: [
    {
      key: "taskbarLyricEnabled",
      type: "switch",
      binding: { store: "settings", path: "isTaskbarLyricOpen" },
      defaultValue: false,
    },
    {
      key: "taskbarLyricPosition",
      type: "select",
      binding: { store: "settings", path: "system.taskbarLyric.position" },
      options: [
        { value: "auto", labelKey: "settings.taskbarLyricPosition.auto" },
        { value: "left", labelKey: "settings.taskbarLyricPosition.left" },
        { value: "right", labelKey: "settings.taskbarLyricPosition.right" },
      ],
      defaultValue: "auto",
    },
    {
      key: "taskbarLyricAutoMaxWidth",
      type: "switch",
      binding: { store: "settings", path: "system.taskbarLyric.autoMaxWidth" },
      defaultValue: true,
      childrenCondition: () => true,
      children: [
        {
          key: "taskbarLyricAutoAdjustOccupiedSpace",
          type: "switch",
          binding: { store: "settings", path: "system.taskbarLyric.autoAdjustOccupiedSpace" },
          defaultValue: false,
          visible: () => useSettingsStore().system.taskbarLyric.autoMaxWidth === true,
          tag: { text: "Beta" },
        },
        {
          key: "taskbarLyricMaxWidth",
          type: "slider",
          binding: { store: "settings", path: "system.taskbarLyric.maxWidth" },
          visible: () => useSettingsStore().system.taskbarLyric.autoMaxWidth === false,
          min: 200,
          max: 800,
          step: 20,
          defaultValue: 400,
          marks: { 200: "200", 400: "400", 800: "800" },
        },
      ],
    },
    {
      key: "taskbarLyricLeftMargin",
      type: "number",
      binding: { store: "settings", path: "system.taskbarLyric.leftMargin" },
      min: 0,
      max: 500,
      defaultValue: 0,
    },
    {
      key: "taskbarLyricRightMargin",
      type: "number",
      binding: { store: "settings", path: "system.taskbarLyric.rightMargin" },
      min: 0,
      max: 500,
      defaultValue: 0,
    },
    {
      key: "taskbarLyricColorMode",
      type: "select",
      binding: { store: "settings", path: "system.taskbarLyric.colorMode" },
      options: [
        { value: "taskbar", labelKey: "settings.taskbarLyricColorMode.taskbar" },
        { value: "taskbarInverse", labelKey: "settings.taskbarLyricColorMode.taskbarInverse" },
        { value: "light", labelKey: "settings.taskbarLyricColorMode.light" },
        { value: "dark", labelKey: "settings.taskbarLyricColorMode.dark" },
      ],
      defaultValue: "taskbar",
    },
    {
      key: "taskbarLyricShowBackground",
      type: "switch",
      binding: { store: "settings", path: "system.taskbarLyric.showBackground" },
      defaultValue: false,
    },
    {
      key: "taskbarLyricFontSize",
      type: "slider",
      binding: { store: "settings", path: "system.taskbarLyric.fontSize" },
      min: 12,
      max: 20,
      step: 1,
      defaultValue: 14,
      marks: { 12: "12", 14: "14", 17: "17", 20: "20" },
    },
    {
      key: "taskbarLyricFontWeight",
      type: "slider",
      binding: { store: "settings", path: "system.taskbarLyric.fontWeight" },
      min: 100,
      max: 900,
      step: 100,
      defaultValue: 400,
      marks: { 100: "100", 400: "400", 700: "700", 900: "900" },
    },
    {
      key: "taskbarLyricShowCover",
      type: "switch",
      binding: { store: "settings", path: "system.taskbarLyric.showCover" },
      defaultValue: true,
    },
    {
      key: "taskbarLyricWordByWord",
      type: "switch",
      binding: { store: "settings", path: "system.taskbarLyric.wordByWord" },
      defaultValue: true,
    },
    {
      key: "taskbarLyricDoubleLine",
      type: "switch",
      binding: { store: "settings", path: "system.taskbarLyric.doubleLine" },
      defaultValue: true,
    },
    {
      key: "taskbarLyricShowTranslation",
      type: "switch",
      binding: { store: "settings", path: "system.taskbarLyric.showTranslation" },
      defaultValue: true,
    },
  ],
};

const externalLyricCategory: SettingCategory = {
  id: "externalLyric",
  icon: IconLucideMonitor,
  // 三个外部歌词窗口整体不可用时隐藏分类，避免出现空页面
  visible: () => can("desktopLyric") || can("dynamicIsland") || can("taskbarLyric"),
  sections: [
    desktopLyricSection,
    dynamicIslandSection,
    // taskbarLyric 仅 Windows 可用
    ...(navigator.platform.startsWith("Win") ? [taskbarLyricSection] : []),
  ],
};

export default externalLyricCategory;
