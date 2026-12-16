<script setup lang="ts">
import { getContributors, type Contributor } from "@/apis/github";
import { useCopyText } from "@/composables/useCopyText";
import { updateSection } from "@/settings/sections/update";
import { legalSection } from "@/settings/sections/legal";
import { useSettingsStore } from "@/stores/settings";
import { useUpdateStore } from "@/stores/update";
import { platform } from "@/platform/capabilities";
import { openExternal } from "@/utils/url";
import {
  APP_VERSION,
  REPO_URL,
  REPO_NAME,
  COPYRIGHT_HOLDER,
  IS_APPX,
  COMMIT_HASH,
  COMMIT_DATE,
} from "@/utils/config";
import IconLucideGithub from "~icons/lucide/github";
import IconLucideBug from "~icons/lucide/bug";
import IconLucideDownload from "~icons/lucide/download";
import IconLucidePuzzle from "~icons/lucide/puzzle";
import IconLucideGitFork from "~icons/lucide/git-fork";
import IconLucideFileText from "~icons/lucide/file-text";
import IconLucideArrowUpRight from "~icons/lucide/arrow-up-right";
import IconLucideChevronDown from "~icons/lucide/chevron-down";

const props = defineProps<{ highlightKey?: string }>();

/**
 * 与通用设置区块保持相同的入场节奏，搜索定位时取消延迟
 * @param index - 标题或内容组在页面中的动画顺序
 * @returns 入场动画的延迟和填充方式
 */
const itemStyle = (index: number) => ({
  animationDelay: props.highlightKey ? "0s" : `${index * 0.03}s`,
  animationFillMode: "backwards" as const,
});

const { t } = useI18n();
const { copy } = useCopyText();
const update = useUpdateStore();
const settings = useSettingsStore();

/** 被忽略的更新版本，空串表示没有忽略任何版本 */
const ignoredVersion = computed(() => settings.system.update.ignoredVersion);

/** 提交时间 */
const commitTimeAgo = useTimeAgo(new Date(COMMIT_DATE));
/** 当前版本 */
const versions = window.electron.process.versions;
/** 操作系统信息 */
const osInfo = window.api.system.osInfo;
/** 是否运行在 WebView 外壳（Android），此时 versions 为占位值 */
const isWebViewShell = platform === "android" || versions.electron === "capacitor";

/** 检查更新中，结果统一由更新 store 处理 */
const checking = computed(() => update.phase === "checking");

/**
 * 检查更新
 *
 * 桌面端走主进程更新服务，Android 直接比对 GitHub Releases，
 * 两者都经更新 store 收敛到同一个更新弹窗
 */
const handleCheckUpdate = (): void => {
  update.checkManually();
};

interface EnvItem {
  label: string;
  value?: string;
  url?: string;
}

/** 环境信息列表 */
const envItems = computed<EnvItem[]>(() => {
  const items: EnvItem[] = [
    {
      label: t("settings.about.commit"),
      value: COMMIT_HASH,
      url: `${REPO_URL}/commit/${COMMIT_HASH}`,
    },
    {
      label: t("settings.about.date"),
      value: `${COMMIT_DATE} (${commitTimeAgo.value})`,
    },
  ];
  // WebView 外壳没有 Electron 与 Node 运行时，改展示应用构建版本
  if (isWebViewShell) {
    items.push({ label: t("settings.about.appVersion"), value: APP_VERSION });
  } else {
    items.push(
      { label: "Electron", value: versions.electron },
      { label: "Chromium", value: versions.chrome },
      { label: "Node.js", value: versions.node },
      { label: "V8", value: versions.v8 },
    );
  }
  items.push({ label: "OS", value: `${osInfo.type} ${osInfo.arch} ${osInfo.release}` });
  return items;
});

/** 复制环境信息 */
const handleCopyEnvInfo = (): void => {
  const info = envItems.value.map((item) => `${item.label}: ${item.value}`).join("\n");
  copy(info);
};

interface Dependency {
  /** 项目原名，品牌名不翻译时直接展示 */
  name?: string;
  /** 名称文案 key，与 name 二选一，需要翻译的条目使用 */
  nameKey?: string;
  descriptionKey: string;
  url: string;
}

/** 依赖的开源项目 */
const dependencies: Dependency[] = [
  {
    name: "applemusic-like-lyrics",
    descriptionKey: "settings.about.dependencies.lyrics",
    url: "https://github.com/Steve-xmh/applemusic-like-lyrics",
  },
  {
    name: "NeteaseCloudMusicApiEnhanced",
    descriptionKey: "settings.about.dependencies.neteaseApi",
    url: "https://github.com/neteasecloudmusicapienhanced/api-enhanced",
  },
  {
    nameKey: "settings.about.windowsDeveloper",
    descriptionKey: "settings.about.windowsDeveloperRole",
    url: "https://github.com/SPlayer-Dev/SPlayer-Next",
  },
  {
    name: "chksz.splayer-source",
    descriptionKey: "settings.about.dependencies.chkszSource",
    url: "https://github.com/HSJ-BanFan/splayer-chksz-plugin",
  },
];

