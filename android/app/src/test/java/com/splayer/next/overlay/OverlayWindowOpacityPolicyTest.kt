package com.splayer.next.overlay

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class OverlayWindowOpacityPolicyTest {
    @Test
    fun lockedWindowAlphaUsesSystemThreshold() {
        assertEquals(0.8f, OverlayWindowOpacityPolicy.lockedWindowAlpha(0.8f), 0f)
        assertEquals(0.65f, OverlayWindowOpacityPolicy.lockedWindowAlpha(0.65f), 0f)
    }

    @Test
    fun lockedWindowAlphaStaysWithinValidRange() {
        assertEquals(0f, OverlayWindowOpacityPolicy.lockedWindowAlpha(-0.2f), 0f)
        assertEquals(0f, OverlayWindowOpacityPolicy.lockedWindowAlpha(0f), 0f)
        assertEquals(1f, OverlayWindowOpacityPolicy.lockedWindowAlpha(1.4f), 0f)
    }

    @Test
    fun missingOrInvalidThresholdFallsBackToSafeWindowAlpha() {
        assertEquals(0.8f, OverlayWindowOpacityPolicy.SAFE_WINDOW_ALPHA, 0f)
        assertEquals(
            OverlayWindowOpacityPolicy.SAFE_WINDOW_ALPHA,
            OverlayWindowOpacityPolicy.lockedWindowAlpha(null),
            0f,
        )
        assertEquals(
            OverlayWindowOpacityPolicy.SAFE_WINDOW_ALPHA,
            OverlayWindowOpacityPolicy.lockedWindowAlpha(Float.NaN),
            0f,
        )
        assertEquals(
            OverlayWindowOpacityPolicy.SAFE_WINDOW_ALPHA,
            OverlayWindowOpacityPolicy.lockedWindowAlpha(Float.POSITIVE_INFINITY),
            0f,
        )
        assertEquals(
            OverlayWindowOpacityPolicy.SAFE_WINDOW_ALPHA,
            OverlayWindowOpacityPolicy.lockedWindowAlpha(Float.NEGATIVE_INFINITY),
            0f,
        )
    }

    @Test
    fun contentAlphaNeverExceedsOneWhenCompensating() {
        assertEquals(1f, OverlayWindowOpacityPolicy.contentAlpha(1f, 0.8f), 0f)
        assertEquals(1f, OverlayWindowOpacityPolicy.contentAlpha(0.95f, 0.6f), 0f)
        assertTrue(OverlayWindowOpacityPolicy.contentAlpha(1f, 0.8f) <= 1f)
    }

    @Test
    fun pausedBrightnessIsPreservedWithinThreshold() {
        val pausedUnlocked = 0.72f
        val content = OverlayWindowOpacityPolicy.contentAlpha(pausedUnlocked, 0.8f)
        assertEquals(0.9f, content, 0.0001f)
        assertEquals(pausedUnlocked, 0.8f * content, 0.0001f)
    }

    @Test
    fun userOpacityWithinThresholdIsPreserved() {
        val opacity = 0.5f
        val content = OverlayWindowOpacityPolicy.contentAlpha(opacity, 0.8f)
        assertEquals(0.625f, content, 0.0001f)
        assertEquals(opacity, 0.8f * content, 0.0001f)
    }

    @Test
    fun unlockedWindowKeepsDesiredContentAlpha() {
        assertEquals(1f, OverlayWindowOpacityPolicy.contentAlpha(1f, 1f), 0f)
        assertEquals(0.72f, OverlayWindowOpacityPolicy.contentAlpha(0.72f, 1f), 0f)
        assertEquals(0.15f, OverlayWindowOpacityPolicy.contentAlpha(0.15f, 1f), 0f)
    }

    @Test
    fun transparentWindowDoesNotProduceInvalidContentAlpha() {
        assertEquals(0f, OverlayWindowOpacityPolicy.contentAlpha(1f, 0f), 0f)
        assertEquals(0f, OverlayWindowOpacityPolicy.contentAlpha(1f, -0.5f), 0f)
        assertEquals(0f, OverlayWindowOpacityPolicy.contentAlpha(Float.NaN, 0.8f), 0f)
    }
}
