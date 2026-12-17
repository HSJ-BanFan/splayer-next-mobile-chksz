import type { UpdateEvent, UpdateState } from "@shared/types/update";
import { toast } from "@/composables/useToast";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settings";

const { t } = i18n.global;

/** 需要进度窗口承载的阶段，下载失败也留在窗口里就地重试 */
const PROGRESS_PHASES: UpdateState["phase"][] = ["downloading", "downloaded", "installing"];

/** 应用回到前台时静默检查更新的最小间隔，避免频繁请求 */
const RESUME_CHECK_INTERVAL_MS = 10 * 60 * 1000;

export const useUpdateStore = defineStore("update", () => {
  const settings = useSettingsStore();
  const snapshot = shallowRef<UpdateState | null>(null);
  /** 版本介绍弹窗，记录用户主动查看的意图 */
  const dialogOpen = ref(false);
  /** 进度窗口，与版本介绍弹窗分离，关闭后仍在后台下载 */
  const progressOpen = ref(false);
  const phase = computed(() => snapshot.value?.phase ?? "idle");
  const meta = computed(() => snapshot.value?.meta ?? null);
  const percent = computed(() => snapshot.value?.percent ?? 0);
  const bytes = computed(() => snapshot.value?.bytes ?? 0);
  const total = computed(() => snapshot.value?.total || meta.value?.size || 0);
  const mode = computed(() => snapshot.value?.mode ?? "inApp");
  const canInstall = computed(() => mode.value === "inApp");
  const errorSource = computed(() => snapshot.value?.error?.source);
  const errorMessage = computed(() => snapshot.value?.error?.message ?? "");
  const hasUpdate = computed(() => meta.value !== null);
  /** 弹窗是否可见，两个窗口共用一个 SDialog */
  const visible = computed(() => dialogOpen.value || progressOpen.value);
  /** 有进行中或待安装的下载时，标题栏显示下载图标 */
  const downloadIconVisible = computed(
    () =>
      PROGRESS_PHASES.includes(phase.value) ||
      (phase.value === "error" && errorSource.value === "download"),
  );
  /** 用户点过「忽略」的版本，仅静默检查跳过，手动检查照常提示 */
  const ignoredVersion = computed(() => settings.system.update.ignoredVersion);
  let lastNotification = -1;
  let lastCheckAt = Date.now();
  let checking = false;

  /**
   * 忽略迟到的拉取结果，原生快照是唯一状态来源
   * @param next - 拉取响应或事件携带的完整快照
   */
  const applyState = (next: UpdateState): void => {
    if (snapshot.value && next.revision < snapshot.value.revision) return;
    snapshot.value = next;
    if (!next.meta) {
      dialogOpen.value = false;
      progressOpen.value = false;
    }
  };

  /**
   * 同步状态并按版本去重提示，避免响应和事件交错时重复通知
   * @param event - 原生侧发布的状态和提示信息
   */
  const handleEvent = (event: UpdateEvent): void => {
    if (snapshot.value && event.state.revision < snapshot.value.revision) return;
    applyState(event.state);
    if (event.openProgress) progressOpen.value = true;
    // 忽略过的版本不打扰，但用户主动检查时必须照常弹窗
    if (event.notification === "available" && !event.manual) {
      if (event.state.meta?.version === ignoredVersion.value) return;
    }
    if (event.state.revision <= lastNotification || !event.notification) return;
    lastNotification = event.state.revision;
    if (event.notification === "available") {
      dialogOpen.value = true;
      progressOpen.value = false;
    }
    if (event.notification === "downloaded" && !visible.value)
      toast.success(t("update.readyToast"));
    if (event.notification === "upToDate" && event.manual) toast.success(t("update.upToDate"));
    if (event.notification === "error" && event.manual) toast.error(t("update.failed"));
  };

  /**
   * 静默检查更新
   *
   * 仅在开启自动检查、没有检查/下载任务时执行；失败不打扰用户。
   */
  const silentCheck = async (): Promise<void> => {
    if (checking || !settings.system.update.autoCheck) return;
    if (mode.value === "store" || downloadIconVisible.value || phase.value === "checking") return;
    checking = true;
    lastCheckAt = Date.now();
    try {
      applyState(await window.api.update.check(false));
    } catch (error) {
      console.warn("[update] 自动检查更新失败", error);
    } finally {
      checking = false;
    }
  };

  const unsubscribe = window.api.update.onEvent(handleEvent);
  onScopeDispose(unsubscribe);
  void window.api.update
    .getState()
    .then(async (state) => {
      applyState(state);
      // 上次退出时下载还在跑或已下载完，直接回到进度窗口
      if (downloadIconVisible.value) {
        progressOpen.value = true;
        return;
      }
      // 忽略记录与自动检查开关存在后端配置里，静默检查前先确保配置已加载
      await settings.ensureSystemLoaded();
      if (phase.value === "idle" && mode.value !== "store") await silentCheck();
    })
    .catch(console.warn);

  /** 应用回到前台时节流地静默检查一次，避免长时间驻留后台错过新版本 */
  const checkOnResume = (): void => {
    if (document.visibilityState !== "visible") return;
    if (Date.now() - lastCheckAt < RESUME_CHECK_INTERVAL_MS) return;
    void silentCheck();
  };

  /** 打开进度窗口，下载中与待安装时复用同一个窗口 */
  const openProgress = (): void => {
    progressOpen.value = true;
  };
  /** 关闭进度窗口，下载任务在后台继续 */
  const closeProgress = (): void => {
    progressOpen.value = false;
  };
  /** 关闭弹窗，仍在进行的下载不受影响 */
  const closeDialog = (): void => {
    closeProgress();
    dialogOpen.value = false;
  };
  /** 检查入口统一处理已有更新和商店安装形式。 */
  const checkManually = (): void => {
    if (mode.value === "store") {
      void window.api.update.openDownloadPage();
    } else if (downloadIconVisible.value) {
      openProgress();
    } else if (hasUpdate.value && errorSource.value !== "download") {
      dialogOpen.value = true;
    } else {
      lastCheckAt = Date.now();
      void window.api.update
        .check(true)
        .then(applyState)
        .catch(() => toast.error(t("update.failed")));
    }
  };
  /** 从下载按钮进入进度窗口，下载状态仍以原生回推为准 */
  const startDownload = (): void => {
    progressOpen.value = true;
    void window.api.update
      .download()
      .then((state) => {
        applyState(state);
        // 原生没有接下这次下载时不要留一个空进度窗口
        if (!downloadIconVisible.value) progressOpen.value = false;
      })
      .catch(() => {
        progressOpen.value = false;
        toast.error(t("update.failed"));
      });
  };
  /** 安装失败保留有效包，原生侧仍停在已下载，可再次点击安装 */
  const install = (): void => {
    void window.api.update
      .install()
      .then(applyState)
      .catch(() => toast.error(t("update.failed")));
  };
  const openDownloadPage = (): void => void window.api.update.openDownloadPage();
  /**
   * 忽略当前版本，之后静默检查不再提示
   *
   * 记录写入后端配置常驻，手动检查仍会弹窗，发布新版本后自然失效
   */
  const ignore = (): void => {
    const version = meta.value?.version;
    if (version) void settings.setSystem("update.ignoredVersion", version);
    closeDialog();
  };
  const openDialog = (): void => {
    dialogOpen.value = true;
  };

  return {
    phase,
    meta,
    percent,
    bytes,
    total,
    mode,
    canInstall,
    errorSource,
    errorMessage,
    dialogOpen,
    progressOpen,
    visible,
    downloadIconVisible,
    hasUpdate,
    checkManually,
    checkOnResume,
    startDownload,
    install,
    openDownloadPage,
    ignore,
    openDialog,
    openProgress,
    closeProgress,
    closeDialog,
  };
});
