package com.splayer.next.plugins

import java.util.Collections
import java.util.IdentityHashMap

/** 原生歌词原始文本字符上限，超出视为异常数据直接跳过 */
internal const val MAX_NATIVE_LYRIC_RAW_CHARS = 200_000

/** 单个时间轴允许保留的最大歌词行数 */
internal const val MAX_NATIVE_LYRIC_MARKS = 2_000

/** 通知栏单行文本上限，与渲染层 notificationLineText 对齐 */
internal const val MAX_NOTIFICATION_LINE_CHARS = 40

/** 间奏占位文本，与渲染层 INTERLUDE_TEXT 对齐 */
internal const val NOTIFICATION_INTERLUDE_TEXT = "···"

/** 最后一行缺失结束时间时的兜底时长 */
private const val LAST_LINE_FALLBACK_MS = 8_000L

/** 翻译歌词与主歌词允许的最大时间对齐偏差 */
private const val TRANSLATION_ALIGN_TOLERANCE_MS = 300L

/** 歌词时间戳上限，与 lyric-kit MAX_TIME 对齐 */
private const val MAX_LYRIC_TIME_MS = 60_039_999L

/**
 * 原生侧解析出的歌词词片段
 * @param text - 词文本
 * @param startTime - 词开始时间，毫秒
 * @param endTime - 词结束时间，毫秒
 */
internal data class NativeLyricWord(
    var text: String,
    var startTime: Long,
    var endTime: Long,
)

/**
 * 原生侧解析出的歌词行
 * @param words - 行内词片段
 * @param startTime - 行开始时间，毫秒
 * @param endTime - 行结束时间，毫秒
 * @param translatedLyric - 行译文
 * @param romanLyric - 行音译
 * @param isBackground - 是否为背景人声行
 */
internal data class NativeLyricLine(
    var words: MutableList<NativeLyricWord>,
    var startTime: Long,
    var endTime: Long,
    var translatedLyric: String = "",
    var romanLyric: String = "",
    var isBackground: Boolean = false,
)

/**
 * 一次歌词抓取得到的原始文本载荷
 * @param content - 主歌词原文
 * @param format - 主歌词格式（lrc / yrc）
 * @param translation - 翻译歌词原文
 * @param fallbackContent - 主歌词不可用时的回退原文（如 YRC 解析失败回退 LRC）
 * @param fallbackTranslation - 回退原文对应的翻译歌词
 */
internal data class NativeLyricPayload(
    val content: String,
    val format: String,
    val translation: String? = null,
    val fallbackContent: String? = null,
    val fallbackTranslation: String? = null,
)

/**
 * Kotlin 侧 LRC / YRC 解析器
 *
 * 对齐渲染层 `lyric-kit` 与 `notificationTimeline.ts` 的核心语义：多时间戳、毫秒/百分秒、
 * YRC 逐字时间与行尾推导、翻译配对、背景行、间奏占位与 40 字符截断
 */
internal object NativeLyricParser {
    private val META_TAG_RE = Regex("^\\[([a-zA-Z]+):(.*?)]$")
    private val BRACKET_HEADER_RE = Regex("^\\[(\\d+):(\\d+)(?:[.:](\\d{1,3}))?]")
    private val YRC_HEADER_RE = Regex("^\\[(\\d+),(\\d+)]")
    private val YRC_WORD_RE = Regex("\\((\\d+),(\\d+),\\d+\\)")
    private val YRC_STRIP_HEADER_RE = Regex("^\\[\\d+,\\d+]")
    private val YRC_CONTENT_RE = Regex("\\[\\d+,\\d+]")
    private val YRC_WORD_MARK_RE = Regex("\\(\\d+,\\d+,\\d+\\)")
    private val WHITESPACE_RE = Regex("\\s+")
    private val OPEN_PAREN_RE = Regex("^\\s*[（(]")
    private val CLOSE_PAREN_RE = Regex("[）)][!?,.~！?？，。~…、:：\\s]*$")
    private val TRAILING_PUNCT_ONLY_RE = Regex("^[!?,.~！?？，。~…、:：\\s]*$")
    private val LEADING_PARENS_RE = Regex("^[\\s（(]+")
    private val HAN_RE = Regex("[\\u4e00-\\u9fff\\u3400-\\u4dbf]")
    private val KANA_ONLY_RE = Regex("^[\\u3040-\\u30ff\\u30fc\\uff66-\\uff9f\\s]+$")
    private val PLACEHOLDER_RE = Regex("^[\\s/\\\\_.\\-—~～·•…]+$")
    private val INSTRUMENTAL_REGEXES = listOf(
        Regex("^纯音乐，请欣赏$"),
        Regex("^此歌曲为没有填词的(?:纯音乐|DJ舞曲)，请您欣赏$"),
        Regex("^DJ音乐[，,]?\\s*请(?:您)?欣赏$"),
        Regex("^本字幕由\\s*TME\\s*AI\\s*技术生成[。.]?$"),
    )
    private val DISCLAIMER_KEYWORDS = listOf(
        "著作权",
        "版权所有",
        "未经许可",
        "大模型提供",
        "机器翻译",
        "TME AI",
    )

