/**
 * 酷狗推荐响应的结构化归一化
 *
 * 参考实现没有提供每日推荐与私人 FM 的响应样本，因此不硬编码任何容器名，
 * 只递归寻找符合已知歌曲字段形态的数组，再复用搜索接口的归一化逻辑
 */

import type { KGSong } from "@shared/types/platform/kugou";
import { normalizeLegacy, normalizeMobile } from "../endpoints/search";
import type { LegacySong, MobileSong } from "../endpoints/search";

/** 归一化后的推荐歌曲与命中的响应路径 */
export interface KugouRecommendedSongs {
  songs: KGSong[];
  /** 命中歌曲数组的 JSON 路径，仅用于诊断响应结构 */
  sources: string[];
}

/** 响应里可能包裹歌曲的最大嵌套深度 */
const MAX_SCAN_DEPTH = 16;

/**
 * 判断值是否为普通对象
 * @param value - 待判断的值
 * @returns 是否为非数组对象
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 判断可选字段是否为有限数字
 * @param value - 待判断的值
 * @returns 未提供或为有限数字时为 true
 */
const isOptionalFiniteNumber = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && Number.isFinite(value));

/**
 * 判断可选字段是否为字符串
 * @param value - 待判断的值
 * @returns 未提供或为字符串时为 true
 */
const isOptionalText = (value: unknown): boolean =>
  value === undefined || typeof value === "string";

/**
 * 判断可选 ID 字段是否为字符串或有限数字
 * @param value - 待判断的值
 * @returns 未提供或类型合法时为 true
 */
const isOptionalId = (value: unknown): boolean =>
  value === undefined ||
  typeof value === "string" ||
  (typeof value === "number" && Number.isFinite(value));

/**
 * 判断值是否符合 mobilecdn 歌曲形态
 * @param value - 待判断的值
 * @returns 是否为可安全归一化的 mobile 歌曲
 */
const isMobileSong = (value: unknown): value is MobileSong => {
  if (!isRecord(value)) return false;
  if (typeof value.hash !== "string" || value.hash === "") return false;
  if (!(typeof value.songname === "string" || typeof value.filename === "string")) return false;
  if (
    !isOptionalText(value.filename) ||
    !isOptionalText(value.songname) ||
    !isOptionalText(value.singername) ||
    !isOptionalText(value.album_name) ||
    !isOptionalText(value["320hash"]) ||
    !isOptionalText(value.sqhash) ||
    !isOptionalText(value.hires_hash) ||
    !isOptionalText(value.reshash)
  ) {
    return false;
  }
  if (
    !isOptionalFiniteNumber(value.audio_id) ||
    !isOptionalFiniteNumber(value.album_audio_id) ||
    !isOptionalFiniteNumber(value.duration) ||
    !isOptionalFiniteNumber(value.filesize) ||
    !isOptionalFiniteNumber(value["320filesize"]) ||
    !isOptionalFiniteNumber(value.sqfilesize) ||
    !isOptionalFiniteNumber(value.hires_filesize) ||
    !isOptionalFiniteNumber(value.resfilesize) ||
    !isOptionalFiniteNumber(value.pay_type) ||
    !isOptionalFiniteNumber(value.privilege) ||
    !isOptionalFiniteNumber(value.feetype) ||
    !isOptionalFiniteNumber(value.pkg_price) ||
    !isOptionalFiniteNumber(value.price)
  ) {
    return false;
  }
  if (!isOptionalId(value.album_id)) return false;
  if (value.trans_param !== undefined) {
    if (!isRecord(value.trans_param)) return false;
    if (
      !isOptionalText(value.trans_param.union_cover) ||
      !isOptionalText(value.trans_param.songname_suffix)
    ) {
      return false;
    }
  }
  return value.group === undefined || Array.isArray(value.group);
};

/**
 * 判断值是否符合 songsearch 歌手形态
 * @param value - 待判断的值
 * @returns 是否为可安全归一化的歌手
 */
const isLegacySinger = (value: unknown): boolean =>
  isRecord(value) && isOptionalText(value.name) && isOptionalId(value.id);

