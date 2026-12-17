import type { UpdateApi, UpdateEvent, UpdateMeta, UpdateState } from "@shared/types/update";
import type { LatestReleaseDetail } from "@/apis/github";
import { getLatestReleaseDetail, parseLatestReleaseAtom } from "@/apis/github";
import { openExternal } from "@/utils/url";
import { buildMirrorUrls } from "@/utils/update-mirror";
import { compareVersion } from "@/utils/version";
import { httpPlugin } from "../plugins/http";
import { pickApkIndex } from "./apk-select";
import type { NativeUpdateSnapshot } from "./update-native";
import { onUpdateOpenProgress, onUpdateProgress, updatePlugin } from "./update-native";
import { getConfigValue } from "./settings-store";

/** 渲染层订阅者，Android 侧没有主进程事件源，由这里主动推送 */
const listeners = new Set<(event: UpdateEvent) => void>();

/**
 * 读取当前更新通道
 * @returns 配置中的通道，非法值回落到 stable
 */
const readChannel = (): UpdateState["channel"] => {
  const value = getConfigValue("update.channel");
  if (value === "beta" || value === "nightly") return value;
  return "stable";
};

/** 当前快照，Android 侧只在内存中维护，下载状态由原生持久化 */
let state: UpdateState = {
  revision: 0,
  channel: "stable",
  phase: "idle",
  mode: "inApp",
  meta: null,
  percent: 0,
  bytes: 0,
  total: 0,
  error: null,
};

/** 安装包文件名里的版本号，冷启动时用来补出更新信息 */
const FILE_VERSION = /SPlayer-Next-(\d+(?:\.\d+)*)/i;

/** 最近一次检查结果，下载时复用其中的附件列表与发布说明 */
let release: LatestReleaseDetail | null = null;

/** 设备 ABI，只向原生询问一次 */
let abi: Promise<string> | null = null;

/** 原生请求打开进度窗口却还没有订阅者时暂存，等 store 订阅后补发 */
let pendingOpenProgress = false;

/**
 * 生成下一版快照
 * @param patch - 需要覆盖的字段
 * @returns 新快照
 */
const next = (patch: Partial<UpdateState>): UpdateState => {
  state = { ...state, ...patch, revision: state.revision + 1, channel: readChannel() };
  return state;
};

/**
 * 把快照推给渲染层，弹窗与提示由 store 统一决定
 * @param notification - 需要提示的结果类型
 * @param manual - 是否由用户手动触发
 * @param openProgress - 是否要求界面把进度窗口调到前台
 */
const emit = (
  notification?: UpdateEvent["notification"],
  manual = false,
  openProgress = false,
): void => {
  if (listeners.size === 0 && openProgress) {
    pendingOpenProgress = true;
    return;
  }
  const event: UpdateEvent = { state, notification, manual, openProgress };
  for (const listener of listeners) listener(event);
};

/**
 * 提取错误信息文本
 * @param error - 捕获到的异常
 * @returns 可展示的错误文本
 */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * 读取设备 ABI
 * @returns 原生上报的 ABI，读取失败时按通用包处理
 */
const readAbi = (): Promise<string> => {
  abi ??= updatePlugin
    .getAbi()
    .then((result) => result?.abi ?? "universal")
    .catch(() => "universal");
  return abi;
};

/**
 * 从安装包文件名还原版本号
 * @param fileName - 安装包文件名
 * @returns 更新信息，文件名不含版本号时为 null
 */
const metaFromFileName = (fileName: string): UpdateMeta | null => {
  const version = FILE_VERSION.exec(fileName)?.[1];
  if (!version) return null;
  return {
    version,
    releaseNotes: "",
    releaseDate: "",
    size: 0,
    releaseUrl: `${__APP_REPO_URL__}/releases`,
  };
};

/**
 * 读取本次可用的加速地址，未开启加速下载时为空数组
 * @returns 加速地址列表，关闭加速下载时返回空数组，检查与下载都直连 GitHub
 */
