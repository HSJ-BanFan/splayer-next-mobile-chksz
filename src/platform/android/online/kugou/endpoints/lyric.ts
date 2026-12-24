/**
 * 酷狗歌词
 *
 * 先按 hash、歌名与时长查候选，再下载并解码 KRC 或 LRC；
 * 上游 no candidate 等情况按接口约定返回非 200 业务码而不是抛出
 */

import type { PlatformModule, PlatformResponse } from "../../http";
import { kgRequest } from "../request";
import { decodeKrc } from "../core/krc";

/** 歌词搜索地址 */
const KG_LYRIC_SEARCH_URL = "https://lyrics.kugou.com/search";

/** 歌词下载地址 */
const KG_LYRIC_DOWNLOAD_URL = "https://lyrics.kugou.com/download";

/** 歌词接口伪装成 PC 客户端的请求头 */
const KG_LYRIC_HEADERS: Record<string, string> = {
  "KG-RC": "1",
  "KG-THash": "expand_search_manager.cpp:852736169:451",
  "User-Agent": "KuGou2012-9020-ExpandSearchManager",
};

/** 歌词候选 */
interface KGLyricCandidate {
  id: string;
  accesskey: string;
  /** 1 表示逐字，0 表示行级 */
  krctype?: number;
  contenttype?: number;
}

/** 歌词搜索响应 */
interface KGLyricSearchResp {
  candidates?: KGLyricCandidate[];
}

/** 歌词下载响应 */
interface KGLyricDownloadResp {
  fmt?: string;
  content?: string;
}

/** 歌词接口响应 */
interface LyricOut {
  code: number;
  lrc?: string;
  krc?: string;
  trans?: string;
  roma?: string;
  message?: string;
}

/**
 * 把分钟秒文本或数字时长转为整数秒
 * @param interval - 时长，数字按秒处理，文本支持 03:45 形式
 * @returns 向下取整的秒数
 */
const intervalToSeconds = (interval: string | number | undefined): number => {
  if (typeof interval === "number") return Math.floor(interval);
  if (!interval) return 0;
  const parts = String(interval).split(":").map(Number);
  let seconds = 0;
  let unit = 1;
  while (parts.length) {
    const value = parts.pop();
    if (Number.isFinite(value)) seconds += (value as number) * unit;
    unit *= 60;
  }
  return Math.floor(seconds);
};

/**
 * 取酷狗歌词与译文
 * @param params - `{ hash, name?, duration? }`，duration 为秒数
 * @returns 歌词接口的原始格式化结果
 */
export const kgLyric: PlatformModule = async (params): Promise<PlatformResponse> => {
  const {
    hash,
    name = "",
    duration,
  } = params as {
    hash?: string;
    name?: string;
    duration?: number | string;
  };
  if (!hash) return { status: 200, body: { code: 400, message: "hash required" } };

  const seconds = intervalToSeconds(duration);
  let result: LyricOut;
  try {
    const searchUrl =
      `${KG_LYRIC_SEARCH_URL}?ver=1&man=yes&client=pc&lrctxt=1` +
      `&keyword=${encodeURIComponent(name)}` +
      `&hash=${encodeURIComponent(hash)}` +
      `&timelength=${seconds}`;
    const searchResp = await kgRequest<KGLyricSearchResp>(searchUrl, KG_LYRIC_HEADERS);
    const candidate = searchResp.candidates?.[0];
    if (!candidate) {
      result = { code: 404, message: "no lyric candidate" };
    } else {
      const fmt = candidate.krctype === 1 && candidate.contenttype !== 1 ? "krc" : "lrc";
      const downloadUrl =
        `${KG_LYRIC_DOWNLOAD_URL}?ver=1&client=pc&charset=utf8` +
        `&id=${encodeURIComponent(candidate.id)}` +
        `&accesskey=${encodeURIComponent(candidate.accesskey)}` +
        `&fmt=${fmt}`;
      const download = await kgRequest<KGLyricDownloadResp>(downloadUrl, KG_LYRIC_HEADERS);
      if (!download.content) {
        result = { code: 404, message: "empty lyric" };
      } else if (download.fmt === "krc") {
        const parsed = await decodeKrc(download.content);
        result = {
          code: 200,
          lrc: parsed.lrc,
          krc: parsed.krc,
          trans: parsed.trans || undefined,
          roma: parsed.roma || undefined,
        };
      } else if (download.fmt === "lrc") {
        result = { code: 200, lrc: decodeBase64Text(download.content) };
      } else {
        result = { code: 500, message: `unknown lyric fmt: ${download.fmt}` };
      }
    }
  } catch (error) {
    result = { code: 500, message: error instanceof Error ? error.message : String(error) };
  }
  return { status: 200, body: { ...result } };
};

/**
 * 把 base64 歌词解码为 UTF-8 文本
 * @param content - base64 内容
 * @returns 文本歌词
 */
const decodeBase64Text = (content: string): string => {
  const binary = atob(content);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder("utf-8").decode(bytes);
};
