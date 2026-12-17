<script setup lang="ts">
import { marked } from "marked";
import { useSettingsStore } from "@/stores/settings";
import { useUpdateStore } from "@/stores/update";
import { APP_VERSION, IS_APPX } from "@/utils/config";
import { formatFileSize } from "@/utils/format";
import { openExternal } from "@/utils/url";

const { t } = useI18n();
const update = useUpdateStore();
const settings = useSettingsStore();

/** 是否启用了加速下载，启用时提示镜像风险 */
const mirrorEnabled = computed(() => settings.system.update.useMirror === true);

/** 有进行中的下载时弹窗切换成进度窗口 */
const isProgress = computed(() => update.downloadIconVisible);

/** 加速配置弹窗开关，与设置页共用同一个组件 */
const mirrorOpen = ref(false);

/** 进度窗口标题随阶段变化 */
const title = computed(() => {
  if (!isProgress.value) return t("update.dialogTitle");
  if (update.phase === "downloading") return t("update.downloadingTitle");
  if (update.phase === "installing") return t("update.installingTitle");
  if (update.phase === "downloaded") return t("update.downloadedTitle");
  return t("update.downloadFailedTitle");
});

/** release notes 渲染为 HTML */
const notesHtml = computed(() =>
  update.meta?.releaseNotes
    ? (marked.parse(update.meta.releaseNotes, { async: false }) as string)
    : "",
);

/** 发布日期（本地化，空/非法则不显示） */
const releaseDateText = computed(() => {
  const raw = update.meta?.releaseDate;
  if (!raw) return "";
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString();
});

/** 已下载 / 总大小，总大小未知时只显示已下载 */
const bytesText = computed(() =>
  update.total > 0
    ? t("update.bytesProgress", {
        done: formatFileSize(update.bytes),
        total: formatFileSize(update.total),
      })
    : formatFileSize(update.bytes),
);

/**
 * 打开发布页
 *
 * 优先用检查结果里的原地址，缺失时按 release 标签约定拼出
 */
const openReleasePage = (): void => {
  const version = update.meta?.version;
  if (!version) return;
  openExternal(update.meta?.htmlUrl || `${__APP_REPO_URL__}/releases/tag/v${version}`);
};

/**
 * 关闭弹窗时同步 store 的可见意图
 * @param open - SDialog 回传的开关状态
 */
const handleOpenChange = (open: boolean): void => {
  if (!open) update.closeDialog();
};
</script>

