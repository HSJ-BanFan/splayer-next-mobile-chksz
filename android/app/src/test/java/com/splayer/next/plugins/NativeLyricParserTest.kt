package com.splayer.next.plugins

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * 原生 LRC / YRC 解析器单元测试与跨语言黄金夹具校验
 */
class NativeLyricParserTest {
    @Test
    fun matchesSharedCrossLanguageGoldenFixtures() {
        val fixture = loadSharedGolden()
        val cases = fixture.getJSONArray("cases")
        assertTrue(cases.length() >= 5)
        for (index in 0 until cases.length()) {
            val case = cases.getJSONObject(index)
            val name = case.getString("name")
            val payload = NativeLyricPayload(
                content = case.getString("content"),
                format = case.getString("format"),
                translation = case.optString("translation", "").takeIf { it.isNotBlank() },
            )
            val actual = NativeLyricParser.parse(payload, case.getLong("trackDurationMs"))
            val expected = case.getJSONArray("expected")
            assertEquals("$name 行数不一致", expected.length(), actual.size)
            for (lineIndex in 0 until expected.length()) {
                val want = expected.getJSONObject(lineIndex)
                val got = actual[lineIndex]
                assertEquals("$name[$lineIndex].startTime", want.getLong("startTime"), got.startTime)
                assertEquals("$name[$lineIndex].endTime", want.getLong("endTime"), got.endTime)
                assertEquals("$name[$lineIndex].text", want.getString("text"), got.text)
                assertEquals(
                    "$name[$lineIndex].translatedText",
                    want.getString("translatedText"),
                    got.translatedText,
                )
                assertEquals(
                    "$name[$lineIndex].isBackground",
                    want.getBoolean("isBackground"),
                    got.isBackground,
                )
            }
        }
    }

    @Test
    fun parsesMultiTimestampLinesAndCentisecondMillisecondFormats() {
        val marks = NativeLyricParser.parse(
            NativeLyricPayload(
                content = "[00:01.0]A\n[00:03.00][00:05.500]B",
                format = "lrc",
            ),
            durationMs = 9_000L,
        )
        assertEquals(3, marks.size)
        assertEquals(1_000L to 3_000L, marks[0].startTime to marks[0].endTime)
        assertEquals("A", marks[0].text)
        assertEquals(3_000L to 5_500L, marks[1].startTime to marks[1].endTime)
        assertEquals("B", marks[1].text)
        assertEquals(5_500L to 9_000L, marks[2].startTime to marks[2].endTime)
        assertEquals("B", marks[2].text)
    }

    @Test
    fun pairsTranslationsWithinToleranceAndFallsBackWhenMissing() {
        val marks = NativeLyricParser.parse(
            NativeLyricPayload(
                content = "[00:01.00]One\n[00:03.00]Two",
                format = "lrc",
                translation = "[00:01.20]一\n[00:04.00]超出容差",
            ),
            durationMs = 8_000L,
        )
        assertEquals(2, marks.size)
        assertEquals("One", marks[0].text)
        assertEquals("一", marks[0].translatedText)
        assertEquals("Two", marks[1].text)
        assertEquals("Two", marks[1].translatedText)
    }

    @Test
    fun detectsWrappedAndTrailingBackgroundLines() {
        val trailing = NativeLyricParser.parse(
            NativeLyricPayload(
                content = "[00:00.00]Main line\n[00:02.00]Echo line (echo part)\n[00:05.00]Next",
                format = "lrc",
            ),
            durationMs = 8_000L,
        )
        assertEquals(4, trailing.size)
        assertEquals("Echo line", trailing[1].text)
        assertFalse(trailing[1].isBackground)
        assertEquals("echo part", trailing[2].text)
        assertTrue(trailing[2].isBackground)
        assertEquals(2_000L, trailing[2].startTime)
        assertEquals(5_000L, trailing[2].endTime)

        val wrapped = NativeLyricParser.parse(
            NativeLyricPayload(
                content = "[00:00.00]Main line\n[00:02.00]（Background vocal）\n[00:05.00]Next",
                format = "lrc",
            ),
            durationMs = 8_000L,
        )
        assertEquals(3, wrapped.size)
        assertEquals("Background vocal", wrapped[1].text)
        assertTrue(wrapped[1].isBackground)
        assertEquals(0L, wrapped[1].startTime)
        assertEquals(5_000L, wrapped[1].endTime)
    }