    /**
     * 解析歌词载荷并折算成通知栏时间轴
     *
     * 主内容解析不出有效歌词时尝试回退原文；空歌词、畸形文本或纯音乐返回空表，
     * 由调用方决定是否保留已有有效时间轴
     * @param payload - 原始歌词载荷
     * @param durationMs - 曲目时长，用于收口最后一行结束时间
     * @param detectBackground - 是否识别背景人声
     * @returns 通知栏歌词行，无法解析或无有效歌词时为空
     */
    fun parse(
        payload: NativeLyricPayload,
        durationMs: Long,
        detectBackground: Boolean = true,
    ): List<NotificationLyricMark> {
        val primary = parseMarks(
            content = payload.content,
            format = payload.format,
            translation = payload.translation,
            durationMs = durationMs,
            detectBackground = detectBackground,
        )
        if (primary.isNotEmpty()) return primary

        val fallback = payload.fallbackContent?.trim().orEmpty()
        if (fallback.isEmpty() || fallback == payload.content.trim()) return emptyList()
        return parseMarks(
            content = fallback,
            format = detectLyricFormat(fallback),
            translation = payload.fallbackTranslation,
            durationMs = durationMs,
            detectBackground = detectBackground,
        )
    }

    /**
     * 根据歌词内容判断主格式
     * @param content - 歌词原文
     * @returns yrc 或 lrc
     */
    fun detectLyricFormat(content: String): String =
        if (YRC_CONTENT_RE.containsMatchIn(content) && YRC_WORD_MARK_RE.containsMatchIn(content)) {
            "yrc"
        } else {
            "lrc"
        }

    /**
     * 解析指定格式的歌词原文并生成通知栏时间轴
     * @param content - 歌词原文
     * @param format - 歌词格式
     * @param translation - 翻译歌词原文
     * @param durationMs - 曲目时长，毫秒
     * @param detectBackground - 是否识别背景人声
     * @returns 通知栏时间轴行，无有效内容时为空
     */
    private fun parseMarks(
        content: String,
        format: String,
        translation: String?,
        durationMs: Long,
        detectBackground: Boolean,
    ): List<NotificationLyricMark> {
        if (content.isBlank() || content.length > MAX_NATIVE_LYRIC_RAW_CHARS) return emptyList()
        val normalized = content.replace("\r\n", "\n").replace('\r', '\n')
        val normalizedFormat = format.trim().lowercase()
        val lines = if (normalizedFormat == "yrc") {
            parseYrcRaw(normalized, detectBackground)
        } else {
            parseLrcRaw(normalized, detectBackground, keepEmptyLines = true)
        }
        if (lines.isEmpty()) return emptyList()

        val translationText = translation?.trim().orEmpty()
        if (translationText.isNotEmpty() && translationText.length <= MAX_NATIVE_LYRIC_RAW_CHARS) {
            val transLines = parseLrcRaw(
                translationText.replace("\r\n", "\n").replace('\r', '\n'),
                detectBackground = detectBackground,
                keepEmptyLines = false,
            )
            if (transLines.isNotEmpty()) pairTranslation(lines, transLines)
        }

        normalizeLyricLines(lines)
        clampLastLineEnd(lines, durationMs)
        val marks = buildMarks(lines).take(MAX_NATIVE_LYRIC_MARKS)
        if (marks.none { isMeaningfulText(it.text) || isMeaningfulText(it.translatedText) }) {
            return emptyList()
        }
        return marks
    }

