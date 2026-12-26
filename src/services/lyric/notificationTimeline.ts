/**
 * 通知栏歌词时间轴
 *
 * 渲染层把整首歌的歌词行与时间点一次算好交给原生，由原生按播放位置推进；
 * 预置窗口内后续曲目的时间轴也在页面还活跃时提前准备好，后台切歌后通知栏继续走歌词
 */

import type { Track, TrackDetail } from "@shared/types/player";
import type { LyricData } from "@shared/types/lyrics";
import type { LyricInput, LyricLine } from "lyric-kit";
import { useSettingsStore } from "@/stores/settings";
import { DEFAULT_LYRIC_FORMAT_ORDER } from "@/types/settings";
import { embeddedLyricFromDetail, resolveLyricForPreload } from "@/services/lyric/resolve";
import { parseLyricLinesForTrack } from "@/services/lyric/parseLines";
import { applyLyricCjkTransform } from "@/utils/lyric/cjkTransform";
import { INTERLUDE_TEXT, isInterludeLine } from "@/utils/lyric/interlude";

/** 通知栏单个歌词行的展示状态 */
export interface NotificationLyricMark {
  /** 行开始时间，毫秒 */
  startTime: number;
  /** 行结束时间，毫秒 */
  endTime: number;
  /** 通知栏展示文本，已按通知栏规则拼接、截断 */
  text: string;
  /** 优先显示翻译时的通知栏文本，无译文时回退原文 */
  translatedText: string;
  /** 是否为背景歌词行 */
  isBackground: boolean;
}

/** 通知栏歌词文本上限，与原生侧旧通道的截断长度一致 */
const MAX_LINE_CHARS = 40;

/** 进程内单调时间轴版本序号，保证同一毫秒内多次下发也严格递增 */
let timelineVersionSequence = 0;

/**
 * 生成单调递增的歌词时间轴版本号
 *
 * 以墙钟毫秒扩大一千倍为下界，WebView 重建后仍高于旧实例；同毫秒内再顺序递增
 * @returns 时间轴版本号
 */
export const nextLyricTimelineVersion = (): number => {
  timelineVersionSequence = Math.max(timelineVersionSequence + 1, Date.now() * 1000);
  return timelineVersionSequence;
};

/**
 * 取得会影响歌词解析内容与文本结果的设置快照
 *
 * 通知栏预取与桌面浮窗预取共用这份快照，任一解析选项变化都必须丢弃旧时间轴
 * @param settings - 设置 store
 * @returns 设置快照的序列化结果
 */
export const getLyricPreferenceKey = (settings: ReturnType<typeof useSettingsStore>): string =>
  JSON.stringify([
    settings.locale,
    settings.lyric.lyricSourcePreference,
    settings.lyric.lyricSourceOrder,
    settings.lyric.lyricFormatOrder,
    settings.lyric.smartPreferOnline,
    settings.lyric.preferPluginLyric,
    settings.lyric.detectBackgroundLyrics,
    settings.lyric.autoGenerateWordByWord,
    settings.lyric.cjkTransform,
    settings.system.lyric.enableOnlineTTMLLyric,
    settings.system.localLyric.enableLocalLyricOverride,
    settings.system.localLyric.repoDirs,
  ]);

/**
 * 取一行歌词在通知栏展示的纯文本
 * @param line - 歌词行，可为空
 * @param showTranslation - 是否优先展示翻译，缺失译文时回退原文
 * @returns 逐字行按字拼接，按显示模式选择译文或原文；间奏行给三个点，超长截到 40 字符
 */
export const notificationLineText = (
  line: LyricLine | undefined,
  showTranslation = false,
): string => {
  if (!line) return "";
  const words = line.words
    .map((word) => word.word)
    .join("")
    .trim();
  const translated = line.translatedLyric.trim();
  const text =
    (showTranslation ? translated || words : words || translated) ||
    (isInterludeLine(line) ? INTERLUDE_TEXT : "");
  return text.length > MAX_LINE_CHARS ? text.slice(0, MAX_LINE_CHARS) : text;
};

/**
 * 把解析后的歌词行折算成原生可推进的时间轴
 *
 * 保留原始 startTime/endTime/isBG，原生据此复刻 findLyricIndex 的完整语义，
 * 原文与翻译模式的文本提前按通知栏规则算好，原生按开关直接切换展示
 * @param lines - 解析后的歌词行
 * @returns 时间轴歌词行
 */
export const buildNotificationLyricMarks = (lines: LyricLine[]): NotificationLyricMark[] =>
  lines.map((line) => ({
    startTime: Math.round(line.startTime),
    endTime: Math.round(line.endTime),
    text: notificationLineText(line),
    translatedText: notificationLineText(line, true),
    isBackground: line.isBG === true,
  }));

/**
 * 歌词尚未加载完成时是否应保留原生已有的时间轴
 *
 * 切歌瞬间渲染层会先清空歌词行，若此时把空数组下发给原生，会覆盖掉提前预置好的时间轴
 * @param enabled - 通知栏歌词开关是否开启
 * @param lyricLoading - 渲染层歌词是否仍在加载
 * @param lineCount - 已解析的歌词行数
 * @returns 为 true 时不下发空载荷，等待加载完成或原生直接使用预置时间轴
 */
