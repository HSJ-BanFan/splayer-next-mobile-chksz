/**
 * Android 官方在线歌词
 *
 * QQ 音乐与酷狗优先保留逐字格式，其余平台由插件或后续波次接管；
 * 接口都只返回原始明文，解析与降级由统一的 lyric-kit 渲染链完成
 */

import type { LyricMatchResult } from "@shared/types/lyrics";
import type { Track } from "@shared/types/player";
import { qqmusicCall } from "@/apis/qqmusic";
import { kugouCall } from "@/apis/kugou";

/** 当前已接入官方歌词接口的平台 */
export type OfficialPlatform = "qqmusic" | "kugou";

interface OfficialLyricBody {
  code?: number;
  message?: string;
  lrc?: string;
  qrc?: string;
  krc?: string;
  trans?: string;
  roma?: string;
}

/** 取非空文本 */
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** 取当前曲目的歌手名，仅作官方歌词检索的辅助参数 */
const artistOf = (track?: Track): string =>
  (track?.artists ?? [])
    .map((artist) => artist.name)
    .filter(Boolean)
    .join(" / ");

/**
 * 选择 QQ 音乐接口需要的数字歌曲 ID，绝不把 songmid 当数字 ID
 * @param id - 渲染层传入的标识
 * @param track - 当前曲目，extId 通常为数字 ID
 * @returns 纯数字 ID，无法确定时为空串
 */
const qqNumericId = (id: string, track?: Track): string => {
  for (const candidate of [id, track?.extId, track?.id]) {
    const value = text(candidate);
    if (/^\d+$/.test(value)) return value;
  }
  return "";
};

/**
 * 将业务失败转换为可展示错误，歌词不存在则正常返回空结果
 * @param platform - 平台标识
 * @param body - 官方响应体
 * @returns 可继续映射的响应
 */
const accepted = (platform: OfficialPlatform, body: OfficialLyricBody): OfficialLyricBody => {
  if (body.code === 200 || body.code === undefined) return body;
  if (body.code === 404) return body;
  throw new Error(
    `${platform} 歌词接口返回 ${body.code}${body.message ? `：${body.message}` : ""}`,
  );
};

/**
 * 获取 QQ 音乐官方 QRC 或 LRC 歌词及翻译、罗马音
 * @param id - 标识，优先数字歌曲 ID
 * @param track - 当前曲目元数据
 * @returns 匹配结果，空歌词时为空
 */
const qqLyric = async (id: string, track?: Track): Promise<LyricMatchResult | null> => {
  const numeric = qqNumericId(id, track);
  if (!numeric) throw new Error("QQ 音乐缺少数字歌曲 ID，无法获取官方歌词");
  const raw = await qqmusicCall<OfficialLyricBody>("lyric", {
    id: numeric,
    mid: track?.source === "qqmusic" ? track.id : undefined,
    name: track?.title ?? "",
    artist: artistOf(track),
    album: track?.album?.name ?? "",
    duration: Number.isFinite(track?.duration) ? track?.duration : 0,
  });
  const body = accepted("qqmusic", raw);
  const qrc = text(body.qrc);
  const lrc = text(body.lrc);
  const content = qrc || lrc;
  if (!content) return null;
  const format = qrc ? ("qrc" as const) : ("lrc" as const);
  const trans = text(body.trans);
  const roma = text(body.roma);
  const mid = track?.source === "qqmusic" && track.id ? track.id : undefined;
  return {
    platform: "qqmusic",
    format,
    content,
    ...(trans ? { translation: trans, translationFormat: "lrc" as const } : {}),
    ...(roma ? { romaji: roma, romajiFormat: format } : {}),
    ...(mid ? { extra: { mid } } : {}),
  };
};

/**
 * 获取酷狗官方 KRC 或 LRC 歌词及翻译、罗马音
 * @param id - 歌曲 hash
 * @param track - 当前曲目，提供歌名和时长提高检索命中率
 * @returns 匹配结果，空歌词时为空
 */
const kugouLyric = async (id: string, track?: Track): Promise<LyricMatchResult | null> => {
  const hash = text(id) || text(track?.id);
  if (!hash) throw new Error("酷狗缺少歌曲 hash，无法获取官方歌词");
  const raw = await kugouCall<OfficialLyricBody>("lyric", {
    hash,
    name: track?.title ?? "",
    duration: track?.duration ? Math.round(track.duration / 1000) : 0,
  });
  const body = accepted("kugou", raw);
  const krc = text(body.krc);
  const lrc = text(body.lrc);
  const content = krc || lrc;
  if (!content) return null;
  const trans = text(body.trans);
  const roma = text(body.roma);
  return {
    platform: "kugou",
    format: krc ? "krc" : "lrc",
    content,
    ...(trans ? { translation: trans, translationFormat: "lrc" as const } : {}),
    ...(roma ? { romaji: roma, romajiFormat: "lrc" as const } : {}),
  };
};

/**
 * 按平台取官方歌词
 * @param platform - QQ 音乐或酷狗
 * @param id - 平台歌曲标识
 * @param track - 当前曲目元数据，用于官方歌词检索
 * @returns 歌词结果，接口明确无歌词时为 null
 */
export const fetchOfficialLyric = async (
  platform: OfficialPlatform,
  id: string,
  track?: Track,
): Promise<LyricMatchResult | null> => {
  if (platform === "qqmusic") return qqLyric(id, track);
  return kugouLyric(id, track);
};
