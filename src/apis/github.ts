/**
 * GitHub 仓库相关接口
 */

import { buildMirrorUrls } from "@/utils/update-mirror";
import { compareVersion } from "@/utils/version";

/** 贡献者信息 */
export interface Contributor {
  /** 用户名 */
  login: string;
  /** 主页地址 */
  htmlUrl: string;
  /** 头像地址 */
  avatar: string;
}

/**
 * 从仓库地址解析 GitHub 的 owner/name 标识
 * @param repoUrl - 仓库地址
 * @returns API 路径使用的标识，无法解析时为空串
 */
const toRepoSlug = (repoUrl: string): string =>
  /github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(repoUrl)?.slice(1).join("/") ?? "";

/** 仓库标识：贡献者取自当前构建注入的发布仓库，解析失败时回落到本仓库 */
const repoSlug = toRepoSlug(__APP_REPO_URL__) || "HSJ-BanFan/splayer-next-mobile-chksz";

/** 检查更新的超时时间，移动网络下 GitHub 可能长时间不响应 */
const CONNECT_TIMEOUT_MS = 8000;

/** 最新发布版本 */
export interface LatestRelease {
  /** 去掉 v 前缀的版本号 */
  version: string;
  /** 发布页地址，供用户查看更新说明 */
  url: string;
}

/** 发布附件，应用内更新只关心安装包 */
export interface ReleaseAsset {
  /** 文件名，如 SPlayer-Next-1.2.2-arm64-v8a.apk */
  name: string;
  /** 下载地址 */
  url: string;
  /** 字节大小，未知为 0 */
  size: number;
}

/** 最新发布的完整信息，用于应用内更新弹窗 */
export interface LatestReleaseDetail extends LatestRelease {
  /** 发布说明，Markdown 原文 */
  notes: string;
  /** 发布时间，ISO 字符串 */
  publishedAt: string;
  /** 发布附件列表，按接口返回顺序 */
  assets: ReleaseAsset[];
}

/** 发布响应中会用到的字段 */
interface ReleasePayload {
  /** 标签名，带 v 前缀 */
  tag_name?: string;
  /** 发布页地址 */
  html_url?: string;
  /** 发布说明，Markdown 原文 */
  body?: string;
  /** 发布时间 */
  published_at?: string;
  /** 附件列表，安装包从这里取 */
  assets?: { name?: string; browser_download_url?: string; size?: number }[];
}

/**
 * 过滤出带文件名的有效附件
 * @param payload - 发布响应
 * @returns 归一化后的附件列表
 */
const toAssets = (payload: ReleasePayload): ReleaseAsset[] =>
  (payload.assets ?? []).flatMap((asset) =>
    asset.name && asset.browser_download_url
      ? [{ name: asset.name, url: asset.browser_download_url, size: asset.size ?? 0 }]
      : [],
  );

/**
 * 请求 GitHub 发布接口
 * @param url - 接口地址
 * @returns 解析后的响应体，网络失败或响应非 2xx 时为 null
 */
const requestRelease = async <T>(url: string): Promise<T | null> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * 依次尝试候选地址请求接口
 * @param url - 原始接口地址
 * @param mirrors - 加速地址前缀，顺序即优先级
 * @param directFirst - 原始地址是否优先
 * @returns 首个成功的响应体，全部失败时为 null
 */
const requestWithMirrors = async <T>(
  url: string,
  mirrors: string[],
  directFirst: boolean,
): Promise<T | null> => {
  for (const candidate of buildMirrorUrls(url, mirrors, directFirst)) {
    const data = await requestRelease<T>(candidate);
    if (data) return data;
  }
  return null;
};

/**
 * 把发布响应转换为版本信息
 * @param release - 发布响应
 * @param fallbackUrl - 缺少发布页地址时的兜底地址
 * @returns 版本信息，没有标签名时为 null
 */
const toLatestRelease = (release: ReleasePayload, fallbackUrl: string): LatestRelease | null => {
  const version = (release.tag_name ?? "").replace(/^v/i, "");
  return version ? { version, url: release.html_url ?? fallbackUrl } : null;
};

/**
 * 获取仓库贡献者列表
 * @returns 贡献者数组
 */
export const getContributors = async (): Promise<Contributor[]> => {
  const res = await fetch(
    `https://api.github.com/repos/${repoSlug}/contributors?per_page=100&anon=true`,
  );
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) return [];
  return data
    .filter((item) => item.type !== "Bot" && item.login !== "type-bot")
    .map((item) => ({
      login: item.login ?? item.name ?? "anonymous",
      htmlUrl: item.html_url ?? "",
      avatar: item.avatar_url ?? "",
    }));
};

/**
 * 取仓库最新的发布原始响应
 *
 * 正式版在本仓库以草稿创建，`releases/latest` 取不到时退到发布列表按版本号挑最高
 * @param slug - owner/name 标识
 * @param mirrors - 加速地址前缀，顺序即优先级
 * @param directFirst - 原始地址是否优先
 * @returns 最新发布响应，网络失败或没有发布时为 null
 */
const pickLatestRelease = async (
  slug: string,
  mirrors: string[],
  directFirst: boolean,
): Promise<ReleasePayload | null> => {
  const latest = await requestWithMirrors<ReleasePayload>(
    `https://api.github.com/repos/${slug}/releases/latest`,
    mirrors,
    directFirst,
  );
  if (latest?.tag_name) return latest;
  const list = await requestWithMirrors<ReleasePayload[]>(
    `https://api.github.com/repos/${slug}/releases?per_page=20`,
    mirrors,
    directFirst,
  );
  if (!Array.isArray(list)) return null;
  let best: ReleasePayload | null = null;
  for (const item of list) {
    if (!item.tag_name) continue;
    if (!best || compareVersion(toVersion(item), toVersion(best)) > 0) best = item;
  }
  return best;
};

/**
 * 去掉标签名的 v 前缀
 * @param payload - 发布响应
 * @returns 纯版本号
 */
const toVersion = (payload: ReleasePayload): string => (payload.tag_name ?? "").replace(/^v/i, "");

/**
 * 获取仓库最新的发布版本
 *
 * Android 没有主进程更新服务，只能直接比对 GitHub Releases
 * @param repoUrl - 仓库地址
 * @returns 最新版本信息，网络失败或没有发布时为 null
 */
export const getLatestRelease = async (repoUrl: string): Promise<LatestRelease | null> => {
  const slug = toRepoSlug(repoUrl);
  if (!slug) return null;
  const payload = await pickLatestRelease(slug, [], true);
  return payload ? toLatestRelease(payload, `${repoUrl}/releases`) : null;
};

/**
 * 获取最新发布的完整信息，供更新弹窗展示更新说明与日期
 *
 * 直连 api.github.com 失败时按加速地址重试，保证国内也能检查更新
 * @param repoUrl - 仓库地址
 * @param mirrors - 加速地址前缀，顺序即优先级
 * @returns 最新版本、发布页、更新说明、发布时间与附件列表，失败时为 null
 */
export const getLatestReleaseDetail = async (
  repoUrl: string,
  mirrors: string[] = [],
): Promise<LatestReleaseDetail | null> => {
  const slug = toRepoSlug(repoUrl);
  if (!slug) return null;
  const payload = await pickLatestRelease(slug, mirrors, true);
  if (!payload) return null;
  const release = toLatestRelease(payload, `${repoUrl}/releases`);
  if (!release) return null;
  return {
    ...release,
    notes: payload.body ?? "",
    publishedAt: payload.published_at ?? "",
    assets: toAssets(payload),
  };
};