export const shouldKeepPrefetchedTimeline = (
  enabled: boolean,
  lyricLoading: boolean,
  lineCount: number,
): boolean => enabled && lyricLoading && lineCount === 0;

/**
 * 选外部歌词文件里格式优先级最高的那份
 * @param externalLyrics - 外部歌词文件列表
 * @param priority - 格式优先级
 * @returns 选中的下标，没有外部歌词时为 -1
 */
const pickExternalLyric = (
  externalLyrics: TrackDetail["externalLyrics"],
  priority?: readonly string[],
): number => {
  if (!externalLyrics.length) return -1;
  const order = priority && priority.length > 0 ? priority : DEFAULT_LYRIC_FORMAT_ORDER;
  let bestIndex = 0;
  let bestRank = order.length;
  for (let index = 0; index < externalLyrics.length; index++) {
    const position = order.indexOf(externalLyrics[index].format);
    const rank = position === -1 ? order.length : position;
    if (rank < bestRank) {
      bestRank = rank;
      bestIndex = index;
    }
  }
  return bestIndex;
};

/**
 * 读取本地曲目的歌词原文
 *
 * 与歌词加载服务的本地分支保持同一优先级：先外部歌词文件，再内嵌歌词
 * @param track - 曲目
 * @returns 歌词源与原文，没有可用歌词时为 null
 */
const readLocalLyric = async (
  track: Track,
): Promise<{ source: NonNullable<LyricData>; input: LyricInput } | null> => {
  const settings = useSettingsStore();
  let detail: TrackDetail | null = null;
  try {
    detail = (await window.api.player.readTrackDetail?.(track)) ?? null;
  } catch (error) {
    console.warn("[android:notifLyric] 读取曲目详情失败", error);
    return null;
  }
  if (!detail) return null;
  const externalIndex = pickExternalLyric(
    detail.externalLyrics ?? [],
    settings.lyric.lyricFormatOrder ?? DEFAULT_LYRIC_FORMAT_ORDER,
  );
  if (externalIndex !== -1) {
    const external = detail.externalLyrics[externalIndex];
    try {
      const result = await window.api.player.readLyricFile(external.path);
      if (!result.success || result.data == null) return null;
      return {
        source: { source: "external", format: external.format },
        input: { content: result.data },
      };
    } catch (error) {
      console.warn("[android:notifLyric] 读取外部歌词失败", error);
      return null;
    }
  }
  const embedded = embeddedLyricFromDetail(detail);
  if (!embedded) return null;
  return { source: embedded.source, input: { content: embedded.content } };
};

/**
 * 为预置窗口里的任意曲目解析原生歌词行
 *
 * 本地曲目读曲目详情与外部歌词，在线曲目复用预取解析；需要登录、插件或网络但暂时拿不到的
 * 曲目返回 null，由调用方等待页面解冻后重试
 * @param track - 目标曲目
 * @param shouldContinue - 竞态检查，返回 false 表示窗口已变化或该播放项已被替换
 * @returns 已应用歌词设置的歌词行，无法取得歌词时为 null
 */
export const loadLyricLinesForTrack = async (
  track: Track,
  shouldContinue: () => boolean,
): Promise<LyricLine[] | null> => {
  let resolved: { source: NonNullable<LyricData>; input: LyricInput } | null = null;
  if (track.source === "local") {
    resolved = await readLocalLyric(track);
  } else {
    try {
      resolved = await resolveLyricForPreload(track, shouldContinue);
    } catch (error) {
      console.warn("[android:notifLyric] 预取歌词失败", error);
      return null;
    }
  }
  if (!resolved || !shouldContinue()) return null;
  const settings = useSettingsStore();
  const parsed = parseLyricLinesForTrack(track, resolved.source, resolved.input, {
    detectBackground: settings.lyric.detectBackgroundLyrics,
    preferredLang: settings.locale,
    autoGenerateWordByWord: settings.lyric.autoGenerateWordByWord,
  });
  if (!parsed.lines.length) return null;
  const cjkMode = settings.lyric.cjkTransform;
  if (cjkMode && cjkMode !== "none") {
    const transformed = await applyLyricCjkTransform(parsed.lines, cjkMode);
    if (!shouldContinue()) return null;
    return transformed;
  }
  return parsed.lines;
};

/**
 * 为任意曲目解析一份通知栏歌词时间轴
 *
 * 当前播放不经过这里写入 store；需要登录、插件或网络但暂时拿不到的曲目返回 null，
 * 由原生降级为纯歌曲信息，页面解冻后重试
 * @param track - 目标曲目
 * @param shouldContinue - 竞态检查，返回 false 表示窗口已变化或该播放项已被替换
 * @returns 时间轴歌词行，无法取得歌词时为 null
 */
export const loadNotificationTimelineForTrack = async (
  track: Track,
  shouldContinue: () => boolean,
): Promise<NotificationLyricMark[] | null> => {
  const lines = await loadLyricLinesForTrack(track, shouldContinue);
  return lines ? buildNotificationLyricMarks(lines) : null;
};
