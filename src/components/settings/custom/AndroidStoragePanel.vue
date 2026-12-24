<script setup lang="ts">
import { useCacheStats } from "@/composables/useCacheStats";
import { dialog } from "@/composables/useDialog";
import { toast } from "@/composables/useToast";
import { can } from "@/platform/capabilities";
import { describeStorageDir } from "@/platform/android/core/storage-dir";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const { cacheDir, load, refresh, setCacheDir } = useCacheStats();

/** 下载目录原始值，可能是 SAF 树或 MediaStore 根 */
const downloadDir = ref("");
/** 缓存目录展示路径 */
const cacheDirText = ref("");
/** 下载目录展示路径 */
const downloadDirText = ref("");
/** 正在执行的异步操作，用于禁用按钮防重复点击 */
const pending = ref<"" | "clear" | "cachePick" | "cacheReset" | "downloadPick" | "downloadReset">(
  "",
);
/** 组件是否已卸载，卸载后不再回写展示路径 */
let disposed = false;

/**
 * 把目录转换成用户可读的展示路径
 * @param dir - 原始目录，可能是 SAF 树、MediaStore 根或应用私有路径
 * @returns 展示用路径
 */
const describeDir = async (dir: string): Promise<string> => {
  if (!dir) return "";
  const { displayPath } = await describeStorageDir(dir);
  return displayPath;
};

/**
 * 解析展示路径并在组件存活时回写
 * @param dir - 原始目录
 * @param setter - 接收展示路径的回调
 */
const applyDisplayPath = async (dir: string, setter: (text: string) => void): Promise<void> => {
  const text = await describeDir(dir);
  if (disposed) return;
  setter(text);
};

/**
 * 读取下载目录原始值
 *
 * getDir 未配置时返回系统「音乐」目录的根标识，展示路径交给 watch 统一解析
 */
const loadDownloadDir = async (): Promise<void> => {
  downloadDir.value = await window.api.download.getDir();
};

/**
 * 清理全部文件类缓存
 *
 * 歌词等数据库缓存与本地曲库不受影响，因此只清理文件目录
 */
const clearCache = async (): Promise<void> => {
  if (pending.value) return;
  const confirmed = await dialog.confirm({
    title: t("settings.fileClearAll.confirmTitle"),
    content: t("settings.fileClearAll.confirmDesc"),
    type: "warning",
  });
  if (!confirmed) return;
  pending.value = "clear";
  try {
    await window.api.cache.clearAllByKind("file");
    await refresh();
    toast.success(t("settings.androidStoragePanel.cleared"));
  } finally {
    pending.value = "";
  }
};

/**
 * 更换缓存目录
 *
 * 切换会清掉旧位置的缓存，且新目录必须是空文件夹
 */
const changeCacheDir = async (): Promise<void> => {
  if (pending.value) return;
  const confirmed = await dialog.confirm({
    title: t("settings.cacheDir.switchConfirmTitle"),
    content: t("settings.cacheDir.switchConfirmDesc"),
    type: "warning",
    confirmText: t("settings.cacheDir.switchConfirmOk"),
  });
  if (!confirmed) return;
  pending.value = "cachePick";
  try {
    const result = await window.api.cache.pickDir();
    if (!result.ok) {
      if (result.reason === "notEmpty") toast.error(t("settings.cacheDir.notEmpty"));
      return;
    }
    setCacheDir(result.dir);
    await refresh();
    toast.success(t("settings.cacheDir.changedHint"));
  } finally {
    pending.value = "";
  }
};

/** 缓存目录恢复默认 */
const resetCacheDir = async (): Promise<void> => {
  if (pending.value) return;
  const confirmed = await dialog.confirm({
    title: t("settings.cacheDir.resetConfirmTitle"),
    content: t("settings.cacheDir.resetConfirmDesc"),
    type: "warning",
  });
  if (!confirmed) return;
  pending.value = "cacheReset";
  try {
    setCacheDir(await window.api.cache.resetDir());
    await refresh();
    toast.success(t("settings.cacheDir.changedHint"));
  } finally {
    pending.value = "";
  }
};

/** 更换下载目录，取消时保持当前目录 */
const changeDownloadDir = async (): Promise<void> => {
  if (pending.value) return;
  pending.value = "downloadPick";
  try {
    const result = await window.api.download.pickDir();
    if (result.ok) downloadDir.value = result.dir;
  } finally {
    pending.value = "";
  }
};

/** 下载目录恢复默认 */
const resetDownloadDir = async (): Promise<void> => {
  if (pending.value) return;
  pending.value = "downloadReset";
  try {
    downloadDir.value = await window.api.download.resetDir();
  } finally {
    pending.value = "";
  }
};

watch(
  cacheDir,
  (dir) => {
    void applyDisplayPath(dir, (text) => (cacheDirText.value = text));
  },
  { immediate: true },
);

watch(
  downloadDir,
  (dir) => {
    void applyDisplayPath(dir, (text) => (downloadDirText.value = text));
  },
  { immediate: true },
);

onMounted(() => {
  void load();
  if (can("download")) void loadDownloadDir();
});

onBeforeUnmount(() => {
  disposed = true;
});
</script>

<template>
  <div
    class="flex flex-col gap-3 rounded-xl border border-solid border-outline-variant/15 bg-surface-panel px-4 py-3.5"
  >
    <div class="flex flex-col gap-2">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0 flex-1">
          <div class="text-base">{{ t("settings.cacheDir.label") }}</div>
          <div
            class="mt-0.5 truncate font-mono text-sm text-on-surface-variant/70"
            :title="cacheDirText"
          >
            {{ cacheDirText || "—" }}
          </div>
        </div>
        <SButton
          class="shrink-0"
          variant="secondary"
          :loading="pending === 'clear'"
          :disabled="pending !== ''"
          @click="clearCache"
        >
          {{ t("settings.fileClearAll.button") }}
        </SButton>
      </div>
      <div class="flex gap-2">
        <SButton
          variant="secondary"
          :loading="pending === 'cachePick'"
          :disabled="pending !== ''"
          @click="changeCacheDir"
        >
          {{ t("settings.cacheDir.change") }}
        </SButton>
        <SButton
          variant="secondary"
          :loading="pending === 'cacheReset'"
          :disabled="pending !== ''"
          @click="resetCacheDir"
        >
          {{ t("settings.cacheDir.reset") }}
        </SButton>
      </div>
    </div>

    <div
      v-if="can('download')"
      class="flex flex-col gap-2 border-t border-t-solid border-t-outline-variant/10 pt-3"
    >
      <div class="min-w-0">
        <div class="text-base">{{ t("settings.downloadDir.label") }}</div>
        <div
          class="mt-0.5 truncate font-mono text-sm text-on-surface-variant/70"
          :title="downloadDirText"
        >
          {{ downloadDirText || "—" }}
        </div>
      </div>
      <div class="flex gap-2">
        <SButton
          variant="secondary"
          :loading="pending === 'downloadPick'"
          :disabled="pending !== ''"
          @click="changeDownloadDir"
        >
          {{ t("settings.downloadDir.change") }}
        </SButton>
        <SButton
          variant="secondary"
          :loading="pending === 'downloadReset'"
          :disabled="pending !== ''"
          @click="resetDownloadDir"
        >
          {{ t("settings.cacheDir.reset") }}
        </SButton>
      </div>
    </div>

    <div class="text-xs leading-relaxed text-on-surface-variant/60">
      {{ t("settings.androidStoragePanel.description") }}
    </div>
  </div>
</template>