/** 内置插件仓库、上游 Android 仓库与最新发布页 */
const PLUGIN_REPO_URL = "https://github.com/HSJ-BanFan/splayer-chksz-plugin";
const UPSTREAM_REPO_URL = "https://github.com/LiuyeStudio/SPlayer-Next-Mobile";
const RELEASE_URL = `${REPO_URL}/releases/latest`;

/** 社区与资讯入口 */
const community = computed(() => [
  { name: "GitHub", url: REPO_URL, icon: IconLucideGithub },
  { name: t("settings.about.issue"), url: `${REPO_URL}/issues`, icon: IconLucideBug },
  { name: t("settings.about.download"), url: RELEASE_URL, icon: IconLucideDownload },
  { name: t("settings.about.pluginSource"), url: PLUGIN_REPO_URL, icon: IconLucidePuzzle },
  { name: t("settings.about.upstreamProject"), url: UPSTREAM_REPO_URL, icon: IconLucideGitFork },
  {
    name: t("settings.about.thirdPartyNotices"),
    url: `${REPO_URL}/blob/main/THIRD_PARTY_NOTICES.md`,
    icon: IconLucideFileText,
  },
]);

/** 贡献者列表，取自当前发布仓库 */
const developers = ref<Contributor[]>([]);
const showAllDevelopers = ref(false);

/** 默认仅展示前 6 位，其余折叠 */
const visibleDevelopers = computed(() =>
  showAllDevelopers.value ? developers.value : developers.value.slice(0, 6),
);
const hasMoreDevelopers = computed(() => developers.value.length > 6);

onMounted(async () => {
  try {
    developers.value = await getContributors();
  } catch (error) {
    console.error("获取贡献者失败:", error);
  }
});
</script>