    @Test
    fun keepsJapaneseFuriganaInsideMainLineWithoutSplittingBackground() {
        val marks = NativeLyricParser.parse(
            NativeLyricPayload(
                content = "[00:00.00]君の名（きみのな）",
                format = "lrc",
            ),
            durationMs = 5_000L,
        )
        assertEquals(1, marks.size)
        assertEquals("君の名（きみのな）", marks[0].text)
        assertFalse(marks[0].isBackground)
    }

    @Test
    fun rendersInterludePlaceholderAndTruncatesAtFortyChars() {
        val longLine = "A".repeat(50)
        val marks = NativeLyricParser.parse(
            NativeLyricPayload(
                content = "[00:00.00]$longLine\n[00:03.00]\n[00:06.00]End",
                format = "lrc",
            ),
            durationMs = 9_000L,
        )
        assertEquals(3, marks.size)
        assertEquals("A".repeat(40), marks[0].text)
        assertEquals(3_000L to 6_000L, marks[1].startTime to marks[1].endTime)
        assertEquals(NOTIFICATION_INTERLUDE_TEXT, marks[1].text)
        assertEquals(NOTIFICATION_INTERLUDE_TEXT, marks[1].translatedText)
        assertEquals("End", marks[2].text)
    }

    @Test
    fun parsesYrcWordTimingAndFallsBackFromBrokenYrcToLrc() {
        val yrc = NativeLyricParser.parse(
            NativeLyricPayload(
                content = "[1000,1500](1000,300,0)你(1300,200,0)好",
                format = "yrc",
            ),
            durationMs = 5_000L,
        )
        assertEquals(1, yrc.size)
        assertEquals(1_000L to 1_500L, yrc[0].startTime to yrc[0].endTime)
        assertEquals("你好", yrc[0].text)

        val fallback = NativeLyricParser.parse(
            NativeLyricPayload(
                content = "[1000,1500]not word timed",
                format = "yrc",
                fallbackContent = "[00:02.00]Fallback line",
            ),
            durationMs = 5_000L,
        )
        assertEquals(1, fallback.size)
        assertEquals(2_000L to 5_000L, fallback[0].startTime to fallback[0].endTime)
        assertEquals("Fallback line", fallback[0].text)
    }

    @Test
    fun rejectsEmptyMalformedInstrumentalAndInterludeOnlyLyrics() {
        assertTrue(
            NativeLyricParser.parse(NativeLyricPayload("", "lrc"), 10_000L).isEmpty(),
        )
        assertTrue(
            NativeLyricParser.parse(
                NativeLyricPayload("not a lyric\n[bad:tag]\n{not json}", "lrc"),
                10_000L,
            ).isEmpty(),
        )
        assertTrue(
            NativeLyricParser.parse(
                NativeLyricPayload("[00:00.00]纯音乐，请欣赏", "lrc"),
                10_000L,
            ).isEmpty(),
        )
        assertTrue(
            NativeLyricParser.parse(
                NativeLyricPayload("[00:03.00]", "lrc"),
                10_000L,
            ).isEmpty(),
        )
    }

    @Test
    fun detectsLyricFormatFromContent() {
        assertEquals(
            "yrc",
            NativeLyricParser.detectLyricFormat("[1000,1000](1000,500,0)Hi"),
        )
        assertEquals("lrc", NativeLyricParser.detectLyricFormat("[00:01.00]Hi"))
    }

    private fun loadSharedGolden(): JSONObject {
        val repoRoot = System.getProperty("splayer.repoRoot")
        val candidates = ArrayList<File>()
        if (!repoRoot.isNullOrBlank()) {
            candidates.add(File(repoRoot, "shared/fixtures/notification-lyric-timeline-golden.json"))
        }
        candidates.add(File("../../shared/fixtures/notification-lyric-timeline-golden.json"))
        candidates.add(File("../shared/fixtures/notification-lyric-timeline-golden.json"))
        candidates.add(File("shared/fixtures/notification-lyric-timeline-golden.json"))
        val file = candidates.firstOrNull { it.isFile }
            ?: error("找不到共享黄金夹具 notification-lyric-timeline-golden.json")
        return JSONObject(file.readText(Charsets.UTF_8))
    }
}