const readMirrors = (): string[] => {
  if (getConfigValue("update.useMirror") !== true) return [];
  const value = getConfigValue("update.mirrors");
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
};

/**
 * 通过原生 HTTP 拉取 GitHub Releases Atom 源
 *
 * Atom 源没有匿名 API 的每小时请求次数限制，也不会被 WebView 跨域拦截，
 * 更适合移动网络下检查更新。
 * @returns 最新发布信息，全部候选地址失败时为 null
 */
const fetchReleaseAtom = async (): Promise<LatestReleaseDetail | null> => {
  const atomUrl = `${__APP_REPO_URL__.replace(/\/+$/, "")}/releases.atom`;
  for (const url of buildMirrorUrls(atomUrl, readMirrors(), true)) {
    try {
      const response = await httpPlugin.request({
        url,
        method: "GET",
        headers: { Accept: "application/atom+xml" },
        timeoutMs: 8000,
      });
      if (response.status < 200 || response.status >= 300) continue;
      const detail = parseLatestReleaseAtom(response.body ?? "", __APP_REPO_URL__);
      if (detail) return detail;
    } catch {
      // 当前候选地址失败，继续尝试下一个或回退 API
    }
  }
  return null;
};

/**
 * 获取最新发布信息
 *
 * 优先走不限流的 Atom 源，失败时回退 GitHub REST API；
 * 两条链路都支持已开启的加速镜像。
 * @returns 最新发布信息，全部失败时为 null
 */
const fetchLatestRelease = async (): Promise<LatestReleaseDetail | null> => {
  const atom = await fetchReleaseAtom();
  if (atom) return atom;
  return getLatestReleaseDetail(__APP_REPO_URL__, readMirrors());
};

/** 一次下载所需的全部参数 */
interface DownloadTarget {
  /** 已排好序的候选下载地址，加速地址在前、原始地址兜底 */
  urls: string[];
  /** 安装包文件名 */
  fileName: string;
  /** 安装包字节数 */
  size: number;
}

/**
 * 选出本次下载要用的安装包
 * @param detail - 检查结果
 * @param deviceAbi - 设备 ABI
 * @returns 下载目标，发布页没有匹配安装包时为 null
 */
const resolveTarget = (detail: LatestReleaseDetail, deviceAbi: string): DownloadTarget | null => {
  const index = pickApkIndex(
    detail.assets.map((asset) => asset.name),
    detail.version,
    deviceAbi,
  );
  const asset = index >= 0 ? detail.assets[index] : null;
  if (!asset) return null;
  return {
    urls: buildMirrorUrls(asset.url, readMirrors()),
    fileName: asset.name,
    size: asset.size,
  };
};

/**
 * 把原生下载快照合并进内存快照
 * @param snapshot - 原生下载快照
 * @returns 是否产生了需要推送的变化
 */
const applyNative = (snapshot: NativeUpdateSnapshot): boolean => {
  const phase = snapshot.phase as UpdateState["phase"];
  const meta = phase === "idle" ? null : (state.meta ?? metaFromFileName(snapshot.fileName));
  const percent = Math.min(100, Math.max(0, Math.round(snapshot.percent)));
  const total = snapshot.total || meta?.size || 0;
  const error =
    phase === "error"
      ? { source: "download" as const, message: snapshot.error ?? "下载失败" }
      : null;
  const same =
    phase === state.phase &&
    percent === state.percent &&
    (state.bytes ?? 0) === snapshot.bytes &&
    (state.total ?? 0) === total &&
    Boolean(state.error) === Boolean(error) &&
    state.meta === meta;
  if (same) return false;
  next({ phase, meta, percent, bytes: snapshot.bytes, total, error });
  return true;
};

/**
 * 启动时对齐原生状态
 *
 * 用户可能从下载通知点进应用，也可能上次退出时下载还在跑，
 * 这里把原生快照并入内存并请求界面打开进度窗口
 */
