package com.splayer.next.overlay

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LyricScrollPolicyTest {
    private val bounds = floatArrayOf(0f, 30f, 60f, 90f)

    @Test
    fun interpolateIsContinuousAndEased() {
        assertEquals(0f, LyricScrollPolicy.interpolate(0f, 100f, 0f), 0f)
        assertEquals(100f, LyricScrollPolicy.interpolate(0f, 100f, 1f), 0f)
        // 半程走 75%，且停在字形边界之间，说明过渡期间没有被量化成整字跳变
        val mid = LyricScrollPolicy.interpolate(0f, 100f, 0.5f)
        assertEquals(75f, mid, 0.001f)
        assertTrue(mid > 60f && mid < 90f)
        val samples = (0..100).map { LyricScrollPolicy.interpolate(10f, 50f, it / 100f) }
        for (index in 1 until samples.size) {
            assertTrue(samples[index] >= samples[index - 1])
        }
        assertEquals(10f, LyricScrollPolicy.interpolate(10f, 50f, -1f), 0f)
        assertEquals(50f, LyricScrollPolicy.interpolate(10f, 50f, 2f), 0f)
    }

    @Test
    fun snapUpAndSnapDownUseGlyphBoundaries() {
        assertEquals(0f, LyricScrollPolicy.snapUp(-5f, bounds), 0f)
        assertEquals(30f, LyricScrollPolicy.snapUp(1f, bounds), 0f)
        assertEquals(60f, LyricScrollPolicy.snapUp(60f, bounds), 0f)
        assertEquals(90f, LyricScrollPolicy.snapUp(200f, bounds), 0f)
        assertEquals(0f, LyricScrollPolicy.snapDown(-5f, bounds), 0f)
        assertEquals(30f, LyricScrollPolicy.snapDown(59.9f, bounds), 0f)
        assertEquals(90f, LyricScrollPolicy.snapDown(200f, bounds), 0f)
    }

    @Test
    fun emptyGlyphTableFallsBackToZero() {
        assertEquals(0f, LyricScrollPolicy.snapUp(12f, FloatArray(0)), 0f)
        assertEquals(0f, LyricScrollPolicy.snapDown(12f, FloatArray(0)), 0f)
        assertEquals(0f, LyricScrollPolicy.maxAlignedOffset(FloatArray(0), 100f), 0f)
    }

    @Test
    fun maxAlignedOffsetKeepsLastGlyphFullyVisible() {
        assertEquals(60f, LyricScrollPolicy.maxAlignedOffset(bounds, 40f), 0f)
        assertEquals(90f, LyricScrollPolicy.maxAlignedOffset(bounds, 20f), 0f)
        assertEquals(0f, LyricScrollPolicy.maxAlignedOffset(bounds, 90f), 0f)
        assertEquals(0f, LyricScrollPolicy.maxAlignedOffset(bounds, 200f), 0f)
        assertEquals(0f, LyricScrollPolicy.maxAlignedOffset(floatArrayOf(0f), 100f), 0f)
    }

    @Test
    fun followOffsetMovesContinuouslyAfterTrigger() {
        // 视口 100、触发比例 0.62：62px 之前不动，之后每多唱 1px 就多滚 1px
        assertEquals(0f, LyricScrollPolicy.followOffset(62f, 100f, 0.62f, 80f), 0f)
        assertEquals(1f, LyricScrollPolicy.followOffset(63f, 100f, 0.62f, 80f), 0f)
        assertEquals(10.5f, LyricScrollPolicy.followOffset(72.5f, 100f, 0.62f, 80f), 0f)
        assertEquals(80f, LyricScrollPolicy.followOffset(500f, 100f, 0.62f, 80f), 0f)
    }

    @Test
    fun followOffsetStaysZeroWhenContentFits() {
        assertEquals(0f, LyricScrollPolicy.followOffset(90f, 100f, 0.62f, 0f), 0f)
        assertEquals(0f, LyricScrollPolicy.followOffset(90f, 0f, 0.62f, 50f), 0f)
    }

    @Test
    fun marqueeStartsAfterHoldThenMovesOnlyTowardLineEnd() {
        val samples = (0L..5000L step 50L).map {
            LyricScrollPolicy.marqueeOffset(it, 300f, 100f, 700L)
        }
        assertEquals(0f, samples.first(), 0f)
        assertEquals(0f, LyricScrollPolicy.marqueeOffset(700L, 300f, 100f, 700L), 0f)
        assertEquals(150f, LyricScrollPolicy.marqueeOffset(2200L, 300f, 100f, 700L), 0.001f)
        assertEquals(300f, LyricScrollPolicy.marqueeOffset(3700L, 300f, 100f, 700L), 0f)
        assertEquals(300f, LyricScrollPolicy.marqueeOffset(90000L, 300f, 100f, 700L), 0f)
        for (index in 1 until samples.size) assertTrue(samples[index] >= samples[index - 1])
    }

    @Test
    fun marqueeStaysAtStartWithoutScrollableDistance() {
        assertEquals(0f, LyricScrollPolicy.marqueeOffset(5000L, 0f, 100f, 700L), 0f)
        assertEquals(0f, LyricScrollPolicy.marqueeOffset(5000L, 300f, 0f, 700L), 0f)
        assertEquals(0f, LyricScrollPolicy.marqueeOffset(5000L, 300f, 100f, 9000L), 0f)
    }

    @Test
    fun settledWindowDropsPartialGlyphAtBottom() {
        // 视口 70、从 30 开始：30+70=100，最后一个完整字止于 90，底部留白 10px
        val window = LyricScrollPolicy.visibleGlyphWindow(bounds, 30f, 70f)
        assertEquals(30f, window.start, 0f)
        assertEquals(90f, window.end, 0f)
        assertTrue(window.end - window.start <= 70f)
    }

    @Test
    fun settledWindowAlignsTopDownAndShowsWholeGlyphs() {
        val window = LyricScrollPolicy.visibleGlyphWindow(bounds, 44f, 70f)
        assertEquals(30f, window.start, 0f)
        assertEquals(90f, window.end, 0f)
    }

    @Test
    fun settledWindowCanBeEmptyWhenViewportIsSmallerThanGlyph() {
        val window = LyricScrollPolicy.visibleGlyphWindow(bounds, 30f, 20f)
        assertEquals(30f, window.start, 0f)
        assertEquals(30f, window.end, 0f)
    }
}
