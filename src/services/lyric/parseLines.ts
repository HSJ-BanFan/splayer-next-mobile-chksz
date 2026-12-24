/**
 * 把歌词原文解析成渲染层统一使用的行结构
 *
 * 当前曲写入 store 与通知栏预取共用同一条解析流水线，词级切分、背景行识别、
 * 时间戳偏移与末行收口完全一致，避免预取出的时间轴和前台显示不同步
 */

import type { Track } from "@shared/types/player";
import type { LyricData } from "@shared/types/lyrics";
import type { LyricInput, LyricLine } from "lyric-kit";
import {
  applyLyricLanguages,
  applyTimestampOffset,
  clampLastLineEnd,
  extractLyricAuthors,
  normalizeLyricLines,
  parseLyric,
} from "lyric-kit";
import { applyLyricExclude } from "@/utils/lyric/lyricStripper";

/** parseLyric 的选项类型 */
type ParseLyricOptions = NonNullable<Parameters<typeof parseLyric>[1]>;

/** 解析歌词行所需的设置快照 */
export interface LyricLinesOptions {
  /** 是否识别背景歌词行 */
  detectBackground: boolean;
  /** 优先语言 */
  preferredLang: NonNullable<ParseLyricOptions["preferredLang"]>;
  /** 是否自动生成逐字时间 */
  autoGenerateWordByWord: boolean;
}

/** 解析结果 */
export interface ParsedLyricLines {
  /** 解析后的歌词行 */
  lines: LyricLine[];
  /** 歌词作者 */
  authors: string[];
  /** 是否存在逐字时间 */
  hasWordTiming: boolean;
}

/**
 * 把歌词原文解析成行结构
 * @param track - 歌词所属曲目，可为空
 * @param source - 歌词源信息
 * @param input - 主歌词与可选翻译、音译
 * @param options - 解析设置快照
 * @returns 歌词行、作者与逐字时间标记；解析失败时为空结果
 */
export const parseLyricLinesForTrack = (
  track: Track | null,
  source: NonNullable<LyricData>,
  input: LyricInput,
  options: LyricLinesOptions,
): ParsedLyricLines => {
  let nextLines: LyricLine[] = [];
  let authors: string[] = [];
  let hasWordTiming = false;
  try {
    const result = parseLyric(
      {
        content: input.content,
        format: source.format,
        translation: input.translation,
        translationFormat: input.translationFormat,
        romaji: input.romaji,
        romajiFormat: input.romajiFormat,
      },
      {
        detectBackground: options.detectBackground,
        preferredLang: options.preferredLang,
        cleanKangxi: true,
        extractMetadata: true,
      },
    );
    if (source.timeShiftMs) applyTimestampOffset(result.lines, source.timeShiftMs);
    nextLines = applyLyricExclude(result.lines, track);
    normalizeLyricLines(nextLines);
    nextLines = clampLastLineEnd(nextLines, track?.duration);
    const segmenter = options.autoGenerateWordByWord
      ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
      : null;
    for (const line of nextLines) {
      const timed =
        (line.words.length > 1 || ["ttml", "lys", "yrc", "qrc", "krc"].includes(source.format)) &&
        line.words.some((word) => word.endTime > word.startTime);
      if (timed) {
        hasWordTiming = true;
        continue;
      }
      if (!segmenter || line.endTime <= line.startTime) continue;
      const text = line.words.map((word) => word.word).join("");
      const characters = Array.from(segmenter.segment(text), (part) => part.segment);
      if (!characters.length) continue;
      const duration = line.endTime - line.startTime;
      line.words = characters.map((word, index) => ({
        word,
        startTime: line.startTime + Math.round((duration * index) / characters.length),
        endTime: line.startTime + Math.round((duration * (index + 1)) / characters.length),
      }));
      hasWordTiming = true;
    }
    applyLyricLanguages(nextLines);
    authors = result.metadata.authors?.length
      ? result.metadata.authors
      : extractLyricAuthors(input.content, source.format);
  } catch (e) {
    console.error("[media] parse lyric failed:", e);
    nextLines = [];
    authors = [];
    hasWordTiming = false;
  }
  return { lines: nextLines, authors, hasWordTiming };
};
