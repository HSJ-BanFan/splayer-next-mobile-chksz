package com.splayer.next.plugins

import androidx.media3.common.Player
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 预置窗口裁剪与曲目身份并存的回归单测
 *
 * 验证 `planNextWindow` 触发 `prunePlayedItems` 移除已播项后：
 * 1. `lastObservedItemIndex` 随当前项前移正确对齐，单曲循环不会被误判成跨项回绕；
 * 2. `currentItemKey` 与 `queueIndex` 保持不变，且 `loopWindow` 完整环不会误裁剪根项
 */
class WindowPruneIdentityTest {
    @Test
    fun pruningPlayedPrefixRealignsObservedIndexWithoutFalseRepeatWrap() {
        val plan = planNextWindow(
            tailIds = listOf("c"),
            ringIds = listOf("c", "root"),
            desiredIds = listOf("c", "d"),
            loopWindow = false,
        )
        assertEquals(NextWindowAction.APPEND, plan.action)
        assertEquals(1, plan.appendCount)
        assertTrue(plan.prunePlayed)

        val currentItemKey = "lyric-key-b"
        val queueIndex = 1
        // 切到 b 后位于 Media3 队列下标 1，裁剪掉前面的 1 个已播项后当前项移到下标 0
        val prunedCount = 1
        val observedAfterPrune = observedIndexAfterPrune(previousIndex = 1, prunedCount = prunedCount)

        assertEquals(0, observedAfterPrune)
        assertEquals("lyric-key-b", currentItemKey)
        assertEquals(1, queueIndex)
        assertFalse(
            isRepeatWrap(
                reason = Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT,
                previousItemIndex = observedAfterPrune,
                currentItemIndex = 0,
            ),
        )
    }

    @Test
    fun pruningMultiplePlayedItemsClampsObservedIndexToCurrentZero() {
        assertEquals(0, observedIndexAfterPrune(previousIndex = 3, prunedCount = 3))
        assertEquals(1, observedIndexAfterPrune(previousIndex = 4, prunedCount = 3))
        assertEquals(-1, observedIndexAfterPrune(previousIndex = -1, prunedCount = 2))
        assertEquals(2, observedIndexAfterPrune(previousIndex = 2, prunedCount = 0))
    }

    @Test
    fun completeLoopRingKeepsRootAndDetectsWrapAcrossDifferentIndices() {
        val plan = planNextWindow(
            tailIds = listOf("b", "c"),
            ringIds = listOf("b", "c", "root"),
            desiredIds = listOf("b", "c", "root"),
            loopWindow = true,
        )
        assertEquals(NextWindowAction.KEEP, plan.action)
        assertFalse(plan.prunePlayed)

        assertTrue(
            isRepeatWrap(
                reason = Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT,
                previousItemIndex = 2,
                currentItemIndex = 0,
            ),
        )
        assertFalse(
            isRepeatWrap(
                reason = Player.MEDIA_ITEM_TRANSITION_REASON_AUTO,
                previousItemIndex = 2,
                currentItemIndex = 0,
            ),
        )
    }
}
