package com.splayer.next.overlay

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class OverlayPillPolicyTest {
    private val measure: (String) -> Float = { it.length * 10f }

    @Test
    fun maxWidthIsNinetyPercentOfCurrentScreenWidth() {
        assertEquals(972, OverlayPillPolicy.maxWidthPx(1080))
        assertEquals(2160, OverlayPillPolicy.maxWidthPx(2400))
        assertEquals(900, OverlayPillPolicy.maxWidthPx(1000))
        assertEquals(0, OverlayPillPolicy.maxWidthPx(0))
        assertEquals(0, OverlayPillPolicy.maxWidthPx(-100))
        assertTrue(OverlayPillPolicy.maxWidthPx(1920) * 10 <= 1920 * 9)
    }

    @Test
    fun textThatFitsKeepsOriginalContent() {
        assertEquals("解锁", OverlayPillPolicy.ellipsize("解锁", 100f, measure))
        assertEquals("12345", OverlayPillPolicy.ellipsize("12345", 50f, measure))
    }

    @Test
    fun longTextIsTruncatedWithThreeDotsWithinWidth() {
        val text = "请回到应用内关闭锁定窗口开关后继续拖动歌词"
        val maxWidth = 120f
        val result = OverlayPillPolicy.ellipsize(text, maxWidth, measure)
        assertTrue(result.endsWith("..."))
        assertTrue(measure(result) <= maxWidth)
        // 再多放一个原文字符就会超宽，说明截断位置已经取到最长可容纳前缀
        val prefixLength = result.length - 3
        assertTrue(measure(text.substring(0, prefixLength + 1) + "...") > maxWidth)
    }

    @Test
    fun ellipsizeDoesNotSplitSurrogatePairs() {
        val text = "😀😀😀😀😀😀"
        val measureEmoji: (String) -> Float = { s -> s.codePointCount(0, s.length) * 10f }
        val result = OverlayPillPolicy.ellipsize(text, 50f, measureEmoji)
        assertEquals("😀😀...", result)
        assertEquals(5, result.codePointCount(0, result.length))
    }

    @Test
    fun ellipsisThatCannotFitReturnsEmptyText() {
        assertEquals("", OverlayPillPolicy.ellipsize("很长很长的文案", 20f, measure))
        assertEquals("", OverlayPillPolicy.ellipsize("abc", 0f, measure))
        assertEquals("", OverlayPillPolicy.ellipsize("", 100f, measure))
    }

    @Test
    fun pillWidthIncludingPaddingStaysWithinNinetyPercent() {
        val screenWidth = 1080
        val padding = 2 * 14 * 3
        val maxWidth = OverlayPillPolicy.maxWidthPx(screenWidth)
        val maxTextWidth = maxWidth - padding
        val measurePx: (String) -> Float = { it.length * 40f }
        val text = "请回到 App 内关闭锁定窗口开关，解锁后即可继续拖动歌词位置"
        val fitted = OverlayPillPolicy.ellipsize(text, maxTextWidth.toFloat(), measurePx)
        val pillWidth = minOf(maxWidth.toFloat(), measurePx(fitted) + padding)
        assertTrue(fitted.endsWith("..."))
        assertTrue(pillWidth <= screenWidth * 0.9f)
        assertTrue(pillWidth <= maxWidth)
    }
}
