import type { UpdateApi, UpdateEvent, UpdateMeta, UpdateState } from "@shared/types/update";
import type { LatestReleaseDetail } from "@/apis/github";
import {
  applySha256Sums,
  getLatestReleaseDetail,
  normalizeDigest,
  parseLatestReleaseAtom,
  parseSha256Sums,
} from "@/apis/github";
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
        useCookies: false,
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

/**
 * 拉取同版本的 SHA256SUMS.txt 校验和清单
 *
 * Atom 源不携带文件摘要，部分旧接口也不一定返回 digest；通过同版本发布的
 * SHA256SUMS.txt 补齐每个安装包对应的 64 位 SHA-256 摘要，保证下载与安装链始终强校验。
 * @param version - 目标版本号（不含 v 前缀）
 * @returns 文件名到 `sha256:<64hex>` 的映射，全部候选地址失败时为空对象
 */
const fetchSha256Sums = async (version: string): Promise<Record<string, string>> => {
  const tag = version.startsWith("v") || version.startsWith("V") ? version : `v${version}`;
  const sumsUrl = `${__APP_REPO_URL__.replace(/\/+$/, "")}/releases/download/${encodeURIComponent(tag)}/SHA256SUMS.txt`;
  for (const url of buildMirrorUrls(sumsUrl, readMirrors(), true)) {
    try {
      const response = await httpPlugin.request({
        url,
        method: "GET",
        headers: { Accept: "text/plain" },
        timeoutMs: 8000,
        useCookies: false,
      });
      if (response.status < 200 || response.status >= 300) continue;
      const sums = parseSha256Sums(response.body ?? "");
      if (Object.keys(sums).length > 0) return sums;
    } catch {
      // 当前候选地址失败，继续尝试下一个
    }
  }
  return {};
};

/**
 * 为目标架构安装包补齐 SHA-256 摘要
 * @param detail - 发布信息
 * @param deviceAbi - 设备 ABI
 * @returns 已尝试补齐摘要的发布信息
 */
const ensureTargetDigest = async (
  detail: LatestReleaseDetail,
  deviceAbi: string,
): Promise<LatestReleaseDetail> => {
  const index = pickApkIndex(
    detail.assets.map((asset) => asset.name),
    detail.version,
    deviceAbi,
  );
  const asset = index >= 0 ? detail.assets[index] : null;
  if (!asset || normalizeDigest(asset.digest)) return detail;
  const sums = await fetchSha256Sums(detail.version);
  if (Object.keys(sums).length === 0) return detail;
  return { ...detail, assets: applySha256Sums(detail.assets, sums) };
};

/** 一次下载所需的全部参数 */
interface DownloadTarget {
  /** 已排好序的候选下载地址，加速地址在前、原始地址兜底 */
  urls: string[];
  /** 安装包文件名 */
  fileName: string;
  /** 安装包字节数，Atom 源未知时为 0 */
  size: number;
  /** 发布附件给出的 SHA-256，64 位小写十六进制 */
  sha256: string;
}

/** 解析下载目标的返回值，失败时带明确原因 */
interface TargetResolution {
  /** 校验了大小、摘要与 HTTPS 地址后的下载目标 */
  target: DownloadTarget | null;
  /** 元数据不符合完整性要求时的可读原因 */
  error: string | null;
}

/**
 * 读取目标安装包的大小用于展示
 * @param detail - 检查结果
 * @param deviceAbi - 设备 ABI
 * @returns 目标安装包字节数，未匹配时为 0
 */
const previewTargetSize = (detail: LatestReleaseDetail, deviceAbi: string): number => {
  const index = pickApkIndex(
    detail.assets.map((asset) => asset.name),
    detail.version,
    deviceAbi,
  );
  const size = index >= 0 ? detail.assets[index]?.size : 0;
  return typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? size : 0;
};

/**
 * 选出本次下载要用的安装包
 * @param detail - 检查结果
 * @param deviceAbi - 设备 ABI
 * @returns 下载目标；缺少匹配包、合法大小、SHA-256 或 HTTPS 地址时给出原因
 */
const resolveTarget = (detail: LatestReleaseDetail, deviceAbi: string): TargetResolution => {
  const index = pickApkIndex(
    detail.assets.map((asset) => asset.name),
    detail.version,
    deviceAbi,
  );
  const asset = index >= 0 ? detail.assets[index] : null;
  if (!asset) return { target: null, error: "发布页没有匹配当前设备的安装包" };
  if (!Number.isSafeInteger(asset.size) || asset.size < 0) {
    return { target: null, error: "发布安装包缺少有效的文件大小，已拒绝下载" };
  }
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest);
  if (!digest) {
    return { target: null, error: "发布安装包缺少有效的 SHA-256 摘要，已拒绝下载" };
  }
  const urls = buildMirrorUrls(asset.url, readMirrors());
  if (urls.length === 0) {
    return { target: null, error: "下载地址不是安全的 HTTPS 地址，已拒绝下载" };
  }
  return {
    target: {
      urls,
      fileName: asset.name,
      size: asset.size,
      sha256: digest[1].toLowerCase(),
    },
    error: null,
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
          size: previewTargetSize(detail, await readAbi()),
          releaseUrl: detail.url,
          htmlUrl: detail.url,
        },
      });
      emit("available", manual);
      return state;
    },
    download: async (): Promise<UpdateState> => {
      const rawDetail = release ?? (await fetchLatestRelease());
      if (!rawDetail) {
        next({
          phase: "error",
          error: { source: "download", message: "没有可用的版本信息" },
        });
        emit("error");
        return state;
      }
      const deviceAbi = await readAbi();
      const detail = await ensureTargetDigest(rawDetail, deviceAbi);
      release = detail;
      const { target, error } = resolveTarget(detail, deviceAbi);
      if (!target) {
        next({
          phase: "error",
          error: { source: "download", message: error ?? "下载参数不完整，已拒绝下载" },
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
          sha256: target.sha256,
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
