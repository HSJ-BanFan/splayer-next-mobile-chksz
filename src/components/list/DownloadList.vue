<script setup lang="ts">
import type { DownloadTask, DownloadStatus } from "@shared/types/download";
import { ErrorCode } from "@shared/types/errors";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useDownloadStore } from "@/stores/download";
import { useDownload } from "@/composables/useDownload";
import { dialog } from "@/composables/useDialog";
import { platform } from "@/platform/capabilities";
import {
  buildDownloadQueue,
  resolveDownloadTarget,
} from "@/platform/android/adapters/downloadsApi";
import { openStorageTarget } from "@/platform/android/core/storage-dir";
import { isLosslessQuality, getQualityLabel } from "@/utils/quality";
import { formatTime } from "@/utils/time";
import { handleError } from "@/utils/errors";
import { formatFileSize } from "@/utils/format";
import { resolveTrackCover } from "@shared/utils/track";
import * as player from "@/core/player";
import IconLucideLoaderCircle from "~icons/lucide/loader-circle";
import IconLucideDownload from "~icons/lucide/download";
import IconLucidePlay from "~icons/lucide/play";
import IconLucidePause from "~icons/lucide/pause";
import IconLucideMusic from "~icons/lucide/music";
import IconLucideX from "~icons/lucide/x";
import IconLucideRotateCcw from "~icons/lucide/rotate-ccw";
import IconLucideTrash2 from "~icons/lucide/trash-2";
import IconLucideTriangleAlert from "~icons/lucide/triangle-alert";
import IconLucideFolderOpen from "~icons/lucide/folder-open";

const props = defineProps<{
  /** 当前 tab 已过滤好的下载任务 */
  tasks: DownloadTask[];
}>();

const { t } = useI18n();
const media = useMediaStore();
const status = useStatusStore();
const downloadStore = useDownloadStore();
const { retry } = useDownload();

const STATUS_KEY: Record<DownloadStatus, string> = {
  queued: "download.status.queued",
  downloading: "download.status.downloading",
  done: "download.status.done",
  failed: "download.status.failed",
  canceled: "download.status.canceled",
  interrupted: "download.status.interrupted",
};

const isError = (taskStatus: DownloadStatus): boolean =>
  taskStatus === "failed" || taskStatus === "canceled" || taskStatus === "interrupted";

/** 已完成且文件就绪（可播放） */
const isDone = (task: DownloadTask): boolean => task.status === "done" && !!task.filePath;

const percent = (task: DownloadTask): number =>
  task.total > 0 ? Math.min(100, Math.round((task.received / task.total) * 100)) : 0;

const artistText = (task: DownloadTask): string =>
  task.track.artists.map((artist) => artist.name).join(" / ");

/** 文件大小文本（已知字节才显示） */
const sizeText = (task: DownloadTask): string => {
  const bytes = task.total || task.received;
  return bytes > 0 ? formatFileSize(bytes) : "";
};

/** 可播放队列（已完成且有文件） */
const playableTasks = computed(() => props.tasks.filter(isDone));

/** 当前播放的是否为该任务 */
const isPlaying = (task: DownloadTask): boolean =>
  isDone(task) && media.track?.id === task.filePath;

/** 在可播放队列中定位并播放 */
const playTask = async (task: DownloadTask): Promise<void> => {
  if (!isDone(task)) return;
  const queue = await buildDownloadQueue(playableTasks.value);
  const index = queue.tasks.findIndex((item) => item.taskId === task.taskId);
  if (index < 0) {
    handleError(ErrorCode.FILE_NOT_FOUND);
    return;
  }
  void player.playFrom(queue.tracks, { startIndex: index });
};

/** 序号位点击：正在播放则切换，否则播放 */
const onIndexClick = (task: DownloadTask): void => {
  if (!isDone(task)) return;
  if (isPlaying(task)) player.togglePlay();
  else void playTask(task);
};

const rowClass = (task: DownloadTask): string => {
  if (isPlaying(task)) return "bg-primary/16 border-primary/40";
  const base = "bg-surface-panel border-primary/12";
  if (isDone(task)) {
    return `${base} cursor-pointer hover:border-primary/30 hover:bg-on-surface/8 active:bg-on-surface/12`;
  }
  return base;
};