<template>
  <div class="flex flex-col gap-8">
    <!-- 关于软件 -->
    <section>
      <h3
        class="animate-slide-in-item flex items-center gap-2 text-lg font-semibold text-on-surface mb-3 px-1"
        :style="itemStyle(0)"
      >
        <span class="w-0.75 h-4 rounded-full bg-primary" />
        {{ t("settings.section.aboutApp") }}
      </h3>
      <SCard
        variant="settings"
        :bordered="false"
        radius="xl"
        class="animate-slide-in-item flex flex-col gap-4"
        :style="itemStyle(1)"
      >
        <div class="flex items-center gap-4">
          <SLogo :size="34" />
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <span class="text-lg font-logo text-on-surface">{{ REPO_NAME }}</span>
            <STag type="primary" size="small" round>v{{ APP_VERSION }}</STag>
            <STag v-if="IS_APPX" type="primary" size="small" round>
              {{ t("settings.storeVersion") }}
            </STag>
          </div>
        </div>
        <SButton
          block
          variant="secondary"
          :loading="checking"
          :disabled="checking || ['cancelling', 'installing'].includes(update.phase)"
          @click="handleCheckUpdate"
        >
          <template #icon><IconLucideRefreshCw /></template>
          {{
            IS_APPX
              ? t("update.goStore")
              : update.hasUpdate
                ? t("settings.about.newVersion")
                : checking
                  ? t("settings.about.checking")
                  : t("settings.about.checkUpdate")
          }}
        </SButton>
        <p v-if="ignoredVersion" class="text-xs text-on-surface-variant/60">
          {{ t("settings.about.ignoredVersion", { version: ignoredVersion }) }}
        </p>
      </SCard>
    </section>
    <SettingsSection
      class="!mb-0"
      :section="updateSection"
      :highlight-key="highlightKey"
      :start-index="2"
    />
    <!-- 特别致谢 -->
    <section>
      <h3
        class="animate-slide-in-item flex items-center gap-2 text-lg font-semibold text-on-surface mb-3 px-1"
        :style="itemStyle(5)"
      >
        <span class="w-0.75 h-4 rounded-full bg-primary" />
        {{ t("settings.section.specialThanks") }}
      </h3>
      <div class="animate-slide-in-item grid grid-cols-3 gap-2.5" :style="itemStyle(6)">
        <SCard
          v-for="dep in dependencies"
          :key="dep.url"
          variant="settings"
          hoverable
          :bordered="false"
          class="group text-left"
          @click="openExternal(dep.url)"
        >
          <div class="flex items-center gap-1.5">
            <span class="text-sm font-medium text-on-surface truncate">
              {{ dep.nameKey ? t(dep.nameKey) : dep.name }}
            </span>
            <IconLucideArrowUpRight
              class="size-3.5 text-on-surface-variant/40 group-hover:text-primary transition-colors"
            />
          </div>
          <div class="text-xs text-on-surface-variant/70 mt-0.5 line-clamp-1">
            {{ t(dep.descriptionKey) }}
          </div>
        </SCard>
      </div>
    </section>

    <!-- 开发人员 -->
    <section v-if="developers.length > 0">
      <h3
        class="animate-slide-in-item flex items-center gap-2 text-lg font-semibold text-on-surface mb-3 px-1"
        :style="itemStyle(7)"
      >
        <span class="w-0.75 h-4 rounded-full bg-primary" />
        {{ t("settings.section.developers") }}
      </h3>
      <div
        class="animate-slide-in-item grid grid-cols-2 sm:grid-cols-3 gap-2.5"
        :style="itemStyle(8)"
      >
        <SCard
          v-for="dev in visibleDevelopers"
          :key="dev.login"
          variant="settings"
          hoverable
          :bordered="false"
          size="small"
          class="flex items-center gap-2.5"
          @click="openExternal(dev.htmlUrl)"
        >
          <SImg
            :src="dev.avatar"
            fallback="./images/avatar.jpg"
            class="size-9 rounded-full shrink-0"
          />
          <div class="min-w-0">
            <div class="text-sm font-medium text-on-surface truncate">{{ dev.login }}</div>
            <div class="text-xs text-on-surface-variant/60 truncate">
              {{ dev.login === COPYRIGHT_HOLDER ? "Author" : "Contributor" }}
            </div>
          </div>
        </SCard>
      </div>
      <SButton
        v-if="hasMoreDevelopers"
        variant="text"
        size="small"
        class="animate-slide-in-item mt-3"
        :style="itemStyle(8)"
        @click="showAllDevelopers = !showAllDevelopers"
      >
        {{ showAllDevelopers ? t("settings.about.collapse") : t("settings.about.showMore") }}
        <template #icon>
          <IconLucideChevronDown
            class="transition-transform"
            :class="showAllDevelopers && 'rotate-180'"
          />
        </template>
      </SButton>
    </section>

    <!-- 社区与资讯 -->
    <section>
      <h3
        class="animate-slide-in-item flex items-center gap-2 text-lg font-semibold text-on-surface mb-3 px-1"
        :style="itemStyle(9)"
      >
        <span class="w-0.75 h-4 rounded-full bg-primary" />
        {{ t("settings.section.community") }}
      </h3>
      <div
        class="animate-slide-in-item grid gap-2.5 grid-cols-[repeat(auto-fit,minmax(9rem,1fr))]"
        :style="itemStyle(10)"
      >
        <SCard
          v-for="item in community"
          :key="item.name"
          variant="settings"
          hoverable
          :bordered="false"
          class="flex items-center gap-2.5 min-w-0"
          @click="openExternal(item.url)"
        >
          <component :is="item.icon" class="size-5 text-on-surface-variant shrink-0" />
          <span class="text-sm font-medium text-on-surface min-w-0 break-words leading-snug">
            {{ item.name }}
          </span>
        </SCard>
      </div>
    </section>

    <!-- 环境信息 -->
    <section>
      <div
        class="animate-slide-in-item flex items-center justify-between mb-3 px-1"
        :style="itemStyle(11)"
      >
        <h3 class="flex items-center gap-2 text-lg font-semibold text-on-surface">
          <span class="w-0.75 h-4 rounded-full bg-primary" />
          {{ t("settings.section.envInfo") }}
        </h3>
        <SButton variant="ghost" circle size="small" @click="handleCopyEnvInfo">
          <template #icon><IconLucideCopy /></template>
        </SButton>
      </div>
      <SCard
        variant="settings"
        :bordered="false"
        radius="xl"
        class="animate-slide-in-item break-all select-text space-y-1.5"
        :style="itemStyle(12)"
      >
        <div
          v-for="item in envItems"
          :key="item.label"
          class="flex flex-col sm:flex-row sm:items-baseline gap-0.5 sm:gap-2"
        >
          <span class="text-on-surface/60 shrink-0">{{ item.label }}:</span>
          <a
            v-if="item.url"
            class="text-on-surface hover:text-primary cursor-pointer flex items-center gap-1 w-fit transition-colors"
            @click.prevent="openExternal(item.url!)"
          >
            {{ item.value }}
            <IconLucideArrowUpRight class="size-3 shrink-0" />
          </a>
          <span v-else class="text-on-surface break-words">{{ item.value }}</span>
        </div>
      </SCard>
    </section>

    <!-- 服务协议与隐私政策 -->
    <SettingsSection
      class="!mb-0"
      :section="legalSection"
      :highlight-key="highlightKey"
      :start-index="13"
    />
  </div>
</template>
