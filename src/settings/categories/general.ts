import type { SettingCategory } from "@/types/settings-schema";
import { localeOptions } from "@/i18n/locale-options";
import { can, platform } from "@/platform/capabilities";
import StorageManager from "@/components/settings/custom/StorageManager.vue";
import IconLucideCog from "~icons/lucide/cog";

const generalCategory: SettingCategory = {
  id: "general",
  icon: IconLucideCog,
  sections: [
    {
      id: "language",
      items: [
        {
          key: "language",
          type: "select",
          binding: { store: "settings", path: "locale" },
          options: () => localeOptions.value,
          defaultValue: "zh-CN",
        },
      ],
    },
    {
      id: "systemConfig",
      items: [
        {
          key: "rememberWindowState",
          type: "switch",
          binding: { store: "settings", path: "system.system.rememberWindowState" },
          defaultValue: true,
          // 无窗口控制能力时（Android）窗口状态无从记忆
          visible: () => can("windowControls"),
        },
        {
          key: "borderlessWindow",
          type: "switch",
          binding: { store: "settings", path: "system.system.borderlessWindow" },
          defaultValue: true,
          visible: () => can("windowControls"),
          confirm: {
            titleKey: "settings.confirm.restartRequiredTitle",
            contentKey: "settings.confirm.restartRequiredContent",
            type: "warning",
            confirmTextKey: "common.saveAndRelaunch",
          },
          action: async () => {
            await window.api.system.relaunch();
          },
        },
        {
          key: "taskbarProgress",
          type: "switch",
          binding: { store: "settings", path: "system.system.taskbarProgress" },
          defaultValue: true,
          // Android 没有桌面任务栏进度入口
          visible: () => platform !== "android",
        },
        {
          key: "taskbarThumbnailCover",
          type: "switch",
          binding: { store: "settings", path: "system.system.taskbarThumbnailCover" },
          defaultValue: true,
          visible: () => navigator.platform.startsWith("Win"),
        },
        {
          key: "orpheusProtocol",
          type: "switch",
          binding: { store: "settings", path: "system.system.registerOrpheusProtocol" },
          defaultValue: false,
          // Android 不注册桌面 orpheus 协议
          visible: () => platform !== "android",
        },
        {
          key: "closeAction",
          type: "select",
          binding: { store: "settings", path: "appearance.closeAction" },
          options: [
            { value: "quit", labelKey: "settings.closeAction.quit" },
            { value: "hide", labelKey: "settings.closeAction.hide" },
          ],
          defaultValue: "hide",
          visible: () => can("windowControls"),
        },
        {
          key: "rememberCloseChoice",
          type: "switch",
          binding: { store: "settings", path: "appearance.rememberCloseChoice" },
          defaultValue: false,
          visible: () => can("windowControls"),
        },
      ],
    },
    {
      id: "debug",
      items: [
        {
          key: "showPerformanceMonitor",
          type: "switch",
          binding: { store: "settings", path: "appearance.showPerformanceMonitor" },
          defaultValue: false,
        },
      ],
    },
    {
      id: "backupReset",
      items: [
        {
          key: "storageManager",
          type: "custom",
          component: StorageManager,
          fullWidth: true,
          keywords: [
            "settings.backup.label",
            "settings.restore.label",
            "settings.resetSettings.label",
            "settings.resetAll.label",
          ],
        },
      ],
    },
  ],
};

export default generalCategory;
