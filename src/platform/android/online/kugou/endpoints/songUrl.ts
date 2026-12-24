/**
 * 酷狗取址
 *
 * 与桌面版一致：同一 hash 从偏好档位向下逐档请求 /v5/url，
 * 首个返回非空且非 mp4 的直链即采用；全部落空时把上游错误码原样带给渲染层
 */

import type { PlatformModule } from "../../http";
import { kgGatewayRequest } from "../request";
import { signKey } from "../crypto";

/** 音质档位，从低到高排序，降级链依赖这个顺序 */
const QUALITY_LEVELS = ["128", "320", "flac", "high"] as const;

/** 档位字面量 */
type KgQuality = (typeof QUALITY_LEVELS)[number];

/** 渲染层音质到酷狗档位的映射 */
const QUALITY_MAP: Record<string, KgQuality> = {
  "hi-res": "high",
  lossless: "flac",
  hq: "320",
  sq: "128",
  lq: "128",
};

/**
 * 取响应里的直链，主地址与备份地址都可能为空、单值或数组
 * @param response - /v5/url 响应体
 * @returns 可用的 http 直链列表
 */
const extractUrls = (response: Record<string, unknown>): string[] =>
  [response.url, response.backup_url]
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === "string" && value.length > 0);

/**
 * 请求单档直链
 * @param hash - 音频 hash
 * @param quality - 档位
 * @param albumId - 专辑 ID，缺失按 0 传
 * @param audioId - 音频 ID，缺失按 0 传
 * @returns 响应体
 */
const requestUrl = async (
  hash: string,
  quality: KgQuality,
  albumId: number,
  audioId: number,
): Promise<Record<string, unknown>> =>
  await kgGatewayRequest<Record<string, unknown>>("/v5/url", {
    params: {
      album_id: albumId,
      area_code: 1,
      hash,
      ssa_flag: "is_fromtrack",
      version: 11430,
      page_id: 151369488,
      quality,
      album_audio_id: audioId,
      behavior: "play",
      pid: 2,
      cmd: 26,
      pidversion: 3001,
      IsFreePart: 0,
      ppage_id: "463467626,350369493,788954147",
      cdnBackup: 1,
      module: "",
      clientver: 11430,
      key: signKey(hash, 0),
    },
    headers: { "x-router": "trackercdn.kugou.com" },
  });

/**
 * 取酷狗播放直链
 * @param params - `{ hash, audioId, albumId, level }`
 * @returns `{ code: 200, data: { url, quality, isTrial, isFallback } }`，失败时带上游错误码与说明
 */
export const kgSongUrl: PlatformModule = async (params) => {
  const hash = String(params.hash ?? "").toLowerCase();
  if (!hash) {
    return { status: 200, body: { code: 400, message: "缺少 hash 参数" } };
  }

  const albumId = Number(params.albumId ?? 0) || 0;
  const audioId = Number(params.audioId ?? 0) || 0;
  const preferred = QUALITY_MAP[String(params.level ?? "hq")] ?? "320";
  const chain = QUALITY_LEVELS.slice(0, QUALITY_LEVELS.indexOf(preferred) + 1).reverse();

  let last: Record<string, unknown> = {};
  for (const quality of chain) {
    last = await requestUrl(hash, quality, albumId, audioId);
    const urls = extractUrls(last);
    if (urls.length > 0 && last.extName !== "mp4") {
      if (quality !== preferred) {
        console.info(`[kugou] ${preferred} 不可用，降档至 ${quality}`);
      }
      const restricted = Boolean(last.hash_offset) || last.priv_status === 0;
      return {
        status: 200,
        body: {
          code: 200,
          data: {
            url: urls[0],
            quality,
            isTrial: restricted,
            isFallback: quality !== preferred,
          },
        },
      };
    }
  }

  return {
    status: 200,
    body: {
      code: Number(last.errcode ?? 500),
      message: String(last.error ?? "") || "无法获取播放链接，可能需要会员或已下架",
    },
  };
};