    /**
     * 把解析后的歌词行折算成通知栏时间轴
     * @param lines - 解析后的歌词行
     * @returns 通知栏歌词行
     */
    private fun buildMarks(lines: List<NativeLyricLine>): List<NotificationLyricMark> =
        lines.map { line ->
            val wordsText = line.words.joinToString("") { it.text }.trim()
            val translated = line.translatedLyric.trim()
            val interlude =
                line.endTime > line.startTime && wordsText.isEmpty() && translated.isEmpty()
            NotificationLyricMark(
                startTime = line.startTime,
                endTime = line.endTime,
                text = notificationText(wordsText, translated, showTranslation = false, interlude = interlude),
                isBackground = line.isBackground,
                translatedText = notificationText(
                    wordsText,
                    translated,
                    showTranslation = true,
                    interlude = interlude,
                ),
            )
        }

    /**
     * 按显示模式生成单行通知栏文本
     * @param wordsText - 去除首尾空白后的原文
     * @param translated - 去除首尾空白后的译文
     * @param showTranslation - 是否优先展示译文
     * @param interlude - 是否为间奏行
     * @returns 截断到 40 字符的展示文本
     */
    private fun notificationText(
        wordsText: String,
        translated: String,
        showTranslation: Boolean,
        interlude: Boolean,
    ): String {
        val base = if (showTranslation) {
            translated.ifEmpty { wordsText }
        } else {
            wordsText.ifEmpty { translated }
        }
        val text = base.ifEmpty { if (interlude) NOTIFICATION_INTERLUDE_TEXT else "" }
        return if (text.length > MAX_NOTIFICATION_LINE_CHARS) {
            text.substring(0, MAX_NOTIFICATION_LINE_CHARS)
        } else {
            text
        }
    }

    /**
     * 判断文本是否包含有意义的歌词内容
     * @param text - 展示文本
     * @returns 非空、非占位符且非纯音乐提示时为 true
     */
    private fun isMeaningfulText(text: String): Boolean {
        val trimmed = text.trim()
        if (trimmed.isEmpty() || trimmed == NOTIFICATION_INTERLUDE_TEXT) return false
        if (PLACEHOLDER_RE.matches(trimmed)) return false
        if (INSTRUMENTAL_REGEXES.any { it.matches(trimmed) }) return false
        return true
    }