/**
 * 判断值是否符合 songsearch 歌曲形态
 * @param value - 待判断的值
 * @returns 是否为可安全归一化的 legacy 歌曲
 */
const isLegacySong = (value: unknown): value is LegacySong => {
  if (!isRecord(value)) return false;
  if (typeof value.FileHash !== "string" || value.FileHash === "") return false;
  if (typeof value.SongName !== "string") return false;
  if (typeof value.Duration !== "number" || !Number.isFinite(value.Duration)) return false;
  if (typeof value.Audioid !== "number" || !Number.isFinite(value.Audioid)) return false;
  if (
    !isOptionalFiniteNumber(value.MixSongID) ||
    !isOptionalFiniteNumber(value.AlbumAudioId) ||
    !isOptionalFiniteNumber(value.FileSize) ||
    !isOptionalFiniteNumber(value.HQFileSize) ||
    !isOptionalFiniteNumber(value.SQFileSize) ||
    !isOptionalFiniteNumber(value.ResFileSize) ||
    !isOptionalFiniteNumber(value.PayType) ||
    !isOptionalFiniteNumber(value.Privilege) ||
    !isOptionalFiniteNumber(value.PkgPrice) ||
    !isOptionalFiniteNumber(value.Price)
  ) {
    return false;
  }
  if (
    !isOptionalText(value.AlbumName) ||
    !isOptionalText(value.HQFileHash) ||
    !isOptionalText(value.SQFileHash) ||
    !isOptionalText(value.ResFileHash)
  ) {
    return false;
  }
  if (!isOptionalId(value.AlbumID)) return false;
  if (
    value.Singers !== undefined &&
    (!Array.isArray(value.Singers) || !value.Singers.every(isLegacySinger))
  ) {
    return false;
  }
  return value.Grp === undefined || Array.isArray(value.Grp);
};

/**
 * 接收归一化歌曲的回调
 */
type CollectSong = (song: KGSong) => void;

/**
 * 归一化一条 mobile 歌曲及其 group 变体
 * @param raw - 原始 mobile 歌曲
 * @param collect - 接收归一化歌曲的回调
 */
const collectMobile = (raw: MobileSong, collect: CollectSong): void => {
  collect(normalizeMobile(raw));
  for (const group of raw.group ?? []) {
    if (isMobileSong(group)) collect(normalizeMobile(group));
  }
};

/**
 * 归一化一条 legacy 歌曲及其 Grp 变体
 * @param raw - 原始 legacy 歌曲
 * @param collect - 接收归一化歌曲的回调
 */
const collectLegacy = (raw: LegacySong, collect: CollectSong): void => {
  collect(normalizeLegacy(raw));
  for (const group of raw.Grp ?? []) {
    if (isLegacySong(group)) collect(normalizeLegacy(group));
  }
};

/**
 * 从任意推荐响应中提取并归一化歌曲
 * @param payload - 网关返回的完整 JSON 响应体
 * @returns 按 audioId 与 hash 去重后的歌曲，以及命中数组的诊断路径
 */
export const normalizeKugouRecommendedSongs = (payload: unknown): KugouRecommendedSongs => {
  const songs: KGSong[] = [];
  const sources: string[] = [];
  const seen = new Set<string>();
  const collect: CollectSong = (song) => {
    const key = `${song.audioId}_${song.hash}`;
    if (seen.has(key)) return;
    seen.add(key);
    songs.push(song);
  };
  const visit = (value: unknown, path: string, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) return;
    if (Array.isArray(value)) {
      let matched = false;
      value.forEach((item, index) => {
        if (isMobileSong(item)) {
          matched = true;
          collectMobile(item, collect);
        } else if (isLegacySong(item)) {
          matched = true;
          collectLegacy(item, collect);
        } else {
          visit(item, `${path}[${index}]`, depth + 1);
        }
      });
      if (matched) sources.push(path);
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      visit(child, `${path}.${key}`, depth + 1);
    }
  };
  visit(payload, "$", 0);
  return { songs, sources };
};