<template>
  <SDialog
    :open="update.visible"
    :title="title"
    width="520px"
    destroy-on-close
    @update:open="handleOpenChange"
  >
    <!-- 进度窗口 -->
    <div v-if="isProgress" class="flex flex-col gap-3">
      <div v-if="update.meta" class="flex items-center gap-2 text-sm">
        <STag type="default" size="small">v{{ APP_VERSION }}</STag>
        <IconLucideArrowRight class="size-4 text-on-surface-variant/50" />
        <STag type="primary" size="small">v{{ update.meta.version }}</STag>
      </div>
      <div class="flex flex-col gap-2">
        <div class="h-2 w-full overflow-hidden rounded-full bg-on-surface/10">
          <div
            class="h-full rounded-full bg-primary transition-[width] duration-300"
            :style="{ width: `${update.percent}%` }"
          />
        </div>
        <div
          class="flex items-center justify-between text-xs text-on-surface-variant/70 tabular-nums"
        >
          <span>{{ update.percent }}%</span>
          <span>{{ bytesText }}</span>
        </div>
        <!-- 下载阶段就地给出加速入口，不再让用户退出弹窗去设置页找 -->
        <SButton
          v-if="!mirrorEnabled"
          variant="text"
          size="tiny"
          class="self-start"
          @click="mirrorOpen = true"
        >
          {{ t("update.slowHint") }}
        </SButton>
      </div>
      <p
        v-if="update.errorSource === 'download' || update.errorSource === 'install'"
        role="alert"
        class="text-sm text-red-500/85"
      >
        {{ update.errorMessage || t("update.failed") }}
      </p>
      <div
        v-if="mirrorEnabled"
        class="flex items-start gap-2 rounded-md bg-amber-500/10 px-2.5 py-2 text-xs leading-relaxed text-amber-600"
      >
        <IconLucideTriangleAlert class="mt-0.5 size-4 shrink-0" />
        <span>{{ t("update.mirrorWarning") }}</span>
      </div>
      <p v-else-if="update.phase === 'downloading'" class="text-xs text-on-surface-variant/60">
        {{ t("update.backgroundHint") }}
      </p>
      <p v-else-if="update.phase === 'installing'" class="text-xs text-on-surface-variant/60">
        {{ t("update.installing") }}
      </p>
      <p
        v-else-if="update.phase === 'downloaded' && update.errorSource !== 'install'"
        class="text-xs text-on-surface-variant/60"
      >
        {{ t("update.installHint") }}
      </p>
    </div>

    <!-- 版本介绍 -->
    <div v-else class="flex flex-col gap-4">
      <p v-if="update.phase === 'error'" role="alert" class="text-sm text-red-500/85">
        {{ update.errorMessage || t("update.failed") }}
      </p>
      <div v-if="update.meta" class="flex items-center gap-2 text-sm">
        <STag type="default" size="small">v{{ APP_VERSION }}</STag>
        <IconLucideArrowRight class="size-4 text-on-surface-variant/50" />
        <STag type="primary" size="small">v{{ update.meta.version }}</STag>
        <div
          v-if="releaseDateText || update.meta.size > 0"
          class="ml-auto flex items-center gap-3 text-xs text-on-surface-variant/60"
        >
          <span v-if="releaseDateText" class="flex items-center gap-1">
            <IconLucideCalendar class="size-3.5" />
            {{ releaseDateText }}
          </span>
          <span v-if="update.meta.size > 0" class="flex items-center gap-1">
            <IconLucideHardDrive class="size-3.5" />
            {{ formatFileSize(update.meta.size) }}
          </span>
        </div>
      </div>
      <div
        v-if="mirrorEnabled"
        class="flex items-start gap-2 rounded-md bg-amber-500/10 px-2.5 py-2 text-xs leading-relaxed text-amber-600"
      >
        <IconLucideTriangleAlert class="mt-0.5 size-4 shrink-0" />
        <div class="flex min-w-0 flex-col gap-1">
          <span>{{ t("update.mirrorWarning") }}</span>
          <SButton variant="text" size="tiny" class="self-start" @click="openReleasePage()">
            {{ t("update.goGitHubRelease") }}
          </SButton>
        </div>
      </div>
      <div v-if="update.meta" class="flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-medium text-on-surface-variant/70">
            {{ t("update.notesTitle") }}
          </span>
          <SButton variant="text" size="small" @click="openReleasePage()">
            <template #icon><IconLucideArrowUpRight /></template>
            {{ t("update.releasePage") }}
          </SButton>
        </div>
        <div
          v-if="notesHtml"
          class="overflow-hidden rounded-xl border border-solid border-primary/10 bg-on-surface/4"
        >
          <!-- eslint-disable vue/no-v-html -->
          <div class="markdown-body max-h-80 overflow-y-auto px-4 py-3" v-html="notesHtml" />
          <!-- eslint-enable vue/no-v-html -->
        </div>
      </div>
    </div>

    <template #footer="{ close }">
      <template v-if="isProgress">
        <SButton variant="secondary" @click="close">
          {{
            update.phase === "downloading" ? t("update.continueInBackground") : t("update.later")
          }}
        </SButton>
        <SButton v-if="update.phase === 'downloading'" type="primary" disabled>
          {{ t("update.downloading") }}
          <span class="tabular-nums">{{ update.percent }}%</span>
        </SButton>
        <SButton v-else-if="update.phase === 'installing'" type="primary" disabled>
          {{ t("update.installing") }}
        </SButton>
        <SButton
          v-else-if="update.phase === 'downloaded' && update.errorSource !== 'download'"
          type="primary"
          @click="update.install()"
        >
          {{ t("update.install") }}
        </SButton>
        <SButton v-else type="primary" @click="update.startDownload()">
          {{ t("update.retryDownload") }}
        </SButton>
      </template>
      <template v-else>
        <SButton v-if="update.meta" variant="ghost" @click="update.ignore()">
          {{ t("update.ignore") }}
        </SButton>
        <SButton variant="secondary" @click="close">{{ t("update.later") }}</SButton>
        <SButton
          v-if="update.canInstall && update.phase === 'available'"
          type="primary"
          @click="update.startDownload()"
        >
          {{ t("update.download") }}
        </SButton>
        <SButton
          v-else
          type="primary"
          @click="
            update.openDownloadPage();
            close();
          "
        >
          {{ IS_APPX ? t("update.goStore") : t("update.goDownload") }}
        </SButton>
      </template>
    </template>
  </SDialog>

  <!-- 放在更新弹窗之外，避免两个模态互相抢焦点，层级由 SDialog 自增 z-index 保证在上层 -->
  <UpdateMirrorDialog v-model:open="mirrorOpen" />
</template>
