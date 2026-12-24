package com.splayer.next.overlay

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OverlayLyricLayoutPolicyTest {
    /** 长短句的竖列必须保留同一用户字号 */
    @Test
    fun longAndShortColumnsKeepConfiguredFontSize() {
        val short = OverlayLyricLayoutPolicy.column("短句", 36f)
        val long = OverlayLyricLayoutPolicy.column("长".repeat(200), 36f)

        assertEquals(36f, short.fontSizeSp, 0f)
        assertEquals(36f, long.fontSizeSp, 0f)
        assertEquals(short.fontSizeSp, long.fontSizeSp, 0f)
        assertEquals(2, short.chars.size)
        assertEquals(200, long.chars.size)
    }

    /** 双列中的下一句不能按本列长度另算字号 */
    @Test
    fun nextLineDoesNotShrinkItsOwnFont() {
        val current = OverlayLyricLayoutPolicy.column("长".repeat(120), 32f)
        val next = OverlayLyricLayoutPolicy.column("下一句同样很长".repeat(30), 32f)

        assertEquals(32f, current.fontSizeSp, 0f)
        assertEquals(32f, next.fontSizeSp, 0f)
        assertTrue(next.chars.size > current.chars.size)
    }

    /** 竖排有可用译文时占用下一句槽位并沿用同一用户字号 */
    @Test
    fun verticalTranslationReplacesNextLineAtSameFontSize() {
        val next = OverlayLyricLayoutPolicy.column("下一句", 40f)
        val translated = requireNotNull(
            OverlayLyricLayoutPolicy.secondColumn(
                translation = " 翻 译 文 本 ",
                nextLineText = "下一句",
                showTranslation = true,
                doubleLine = true,
                configuredFontSizeSp = 40f,
            ),
        )

        assertTrue(translated.isTranslation)
        assertEquals(listOf('翻', '译', '文', '本'), translated.column.chars)
        assertEquals(next.fontSizeSp, translated.column.fontSizeSp, 0f)
    }

    /** 关闭翻译时竖排第二列仍按原规则显示下一句 */
    @Test
    fun verticalNextLineReturnsWhenTranslationIsDisabled() {
        val next = requireNotNull(
            OverlayLyricLayoutPolicy.secondColumn(
                translation = "译文",
                nextLineText = " 下 一 句 ",
                showTranslation = false,
                doubleLine = true,
                configuredFontSizeSp = 40f,
            ),
        )

        assertFalse(next.isTranslation)
        assertEquals(listOf('下', '一', '句'), next.column.chars)
        assertEquals(40f, next.column.fontSizeSp, 0f)
    }

    /** 空白译文不占位，第二列回退到下一句 */
    @Test
    fun verticalBlankTranslationFallsBackToNextLine() {
        val next = requireNotNull(
            OverlayLyricLayoutPolicy.secondColumn(
                translation = " \n\u3000 ",
                nextLineText = "下一句",
                showTranslation = true,
                doubleLine = true,
                configuredFontSizeSp = 40f,
            ),
        )

        assertFalse(next.isTranslation)
        assertEquals(listOf('下', '一', '句'), next.column.chars)
    }

    /** 译文独立于双行开关，关闭下一句时仍可显示 */
    @Test
    fun verticalTranslationDoesNotDependOnDoubleLine() {
        val translated = requireNotNull(
            OverlayLyricLayoutPolicy.secondColumn(
                translation = "译文",
                nextLineText = "下一句",
                showTranslation = true,
                doubleLine = false,
                configuredFontSizeSp = 40f,
            ),
        )

        assertTrue(translated.isTranslation)
        assertEquals(listOf('译', '文'), translated.column.chars)
        assertNull(
            OverlayLyricLayoutPolicy.secondColumn(
                translation = "",
                nextLineText = "下一句",
                showTranslation = true,
                doubleLine = false,
                configuredFontSizeSp = 40f,
            ),
        )
    }

    /** 没有译文且下一句为空时不产生占位列 */
    @Test
    fun verticalSecondColumnAbsentWithoutUsableContent() {
        assertNull(
            OverlayLyricLayoutPolicy.secondColumn(
                translation = "",
                nextLineText = null,
                showTranslation = true,
                doubleLine = true,
                configuredFontSizeSp = 40f,
            ),
        )
        assertNull(
            OverlayLyricLayoutPolicy.secondColumn(
                translation = "",
                nextLineText = " \n\u3000 ",
                showTranslation = true,
                doubleLine = true,
                configuredFontSizeSp = 40f,
            ),
        )
    }

    /** 配置的列高优先，未配置时回退到屏幕可见比例 */
    @Test
    fun configuredViewportWinsAndMissingCapUsesScreenFallback() {
        assertEquals(480, OverlayLyricLayoutPolicy.viewportPx(480, 2400))
        assertEquals(2016, OverlayLyricLayoutPolicy.viewportPx(0, 2400))
        assertTrue(OverlayLyricLayoutPolicy.viewportPx(0, 2400) > 0)
        assertEquals(0, OverlayLyricLayoutPolicy.viewportPx(0, 0))
    }

    /** 仅锁定标志变化时走轻量触摸状态更新 */
    @Test
    fun lockedEchoOnlyTouchesWindowFlags() {
        val unlocked = OverlayStyle(fontSize = 34f, vertical = true, maxHeight = 480)
        val locked = unlocked.copy(locked = true)

        assertEquals(OverlayStyleUpdate.TOUCH_ONLY, classifyOverlayStyleUpdate(unlocked, locked))
        assertEquals(OverlayStyleUpdate.TOUCH_ONLY, classifyOverlayStyleUpdate(locked, unlocked))
        assertEquals(OverlayStyleUpdate.NONE, classifyOverlayStyleUpdate(locked, locked.copy()))
    }

    /** 字号或高度等排版字段变化仍须完整重排 */
    @Test
    fun layoutChangesStillRequireFullRedraw() {
        val original = OverlayStyle(fontSize = 34f, vertical = true, maxHeight = 480)

        assertEquals(
            OverlayStyleUpdate.FULL,
            classifyOverlayStyleUpdate(original, original.copy(fontSize = 30f)),
        )
        assertEquals(
            OverlayStyleUpdate.FULL,
            classifyOverlayStyleUpdate(original, original.copy(maxHeight = 720)),
        )
    }
}
