import type { SettingSection } from "@/types/settings-schema";
import { UPDATE_CHANNELS } from "@shared/types/settings";
import { IS_APPX } from "@/utils/config";
import { can, platform } from "@/platform/capabilities";
import { useUpdateStore } from "@/stores/update";

export const updateSection: SettingSection = {
  id: "update",
  // 应用商店版本与无自动更新能力的平台都隐藏更新段
  visible: () => !IS_APPX && can("autoUpdate"),
  items: [
    {
      key: "updateChannel",
      type: "select",
      // Android 只跟进 GitHub 正式 Release，不提供桌面端的多通道切换
      visible: () => platform !== "android" && !IS_APPX && can("autoUpdate"),
      disabled: () => useUpdateStore().phase === "installing",
      binding: { store: "settings", path: "system.update.channel" },
      options: UPDATE_CHANNELS.map((channel) => ({
        value: channel,
        labelKey: `settings.updateChannel.${channel}`,
      })),
      defaultValue: "stable",
      confirm: {
        when: (next) => next === "beta" || next === "nightly",
        titleKey: "settings.confirm.testChannelTitle",
        contentKey: "settings.confirm.testChannelContent",
        type: "warning",
      },
    },
    {
      key: "autoCheckUpdate",
      type: "switch",
      binding: { store: "settings", path: "system.update.autoCheck" },
      defaultValue: true,
    },
  ],
};
