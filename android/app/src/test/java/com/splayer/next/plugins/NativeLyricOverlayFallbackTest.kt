package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * 浮窗原生预取歌词兜底转换测试
 */
class NativeLyricOverlayFallbackTest {
    @Test
    fun filtersBackgroundLinesAppliesOffsetAndKeepsTranslation() {
        val timeline = NotificationLyricTimeline(
            marks = listOf(
                NotificationLyricMark(
                    startTime = 1_000L,
                    endTime = 3_000L,
                    text = "Original",
                    isBackground = false,
                    translatedText = "译文",
                ),
                NotificationLyricMark(
                    startTime = 1_000L,
                    endTime = 3_000L,
                    text = "Echo",
                    isBackground = true,
                    translatedText = "Echo",
                ),
                NotificationLyricMark(
                    startTime = 3_000L,
                    endTime = 5_000L,
                    text = "Next",
                    isBackground = false,
                    translatedText = "Next",
                ),
            ),
            offsetMs = 250L,
        )

        val overlay = buildNativeOverlayTimeline(timeline, title = "Song", artist = "Artist")

        assertEquals("Song", overlay?.title)
        assertEquals("Artist", overlay?.artist)
        assertEquals(2, overlay?.lines?.size)
        assertEquals(750L, overlay?.lines?.first()?.startTime)
        assertEquals(2_750L, overlay?.lines?.first()?.endTime)
        assertEquals("Original", overlay?.lines?.first()?.text)
        assertEquals("译文", overlay?.lines?.first()?.translation)
        assertEquals("", overlay?.lines?.last()?.translation)
    }

    @Test
    fun returnsNullWhenOnlyBackgroundOrEmptyLinesExist() {
        val backgroundOnly = NotificationLyricTimeline(
            marks = listOf(
                NotificationLyricMark(0L, 1_000L, "Echo", true, "Echo"),
                NotificationLyricMark(1_000L, 2_000L, "", false, ""),
            ),
            offsetMs = 0L,
        )

        assertNull(buildNativeOverlayTimeline(backgroundOnly, "Song", "Artist"))
    }
}