const bootstrap = async (): Promise<void> => {
  const [open, snapshot] = await Promise.all([
    updatePlugin
      .consumeOpenRequest()
      .then((result) => result.open)
      .catch(() => false),
    updatePlugin.getState().catch(() => null),
  ]);
  if (snapshot) applyNative(snapshot);
  if (open && snapshot && snapshot.phase !== "idle") emit(undefined, false, true);
};

onUpdateProgress((snapshot) => {
  const before = state.phase;
  if (!applyNative(snapshot)) return;
  emit(state.phase === "downloaded" && before !== "downloaded" ? "downloaded" : undefined);
});

onUpdateOpenProgress(() => {
  // 用户点了通知，先把原生快照同步过来再要求界面打开进度窗口
  void updatePlugin
    .getState()
    .then((snapshot) => {
      applyNative(snapshot);
      emit(undefined, false, true);
    })
    .catch((error: unknown) => console.warn("[android] 读取更新状态失败", error));
});

/**
 * 创建更新分组实现
 *
 * Android 侧没有主进程，检查更新直接比对 GitHub Releases，下载与安装交给
 * SplayerUpdate 原生插件，渲染层只维护展示用的快照
 * @returns 更新 API
 */
export const createUpdateApi = (): UpdateApi => {
  void bootstrap().catch((error: unknown) => console.warn("[android] 更新状态初始化失败", error));

  return {
    getState: async () => ({ ...state, channel: readChannel() }),
    check: async (manual: boolean) => {
      next({ phase: "checking", percent: 0, bytes: 0, total: 0, error: null });
      emit(undefined, manual);
      const detail = await fetchLatestRelease();
      if (!detail) {
        next({
          phase: "error",
          mode: "inApp",
          meta: null,
          error: { source: "check", message: "GitHub 请求失败" },
        });
        emit("error", manual);
        return state;
      }
      if (compareVersion(detail.version, __APP_VERSION__) <= 0) {
        next({ phase: "upToDate", mode: "inApp", meta: null, error: null });
        emit("upToDate", manual);
        return state;
      }
      release = detail;
      next({
        phase: "available",
        mode: "inApp",
        error: null,
        meta: {
          version: detail.version,
          releaseNotes: detail.notes,
          releaseDate: detail.publishedAt,
          size: resolveTarget(detail, await readAbi())?.size ?? 0,
          releaseUrl: detail.url,
          htmlUrl: detail.url,
        },
      });
      emit("available", manual);
      return state;
    },
    download: async (): Promise<UpdateState> => {
      const detail = release ?? (await fetchLatestRelease());
      if (!detail) {
        next({
          phase: "error",
          error: { source: "download", message: "没有可用的版本信息" },
        });
        emit("error");
        return state;
      }
      release = detail;
      const target = resolveTarget(detail, await readAbi());
      if (!target) {
        next({
          phase: "error",
          error: { source: "download", message: "发布页没有匹配当前设备的安装包" },
        });
        emit("error");
        return state;
      }
      next({ phase: "downloading", percent: 0, bytes: 0, total: target.size, error: null });
      emit();
      try {
        await updatePlugin.startDownload({
          urls: target.urls,
          fileName: target.fileName,
          expectedSize: target.size,
        });
      } catch (error) {
        next({ phase: "error", error: { source: "download", message: messageOf(error) } });
        emit("error");
      }
      return state;
    },
    install: async (): Promise<UpdateState> => {
      try {
        const result = await updatePlugin.install();
        if (!result.ok) {
          next({
            phase: "downloaded",
            error: { source: "install", message: result.error ?? "安装失败" },
          });
          emit();
          return state;
        }
        next({ phase: "installing", error: null });
        emit();
      } catch (error) {
        next({
          phase: "downloaded",
          error: { source: "install", message: messageOf(error) },
        });
        emit();
      }
      return state;
    },
    openDownloadPage: async () =>
      openExternal(state.meta?.releaseUrl ?? `${__APP_REPO_URL__}/releases`),
    onEvent: (callback) => {
      listeners.add(callback);
      if (pendingOpenProgress) {
        pendingOpenProgress = false;
        callback({ state: { ...state }, openProgress: true });
      }
      return () => listeners.delete(callback);
    },
  };
};
