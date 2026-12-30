import type { SettingCategory } from "@/types/settings-schema";
import AndroidStoragePanel from "@/components/settings/custom/AndroidStoragePanel.vue";
import AndroidBackgroundPanel from "@/components/settings/custom/AndroidBackgroundPanel.vue";
import { can, platform } from "@/platform/capabilities";
import IconLucideSmartphone from "~icons/lucide/smartphone";

/**
 * Android 专有设置分类
 *
 * 存储位置、通知权限与曲库授权都是系统层概念，没有对应的能力开关，
 * 因此整类直接按平台隐藏，避免桌面端出现无意义的分区
 */
const androidCategory: SettingCategory = {
  id: "android",
  icon: IconLucideSmartphone,
  visible: () => platform === "android",
  sections: [
    {
      id: "androidStorage",
      items: [
        {
          key: "androidStoragePanel",
          type: "custom",
          component: AndroidStoragePanel,
          fullWidth: true,
          searchable: false,
          keywords: ["settings.cacheDir.label", "settings.androidStoragePanel.description"],
        },
      ],
    },
    {
      id: "androidNotifications",
      items: [
        {
          key: "androidBackgroundPanel",
          type: "custom",
          component: AndroidBackgroundPanel,
          fullWidth: true,
          searchable: false,
          visible: () => can("backgroundPlayback"),
        },
      ],
    },
    {
      id: "androidPlayback",
      items: [
        {
          key: "androidAudioMode",
          type: "select",
          fullWidth: true,
          binding: { store: "settings", path: "system.player.androidAudioMode" },
          options: [
            { value: "system", labelKey: "settings.androidAudioMode.system" },
            { value: "coexist", labelKey: "settings.androidAudioMode.coexist" },
            { value: "experimental", labelKey: "settings.androidAudioMode.experimental" },
          ],
          defaultValue: "system",
        },
      ],
    },
    {
      id: "androidLibrary",
      items: [
        {
          key: "androidLibraryPermission",
          type: "button",
          // 系统设置页由原生扩展打开，缺失时方法内部只记录告警
          action: () => window.api.system.openSettings("library"),
        },
      ],
    },
  ],
};

export default androidCategory;