    /**
     * 解析 LRC 原文
     * @param text - 规范化换行后的 LRC 文本
     * @param detectBackground - 是否识别背景人声
     * @param keepEmptyLines - 是否保留空文本行作为间奏占位
     * @returns 尚未规范化的歌词行
     */
    private fun parseLrcRaw(
        text: String,
        detectBackground: Boolean,
        keepEmptyLines: Boolean,
    ): MutableList<NativeLyricLine> {
        val lines = ArrayList<NativeLyricLine>()
        for (rawLine in text.split("\n")) {
            val trimmed = rawLine.trim()
            if (trimmed.isEmpty()) continue
            val metaMatch = META_TAG_RE.matchEntire(trimmed)
            if (metaMatch != null) {
                val key = metaMatch.groupValues[1]
                val value = metaMatch.groupValues[2]
                if (key.equals("bg", ignoreCase = true)) {
                    val bgLines = parseLrcPayload(value, detectBackground)
                    for (item in bgLines) {
                        item.isBackground = true
                        lines.add(item)
                    }
                }
                continue
            }
            if (trimmed.startsWith("{")) continue
            for (item in parseLrcPayload(trimmed, detectBackground)) {
                lines.add(item)
                if (!item.isBackground) {
                    splitTrailingBackground(item, detectBackground)?.let { lines.add(it) }
                }
            }
        }
        lines.sortBy { it.startTime }

        val merged = ArrayList<NativeLyricLine>(lines.size)
        val translationConsumed: MutableSet<NativeLyricLine> =
            Collections.newSetFromMap(IdentityHashMap())
        for (line in lines) {
            val currentText = lineText(line)
            if (currentText.isEmpty()) {
                var hasExistingMain = false
                for (searchIndex in merged.indices.reversed()) {
                    val candidate = merged[searchIndex]
                    if (candidate.startTime < line.startTime) break
                    if (candidate.startTime == line.startTime &&
                        candidate.isBackground == line.isBackground &&
                        lineText(candidate).isNotEmpty()
                    ) {
                        hasExistingMain = true
                        break
                    }
                }
                if (!hasExistingMain) merged.add(line)
                continue
            }

            var target: NativeLyricLine? = null
            for (searchIndex in merged.indices.reversed()) {
                val candidate = merged[searchIndex]
                if (candidate.startTime < line.startTime) break
                if (candidate.startTime == line.startTime && candidate.isBackground == line.isBackground) {
                    if (lineText(candidate).isNotEmpty()) {
                        target = candidate
                        break
                    }
                    merged.removeAt(searchIndex)
                }
            }
            if (target != null) {
                if (!translationConsumed.contains(target)) {
                    translationConsumed.add(target)
                    if (isMeaningfulTranslation(currentText)) target.translatedLyric = currentText
                    continue
                }
                if (target.romanLyric.isEmpty()) {
                    target.romanLyric = currentText
                    continue
                }
            }
            merged.add(line)
        }

        val lastLine = merged.lastOrNull()
        var nextDistinctStartTime = if (lastLine != null) {
            maxOf(lastLine.startTime + LAST_LINE_FALLBACK_MS, lastLine.endTime)
        } else {
            0L
        }
        for (lineIndex in merged.indices.reversed()) {
            val line = merged[lineIndex]
            if (line.endTime <= line.startTime) line.endTime = nextDistinctStartTime
            val lastWord = line.words.lastOrNull()
            if (lastWord != null && lastWord.endTime <= lastWord.startTime) {
                lastWord.endTime = line.endTime
            }
            if (line.words.size == 1 && line.words[0].endTime <= line.words[0].startTime) {
                line.words[0].endTime = line.endTime
            }
            val prevLine = merged.getOrNull(lineIndex - 1)
            if (prevLine == null || prevLine.startTime < line.startTime) {
                nextDistinctStartTime = line.startTime
            }
        }
        if (keepEmptyLines) return merged
        return merged.filterTo(ArrayList()) { lineText(it).isNotEmpty() }
    }

    /**
     * 解析单行 LRC 的全部行首时间戳与文本
     * @param line - 已 trim 的单行 LRC
     * @param detectBackground - 是否识别背景人声
     * @returns 该行展开后的多个歌词行
     */
    private fun parseLrcPayload(
        line: String,
        detectBackground: Boolean,
    ): List<NativeLyricLine> {
        val times = ArrayList<Long>()
        var textStart = 0
        while (textStart < line.length) {
            val match = BRACKET_HEADER_RE.find(line.substring(textStart)) ?: break
            if (match.range.first != 0) break
            times.add(
                parseLyricTime(
                    match.groupValues[1],
                    match.groupValues[2],
                    match.groupValues[3],
                ),
            )
            textStart += match.range.last + 1
        }
        if (times.isEmpty()) return emptyList()

        val content = line.substring(textStart)
        if (content.trim().isEmpty()) {
            return times.map { time ->
                NativeLyricLine(
                    words = mutableListOf(NativeLyricWord("", time, 0L)),
                    startTime = time,
                    endTime = 0L,
                )
            }
        }

        val contentWords = mutableListOf(NativeLyricWord(content.trim(), 0L, 0L))
        val isBackground = detectBackgroundLine(contentWords, detectBackground)
        val text = contentWords[0].text
        return times.map { time ->
            NativeLyricLine(
                words = mutableListOf(NativeLyricWord(text, time, 0L)),
                startTime = time,
                endTime = 0L,
                isBackground = isBackground,
            )
        }
    }

