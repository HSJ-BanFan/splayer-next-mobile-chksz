/**
 * QQ 音乐播放直链
 *
 * UrlGetVkey 按 filename 逐档查询，拿不到就顺位降档；
 * 匿名会话只可能命中免费曲目，付费与会员曲目会全部返回空 purl
 */

import type { PlatformModule } from "../../http";
import { safeErrorSummary } from "../../safeLog";
import { QM_SONG_URL_HEADERS, secureUrl } from "../config";
import { hash33 } from "../crypto";
import { qmPost } from "../request";

/** 一档音质对应的文件名前缀、扩展名与档位名 */
interface QualityCandidate {
  prefix: string;
  ext: string;
  level: string;
}

/** 音质候选，按从高到低排列，也是降级顺序 */
const QUALITY_CANDIDATES: QualityCandidate[] = [
  { prefix: "AI00", ext: ".flac", level: "hi-res" },
  { prefix: "F000", ext: ".flac", level: "lossless" },
  { prefix: "M800", ext: ".mp3", level: "hq" },
  { prefix: "M500", ext: ".mp3", level: "sq" },
  { prefix: "C400", ext: ".m4a", level: "lq" },
];

/** 未知档位时的默认候选档位 */
const DEFAULT_LEVEL = "hq";

/** vkey 响应里的单曲信息 */
interface MidUrlInfo {
  songmid?: string;
  filename?: string;
  purl?: string;
  result?: number;
}

/** vkey 响应里的直链数据段 */
interface VkeyData {
  midurlinfo?: MidUrlInfo[];
  sip?: string[];
}

/** vkey 响应 */
interface VkeyResponse {
  code?: number;
  req_0?: {
    code?: number;
    data?: VkeyData;
  };
}

/** 直链缺失时的兜底域名 */
const DEFAULT_SIP = "https://isure.stream.qqmusic.qq.com/";

/**
 * 拼出完整直链
 *
 * purl 带前导斜杠时直接与 sip 相连会多出一层斜杠，这里统一去掉重复的分隔符
 * @param sip - 直链域名，通常以斜杠结尾
 * @param purl - 接口返回的相对路径或完整地址
 * @returns 可直接播放的地址
 */
const joinUrl = (sip: string, purl: string): string =>
  purl.startsWith("http") ? purl : `${sip.replace(/\/+$/, "")}/${purl.replace(/^\/+/, "")}`;

/**
 * 按偏好档位生成从高到低的候选列表
 * @param level - 偏好档位
 * @returns 需要依次尝试的候选
 */
const candidatesOf = (level: string): QualityCandidate[] => {
  const index = QUALITY_CANDIDATES.findIndex((item) => item.level === level);
  return index >= 0 ? QUALITY_CANDIDATES.slice(index) : QUALITY_CANDIDATES;
};

/**
 * 生成一次性的 32 位十六进制设备标识
 * @returns 无连字符的随机串
 */
const randomGuid = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/**
 * 取播放直链
 * @param params - `{ mid, mediaMid, level }`，mid 为 songmid
 * @returns `{ code, data: [{ id, url, level, format, isFallback }] }`，取不到时 url 为空串
 */
export const qqSongUrl: PlatformModule = async (params) => {
  const mid = String(params.mid ?? params.id ?? "").trim();
  if (!mid) return { status: 200, body: { code: 400, message: "mid required", data: [] } };

  const mediaMid = String(params.mediaMid ?? "").trim();
  const fileBase = mediaMid || `${mid}${mid}`;
  const targetLevel = String(params.level ?? DEFAULT_LEVEL).toLowerCase();
  const candidates = candidatesOf(targetLevel);
  const filenames = candidates.map((item) => `${item.prefix}${fileBase}${item.ext}`);

  let data: VkeyData | undefined;
  try {
    const response = await qmPost(
      {
        comm: {
          uin: "",
          format: "json",
          ct: 24,
          cv: 4747474,
          platform: "yqq.json",
          chid: "0",
          g_tk: hash33("", 5381),
          g_tk_new_20200303: hash33("", 5381),
          inCharset: "utf-8",
          outCharset: "utf-8",
          notice: 0,
          needNewCode: 1,
        },
        req_0: {
          module: "music.vkey.GetVkey",
          method: "UrlGetVkey",
          param: {
            guid: randomGuid(),
            songmid: filenames.map(() => mid),
            filename: filenames,
            songtype: filenames.map(() => 0),
            uin: "",
            ctx: 0,
          },
        },
      },
      false,
      QM_SONG_URL_HEADERS,
    );
    const vkey = response as VkeyResponse;
    data = vkey.code === 0 && vkey.req_0?.code === 0 ? vkey.req_0.data : undefined;
  } catch (error) {
    console.warn("[qqmusic] 取址请求失败", safeErrorSummary(error));
    return {
      status: 200,
      body: { code: 502, message: "取址接口不可用", data: [{ id: mid, url: "" }] },
    };
  }

  const infos = data?.midurlinfo ?? [];
  // CDN 同时支持 http 与 https，统一升级避免 WebView 侧混合内容拦截
  const sip = secureUrl(data?.sip?.find((item) => item.startsWith("http"))) || DEFAULT_SIP;
  const matched = candidates
    .map((candidate) => {
      const filename = `${candidate.prefix}${fileBase}${candidate.ext}`;
      const found = infos.find((item) => item.filename === filename && !!item.purl);
      if (!found?.purl) return undefined;
      return {
        candidate,
        url: joinUrl(sip, found.purl),
      };
    })
    .find((item): item is { candidate: QualityCandidate; url: string } => !!item);

  if (!matched) {
    return {
      status: 200,
      body: {
        code: 403,
        message: "无法获取播放链接，可能需要会员或无版权",
        data: [{ id: mid, url: "" }],
      },
    };
  }

  return {
    status: 200,
    body: {
      code: 200,
      data: [
        {
          id: mid,
          url: matched.url,
          level: matched.candidate.level,
          format: matched.candidate.ext.replace(".", ""),
          isFallback: matched.candidate.level !== targetLevel,
        },
      ],
    },
  };
};
