package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 预置播放窗口更新计划测试 */
class NextWindowPlannerTest {
    @Test
    fun appendsMissingPrefixItemsAndPrunesPlayedItems() {
        val plan = planNextWindow(
            tailIds = listOf("b", "c"),
            ringIds = listOf("b", "c"),
            desiredIds = listOf("b", "c", "d"),
            loopWindow = false,
        )

        assertEquals(NextWindowAction.APPEND, plan.action)
        assertEquals(1, plan.appendCount)
        assertTrue(plan.prunePlayed)
    }

    @Test
    fun appendsNothingButStillPrunesWhenTailAlreadyMatches() {
        val plan = planNextWindow(
            tailIds = listOf("c", "d"),
            ringIds = listOf("c", "d", "a"),
            desiredIds = listOf("c", "d"),
            loopWindow = false,
        )

        assertEquals(NextWindowAction.APPEND, plan.action)
        assertEquals(0, plan.appendCount)
        assertTrue(plan.prunePlayed)
    }

    @Test
    fun keepsCompleteRingWithoutTouchingBufferedItems() {
        val plan = planNextWindow(
            tailIds = listOf("b", "c"),
            ringIds = listOf("b", "c", "a"),
            desiredIds = listOf("b", "c", "a"),
            loopWindow = true,
        )

        assertEquals(NextWindowAction.KEEP, plan.action)
        assertFalse(plan.prunePlayed)
    }

    @Test
    fun replacesNonPrefixWindowAndLoopingWindows() {
        val changed = planNextWindow(
            tailIds = listOf("b", "c"),
            ringIds = listOf("b", "c"),
            desiredIds = listOf("b", "d"),
            loopWindow = false,
        )
        val looping = planNextWindow(
            tailIds = listOf("b"),
            ringIds = listOf("b"),
            desiredIds = listOf("b", "c"),
            loopWindow = true,
        )

        assertEquals(NextWindowAction.REPLACE, changed.action)
        assertEquals(NextWindowAction.REPLACE, looping.action)
    }
}