/** 在文件管理器中定位下载的文件，外部目录条目只能按 content 地址交给系统应用打开 */
const openFolder = async (task: DownloadTask): Promise<void> => {
  if (!task.filePath) return;
  const target = await resolveDownloadTarget(task.filePath);
  if (!target) return;
  if (target.startsWith("content://")) void openStorageTarget(target);
  else void window.api.system.showInExplorer(target);
};

/** 二次确认后删除已下载的本地文件并移除记录 */
const confirmDelete = async (task: DownloadTask): Promise<void> => {
  const confirmed = await dialog.confirm({
    title: t("download.deleteConfirmTitle"),
    content: t("download.deleteConfirmContent"),
    type: "warning",
  });
  if (confirmed) downloadStore.remove(task.taskId);
};

/** 播放全部已完成（供下载页顶栏调用） */
const playAll = async (): Promise<void> => {
  if (playableTasks.value.length === 0) return;
  const queue = await buildDownloadQueue(playableTasks.value);
  if (queue.tracks.length === 0) {
    handleError(ErrorCode.FILE_NOT_FOUND);
    return;
  }
  void player.playFrom(queue.tracks);
};

defineExpose({ playAll });
</script>

<template>
  <SVirtualList
    :items="tasks"
    :item-height="88"
    :get-item-key="(task: DownloadTask) => task.taskId"
    item-fixed
    height="100%"
    :padding-bottom="80"
  >
    <!-- 固定表头 -->
    <template #header>
      <div class="pr-1.5">
        <div
          class="flex items-center gap-3 pl-3 pr-6 mx-3 h-10 border-2 border-solid border-transparent text-sm text-on-surface-variant/60 lt-compact:gap-2 lt-compact:pl-2 lt-compact:pr-2 lt-compact:mx-1"
        >
          <div class="w-8 shrink-0 flex items-center justify-center lt-compact:w-6">
            <span>#</span>
          </div>
          <div class="flex-1 min-w-0 px-1.5 lt-compact:px-1">{{ t("songList.title") }}</div>
          <div class="w-32 shrink-0 whitespace-nowrap lt-compact:w-14">
            {{ t("download.colStatus") }}
          </div>
          <div class="w-20 shrink-0 text-center whitespace-nowrap lt-compact:hidden">
            {{ t("download.colSize") }}
          </div>
          <div class="w-16 shrink-0 text-center whitespace-nowrap lt-compact:hidden">
            {{ t("songList.duration") }}
          </div>
          <div class="w-20 shrink-0 text-center whitespace-nowrap lt-compact:w-18">
            {{ t("songList.actions") }}
          </div>
        </div>
      </div>
    </template>
    <!-- 列表项 -->
    <template #default="{ item, index }: { item: DownloadTask; index: number }">
      <div class="px-3 pb-3 lt-compact:px-1">
        <div
          class="group flex items-center gap-3 pl-3 pr-6 h-19 rounded-xl border-2 border-solid transition-[background-color,border-color] duration-200 lt-compact:gap-2 lt-compact:pl-2 lt-compact:pr-2"
          :class="rowClass(item)"
          @dblclick="isDone(item) ? playTask(item) : undefined"
        >
          <!-- 序号 / 状态图标 -->
          <div
            class="w-8 shrink-0 flex items-center justify-center relative lt-compact:w-6"
            :class="isPlaying(item) ? 'text-primary' : 'text-on-surface-variant'"
            @click.stop="onIndexClick(item)"
          >
            <template v-if="isDone(item)">
              <span
                v-if="!isPlaying(item)"
                class="text-sm font-bold tabular-nums group-hover:opacity-0 transition-opacity duration-300"
              >
                {{ index + 1 }}
              </span>
              <IconLucideMusic
                v-else
                class="size-5 group-hover:opacity-0 transition-opacity duration-300"
              />
              <div
                class="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-[opacity,transform] duration-300 group-hover:scale-100 scale-80 cursor-pointer"
              >
                <IconLucidePause v-if="isPlaying(item) && status.isPlaying" class="size-5" />
                <IconLucidePlay v-else class="size-5" />
              </div>
            </template>
            <template v-else>
              <IconLucideLoaderCircle
                v-if="item.status === 'downloading'"
                class="size-4 animate-spin"
              />
              <IconLucideDownload v-else class="size-4" />
            </template>
          </div>
          <!-- 信息 -->
          <div class="flex-1 min-w-0 flex items-center gap-3 lt-compact:gap-2">
            <SImg
              :src="resolveTrackCover(item.track)"
              class="size-12 rounded-lg shrink-0 lt-compact:size-10"
            />
            <div class="flex-1 min-w-0">
              <div class="flex items-start gap-1.5 min-w-0">
                <span
                  class="flex-1 min-w-0 text-base font-medium leading-tight line-clamp-2 break-words lt-compact:text-sm"
                  :class="isPlaying(item) ? 'text-primary' : ''"
                >
                  {{ item.track.title }}
                </span>
                <IconLucideTriangleAlert
                  v-if="item.tagWarning"
                  class="size-3.5 shrink-0 mt-0.5 text-amber-500"
                  :title="t('download.tagWarning')"
                />
              </div>
              <div
                class="text-sm mt-1 flex min-w-0 items-center gap-1 lt-compact:text-xs"
                :class="isPlaying(item) ? 'text-primary/70' : 'text-on-surface-variant'"
              >
                <STag
                  v-if="item.track.quality"
                  :type="isLosslessQuality(item.track.quality) ? 'warning' : 'default'"
                  variant="outline"
                  size="tiny"
                  class="shrink-0"
                >
                  {{ getQualityLabel(item.track.quality) }}
                </STag>
                <span class="truncate min-w-0">{{ artistText(item) }}</span>
              </div>
            </div>
          </div>
          <!-- 进度 / 状态 -->
          <div class="w-32 shrink-0 lt-compact:w-14">
            <div v-if="item.status === 'downloading'" class="flex flex-col gap-1.5">
              <div
                class="h-1.5 w-full rounded-full bg-on-surface/10 overflow-hidden lt-compact:h-2.5"
              >
                <div
                  class="h-full rounded-full bg-primary transition-[width] duration-200"
                  :style="{ width: `${percent(item)}%` }"
                />
              </div>
              <span class="text-xs text-on-surface-variant/60 tabular-nums text-left">
                {{ percent(item) }}%
              </span>
            </div>
            <span v-else class="text-sm text-on-surface-variant/60 lt-compact:text-xs">
              {{ t(STATUS_KEY[item.status]) }}
            </span>
          </div>
          <!-- 大小 -->
          <div
            class="w-20 shrink-0 text-center text-sm tabular-nums text-on-surface-variant lt-compact:hidden"
          >
            {{ sizeText(item) || "—" }}
          </div>
          <!-- 时长 -->
          <div
            class="w-16 shrink-0 text-center text-sm tabular-nums lt-compact:hidden"
            :class="isPlaying(item) ? 'text-primary/60' : 'text-on-surface-variant'"
          >
            {{ item.track.duration ? formatTime(item.track.duration) : "—" }}
          </div>
          <!-- 操作 -->
          <div
            class="w-20 shrink-0 flex items-center justify-center gap-1 lt-compact:w-18"
            @click.stop
          >
            <SButton
              v-if="item.status === 'queued' || item.status === 'downloading'"
              variant="ghost"
              circle
              size="small"
              :title="t('download.cancel')"
              @click="downloadStore.cancel(item.taskId)"
            >
              <template #icon><IconLucideX /></template>
            </SButton>
            <template v-else-if="isError(item.status)">
              <SButton
                variant="ghost"
                circle
                size="small"
                :title="t('download.retry')"
                @click="retry(item)"
              >
                <template #icon><IconLucideRotateCcw /></template>
              </SButton>
              <SButton
                variant="ghost"
                circle
                size="small"
                :title="t('download.remove')"
                @click="downloadStore.remove(item.taskId)"
              >
                <template #icon><IconLucideTrash2 /></template>
              </SButton>
            </template>
            <template v-else-if="isDone(item)">
              <SButton
                v-if="platform === 'desktop'"
                variant="ghost"
                circle
                size="small"
                :title="t('download.openFolder')"
                @click="openFolder(item)"
              >
                <template #icon><IconLucideFolderOpen /></template>
              </SButton>
              <SButton
                variant="ghost"
                circle
                size="small"
                :title="t('download.deleteFile')"
                @click="confirmDelete(item)"
              >
                <template #icon><IconLucideTrash2 /></template>
              </SButton>
            </template>
          </div>
        </div>
      </div>
    </template>
  </SVirtualList>
</template>
