import type { SettingCategory } from "@/types/settings-schema";
import PluginImport from "@/components/settings/custom/PluginImport.vue";
import PluginList from "@/components/settings/custom/PluginList.vue";
import PluginMarketSources from "@/components/settings/custom/PluginMarketSources.vue";
import { can } from "@/platform/capabilities";
import IconLucidePuzzle from "~icons/lucide/puzzle";

const pluginsCategory: SettingCategory = {
  id: "plugins",
  icon: IconLucidePuzzle,
  // 插件运行在 Node 宿主中，Android 无宿主环境
  visible: () => can("plugins"),
  sections: [
    {
      id: "pluginMarket",
      items: [
        {
          key: "pluginMarketSources",
          type: "custom",
          component: PluginMarketSources,
          fullWidth: true,
          descriptionKey: "settings.pluginMarket.description",
          keywords: ["settings.pluginMarket.label", "settings.pluginMarket.hint"],
        },
      ],
    },
    {
      id: "pluginManage",
      items: [
        {
          key: "pluginImport",
          type: "custom",
          component: PluginImport,
          fullWidth: true,
          descriptionKey: "settings.plugins.hint",
          keywords: ["settings.plugins.importLocal", "settings.plugins.importFromUrl"],
        },
      ],
    },
    {
      id: "pluginsList",
      items: [
        {
          key: "pluginList",
          type: "custom",
          component: PluginList,
          fullWidth: true,
          keywords: ["settings.plugins.uninstall", "settings.plugins.install"],
        },
      ],
    },
  ],
};

export default pluginsCategory;