    /**
     * 解析 YRC 原文
     * @param text - 规范化换行后的 YRC 文本
     * @param detectBackground - 是否识别背景人声
     * @returns 尚未规范化的歌词行
     */
    private fun parseYrcRaw(
        text: String,
        detectBackground: Boolean,
    ): MutableList<NativeLyricLine> {
        val lines = ArrayList<NativeLyricLine>()
        for (raw in text.split("\n")) {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) continue
            val withoutHeader = YRC_STRIP_HEADER_RE.replaceFirst(trimmed, "")
            if (withoutHeader.startsWith("{\"t\":") || withoutHeader.startsWith("{\"c\":")) {
                continue
            }
            if (META_TAG_RE.matches(trimmed)) continue
            val header = YRC_HEADER_RE.find(trimmed) ?: continue
            if (header.range.first != 0) continue
            val lineStart = header.groupValues[1].toLongOrNull() ?: continue
            val lineDuration = header.groupValues[2].toLongOrNull() ?: continue
            val rest = trimmed.substring(header.range.last + 1)
            val matches = YRC_WORD_RE.findAll(rest).toList()
            if (matches.isEmpty()) continue

            val words = ArrayList<NativeLyricWord>(matches.size)
            for (index in matches.indices) {
                val match = matches[index]
                val wordStart = match.groupValues[1].toLongOrNull() ?: continue
                val wordDuration = match.groupValues[2].toLongOrNull() ?: continue
                val textStart = match.range.last + 1
                val textEnd = if (index + 1 < matches.size) matches[index + 1].range.first else rest.length
                val rawWord = rest.substring(textStart, textEnd)
                if (rawWord.isEmpty()) continue
                words.add(NativeLyricWord(rawWord, wordStart, wordStart + wordDuration))
            }
            if (words.isEmpty()) continue

            val line = NativeLyricLine(
                words = words,
                startTime = lineStart,
                endTime = lineStart + lineDuration,
                isBackground = detectBackgroundLine(words, detectBackground),
            )
            lines.add(line)
            if (!line.isBackground) {
                splitTrailingBackground(line, detectBackground)?.let { lines.add(it) }
            }
        }
        return lines
    }

    /**
     * 把译文行按时间对齐到主歌词行
     * @param mainLines - 主歌词行
     * @param transLines - 译文歌词行
     */
    private fun pairTranslation(
        mainLines: MutableList<NativeLyricLine>,
        transLines: List<NativeLyricLine>,
    ) {
        if (mainLines.isEmpty() || transLines.isEmpty()) return
        val usedMain = BooleanArray(mainLines.size)
        val usedTrans = BooleanArray(transLines.size)

        fun assign(mainIndex: Int, transIndex: Int) {
            usedMain[mainIndex] = true
            usedTrans[transIndex] = true
            val text = lineText(transLines[transIndex])
            if (isMeaningfulTranslation(text)) {
                mainLines[mainIndex].translatedLyric = text
            }
        }

        for (mode in listOf("agent", "voice", "background", "any")) {
            if (usedTrans.all { it } || usedMain.all { it }) return
            val groupCount = if (mode == "any") 1 else 2
            for (group in 0 until groupCount) {
                val mainGroup = ArrayList<Int>()
                for (index in mainLines.indices) {
                    if (usedMain[index]) continue
                    val isBg = mode != "any" && mainLines[index].isBackground
                    if ((if (group == 1) isBg else !isBg)) mainGroup.add(index)
                }
                val transGroup = ArrayList<Int>()
                for (index in transLines.indices) {
                    if (usedTrans[index]) continue
                    val isBg = mode != "any" && transLines[index].isBackground
                    if ((if (group == 1) isBg else !isBg)) transGroup.add(index)
                }
                if (mainGroup.isEmpty() || transGroup.isEmpty()) continue
                mainGroup.sortBy { mainLines[it].startTime }
                transGroup.sortBy { transLines[it].startTime }

                val pending = ArrayList<Int>()
                var exactIndex = 0
                for (transIndex in transGroup) {
                    val transStart = transLines[transIndex].startTime
                    while (exactIndex < mainGroup.size && mainLines[mainGroup[exactIndex]].startTime < transStart) {
                        exactIndex += 1
                    }
                    val candidate = mainGroup.getOrNull(exactIndex)
                    if (candidate != null && !usedMain[candidate] &&
                        mainLines[candidate].startTime == transStart
                    ) {
                        assign(candidate, transIndex)
                        exactIndex += 1
                    } else {
                        pending.add(transIndex)
                    }
                }
                if (pending.isEmpty()) continue

                for (transIndex in pending) {
                    if (usedTrans[transIndex]) continue
                    val transStart = transLines[transIndex].startTime
                    var bestMain = -1
                    var bestDiff = Long.MAX_VALUE
                    var bestStart = Long.MAX_VALUE
                    for (mainIndex in mainGroup) {
                        if (usedMain[mainIndex]) continue
                        val mainStart = mainLines[mainIndex].startTime
                        val diff = kotlin.math.abs(transStart - mainStart)
                        if (diff < bestDiff || (diff == bestDiff && mainStart < bestStart)) {
                            bestMain = mainIndex
                            bestDiff = diff
                            bestStart = mainStart
                        }
                    }
                    if (bestMain >= 0 && bestDiff <= TRANSLATION_ALIGN_TOLERANCE_MS) {
                        assign(bestMain, transIndex)
                    }
                }
            }
        }
    }

    /**
     * 规范化歌词行：空白收敛、行与词时间同步、连续背景行折叠、背景行时间对齐与微小重叠修正
     * @param lines - 待规范化的歌词行，原地修改
     */
    private fun normalizeLyricLines(lines: MutableList<NativeLyricLine>) {
        for (line in lines) {
            for (word in line.words) {
                word.text = WHITESPACE_RE.replace(word.text, " ")
            }
        }
        for (line in lines) {
            val words = line.words
            if (words.size == 1 && words[0].startTime == 0L && words[0].endTime == 0L &&
                (line.startTime != 0L || line.endTime != 0L)
            ) {
                words[0].startTime = line.startTime
                words[0].endTime = line.endTime
            } else if (words.isNotEmpty()) {
                line.startTime = words.first().startTime
                line.endTime = words.last().endTime
            }
        }

        var consecutiveBg = 0
        for (lineIndex in lines.indices) {
            val line = lines[lineIndex]
            if (line.isBackground) {
                if (lineIndex == 0 || ++consecutiveBg > 1) line.isBackground = false
            } else {
                consecutiveBg = 0
            }
        }

        for (lineIndex in lines.indices.reversed()) {
            val line = lines[lineIndex]
            if (line.isBackground) continue
            val bg = lines.getOrNull(lineIndex + 1) ?: continue
            if (!bg.isBackground) continue
            val allWords = (line.words + bg.words).filter { it.text.trim().isNotEmpty() }
            if (allWords.isEmpty()) continue
            var minStart = line.startTime
            var maxEnd = line.endTime
            for (word in allWords) {
                if (word.startTime < minStart) minStart = word.startTime
                if (word.endTime > maxEnd) maxEnd = word.endTime
            }
            minStart = minOf(minStart, bg.startTime)
            maxEnd = maxOf(maxEnd, bg.endTime)
            line.startTime = minStart
            bg.startTime = minStart
            line.endTime = maxEnd
            bg.endTime = maxEnd
        }

        for (lineIndex in 0 until lines.size - 1) {
            val line = lines[lineIndex]
            if (line.isBackground) continue
            var nextIndex = -1
            for (searchIndex in lineIndex + 1 until lines.size) {
                if (!lines[searchIndex].isBackground) {
                    nextIndex = searchIndex
                    break
                }
            }
            if (nextIndex == -1) continue
            val nextLine = lines[nextIndex]
            val overlap = line.endTime - nextLine.startTime
            if (overlap <= 0) continue
            val nextDuration = nextLine.endTime - nextLine.startTime
            if (overlap > 100 && overlap > nextDuration * 0.1) continue
            line.endTime = nextLine.startTime
            val attachedBg = lines.getOrNull(lineIndex + 1)
            if (attachedBg != null && attachedBg.isBackground) {
                attachedBg.endTime = nextLine.startTime
            }
        }
    }

    /**
     * 收口最后一行结束时间，避免异常时间戳越过曲目终点
     * @param lines - 歌词行
     * @param durationMs - 曲目时长，毫秒
     */
    private fun clampLastLineEnd(lines: List<NativeLyricLine>, durationMs: Long) {
        if (lines.isEmpty()) return
        val last = lines.last()
        val reasonable = if (durationMs > last.startTime) {
            durationMs
        } else {
            last.startTime + LAST_LINE_FALLBACK_MS
        }
        if (last.endTime <= reasonable) return
        last.endTime = reasonable
        val lastWord = last.words.lastOrNull()
        if (lastWord != null && lastWord.endTime > reasonable) lastWord.endTime = reasonable
    }

    /**
     * 取整行纯文本
     * @param line - 歌词行
     * @returns 拼接并去除首尾空白的文本
     */
    private fun lineText(line: NativeLyricLine): String =
        line.words.joinToString("") { it.text }.trim()

    /**
     * 判断译文是否包含有效内容
     * @param text - 译文文本
     * @returns 非占位、非声明类文本时为 true
     */
    private fun isMeaningfulTranslation(text: String): Boolean {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return false
        if (PLACEHOLDER_RE.matches(trimmed)) return false
        if (DISCLAIMER_KEYWORDS.any { trimmed.contains(it) }) return false
        return true
    }

    /**
     * 解析单个时间戳字符串为毫秒
     * @param min - 分钟
     * @param sec - 秒
     * @param ms - 小数部分（1-3 位）
     * @returns 毫秒数，按位数补零并截断到上限
     */
    private fun parseLyricTime(min: String, sec: String, ms: String): Long {
        val minutes = min.toLongOrNull() ?: 0L
        val seconds = sec.toLongOrNull() ?: 0L
        var millis = ms.toLongOrNull() ?: 0L
        when (ms.length) {
            1 -> millis *= 100
            2 -> millis *= 10
        }
        return minOf(minutes * 60_000L + seconds * 1_000L + millis, MAX_LYRIC_TIME_MS)
    }

    /**
     * 识别并剥离整行背景人声括号
     * @param words - 行内词片段，命中时原地剥离
     * @param enabled - 是否启用背景识别
     * @returns 命中时为 true
     */
    private fun detectBackgroundLine(
        words: MutableList<NativeLyricWord>,
        enabled: Boolean,
    ): Boolean {
        if (!enabled || words.isEmpty()) return false
        val fullText = words.joinToString("") { it.text }.trim()
        if (!isFullyEnclosedByParens(fullText)) return false
        if (stripParensAndPunctuation(fullText).isEmpty()) return false
        val originalStart = words.first().startTime
        val originalEnd = words.last().endTime
        val cleaned = stripParensFromWords(
            words.map { it.copy() }.toMutableList(),
            originalStart,
            originalEnd,
        ) ?: return false
        words.clear()
        words.addAll(cleaned)
        return true
    }

    /**
     * 把行尾括号片段拆分为独立背景行
     * @param line - 待拆分的歌词行，命中时原地修改主行
     * @param enabled - 是否启用背景识别
     * @returns 拆出的背景行，未命中时为 null
     */
    private fun splitTrailingBackground(
        line: NativeLyricLine,
        enabled: Boolean,
    ): NativeLyricLine? {
        if (!enabled) return null
        val words = line.words
        if (words.isEmpty()) return null
        if (words.size == 1) {
            val trimmed = words[0].text.trimEnd()
            val closeMatch = CLOSE_PAREN_RE.find(trimmed) ?: return null
            val closeIdx = closeMatch.range.first
            var depth = 0
            var openIdx = -1
            for (scanIndex in closeIdx downTo 0) {
                val char = trimmed[scanIndex]
                if (char == ')' || char == '）') {
                    depth += 1
                } else if (char == '(' || char == '（') {
                    depth -= 1
                    if (depth == 0) {
                        openIdx = scanIndex
                        break
                    }
                }
            }
            if (openIdx <= 0) return null
            val mainPart = trimmed.substring(0, openIdx).trimEnd()
            if (mainPart.isEmpty()) return null
            val bgPart = trimmed.substring(openIdx)
            val bgContent = stripParensAndPunctuation(bgPart)
            if (bgContent.isEmpty()) return null
            val prevChar = mainPart.last()
            if (HAN_RE.containsMatchIn(prevChar.toString()) && KANA_ONLY_RE.matches(bgContent)) {
                return null
            }
            words[0].text = mainPart
            return NativeLyricLine(
                words = mutableListOf(NativeLyricWord(bgContent, line.startTime, line.endTime)),
                startTime = line.startTime,
                endTime = line.endTime,
                isBackground = true,
            )
        }

        val lastWord = words.last()
        if (!CLOSE_PAREN_RE.containsMatchIn(lastWord.text)) return null
        var depth = 0
        var openIndex = -1
        var openCharIndex = -1
        outer@ for (index in words.indices.reversed()) {
            val wordText = words[index].text
            for (charIndex in wordText.indices.reversed()) {
                val char = wordText[charIndex]
                if (char == ')' || char == '）') {
                    depth += 1
                } else if (char == '(' || char == '（') {
                    depth -= 1
                    if (depth == 0) {
                        openIndex = index
                        openCharIndex = charIndex
                        break@outer
                    }
                }
            }
        }
        if (openIndex < 0) return null
        val boundaryWord = words[openIndex]
        val prefix = boundaryWord.text.substring(0, openCharIndex)
        val suffix = boundaryWord.text.substring(openCharIndex)
        val mainText = (
            words.subList(0, openIndex).joinToString("") { it.text } + prefix
            ).trimEnd()
        val bgText = stripParensAndPunctuation(
            suffix + words.subList(openIndex + 1, words.size).joinToString("") { it.text },
        )
        if (mainText.isEmpty() || bgText.isEmpty()) return null
        val prevChar = mainText.last()
        if (HAN_RE.containsMatchIn(prevChar.toString()) && KANA_ONLY_RE.matches(bgText)) {
            return null
        }

        val bgWords = words.subList(openIndex, words.size).map { it.copy() }.toMutableList()
        bgWords[0].text = suffix
        if (prefix.trim().isNotEmpty() && suffix.substring(1).trim().isEmpty()) {
            bgWords[0].startTime = boundaryWord.endTime
        }
        val originalBgStart = bgWords.first().startTime
        val originalBgEnd = bgWords.last().endTime
        val cleaned = stripParensFromWords(bgWords, originalBgStart, originalBgEnd) ?: return null

        val mainWords = words.subList(0, openIndex).filter { it.text != "" }.toMutableList()
        if (prefix.trim().isNotEmpty()) {
            mainWords.add(boundaryWord.copy(text = prefix.trimEnd()))
        }
        if (mainWords.isEmpty()) return null
        line.words = mainWords
        line.endTime = mainWords.last().endTime
        return NativeLyricLine(
            words = cleaned,
            startTime = cleaned.first().startTime,
            endTime = cleaned.last().endTime,
            isBackground = true,
        )
    }

    /**
     * 剥除文本两端的括号、尾随语气标点与空白
     * @param text - 原始文本
     * @returns 清理后的内容
     */
    private fun stripParensAndPunctuation(text: String): String =
        LEADING_PARENS_RE.replaceFirst(text, "")
            .replace(CLOSE_PAREN_RE, "")
            .trim()

    /**
     * 判断文本是否被单一对外部括号完整包裹
     * @param text - 已 trim 的文本
     * @returns 完整包裹且尾部只有标点时为 true
     */
    private fun isFullyEnclosedByParens(text: String): Boolean {
        val trimmed = text.trim()
        if (!trimmed.startsWith("(") && !trimmed.startsWith("（")) return false
        var depth = 0
        var firstCloseAtEnd = -1
        for (charIndex in trimmed.indices) {
            val char = trimmed[charIndex]
            if (char == '(' || char == '（') {
                depth += 1
            } else if (char == ')' || char == '）') {
                depth -= 1
                if (depth < 0) return false
                if (depth == 0) {
                    val remaining = trimmed.substring(charIndex + 1)
                    if (TRAILING_PUNCT_ONLY_RE.matches(remaining)) {
                        firstCloseAtEnd = charIndex
                        break
                    }
                    return false
                }
            }
        }
        return depth == 0 && firstCloseAtEnd != -1
    }

    /**
     * 剥除单词数组首尾的包裹括号并修补时间范围
     * @param words - 待清理词片段
     * @param originalStartTime - 原始起始时间
     * @param originalEndTime - 原始结束时间
     * @returns 清理后的词片段，全部为空时为 null
     */
    private fun stripParensFromWords(
        words: MutableList<NativeLyricWord>,
        originalStartTime: Long,
        originalEndTime: Long,
    ): MutableList<NativeLyricWord>? {
        for (word in words) {
            if (OPEN_PAREN_RE.containsMatchIn(word.text)) {
                word.text = OPEN_PAREN_RE.replaceFirst(word.text, "")
                break
            }
        }
        for (word in words.reversed()) {
            if (CLOSE_PAREN_RE.containsMatchIn(word.text)) {
                word.text = CLOSE_PAREN_RE.replaceFirst(word.text, "")
                break
            }
        }
        val cleaned = words.filter { it.text != "" }.toMutableList()
        if (cleaned.isEmpty()) return null
        cleaned.first().startTime = minOf(cleaned.first().startTime, originalStartTime)
        cleaned.last().endTime = maxOf(cleaned.last().endTime, originalEndTime)
        return cleaned
    }
}
