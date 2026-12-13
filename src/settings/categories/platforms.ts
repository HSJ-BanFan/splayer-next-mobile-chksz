import type { SettingCategory } from "@/types/settings-schema";
import PlatformOrderConfig from "@/components/settings/custom/PlatformOrderConfig.vue";
import { can } from "@/platform/capabilities";
import IconLucideArrowUpDown from "~icons/lucide/arrow-up-down";

/**
 * 平台设置分类
 *
 * 排序与删除只影响搜索页的平台切换条，已下载与收藏数据不受影响
 */
const platformsCategory: SettingCategory = {
  id: "platforms",
  icon: IconLucideArrowUpDown,
  visible: () => can("onlinePlatform") || can("plugins"),
  sections: [
    {
      id: "platforms",
      items: [
        {
          key: "platforms",
          type: "custom",
          component: PlatformOrderConfig,
          fullWidth: true,
          keywords: ["platform", "order", "平台", "排序"],
        },
      ],
    },
  ],
};

export default platformsCategory;
