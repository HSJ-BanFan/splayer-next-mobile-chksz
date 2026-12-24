package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FavoriteChangesTest {
    @Test
    fun synchronousIntentIsIdempotentAndSurvivesEncoding() {
        val initial = FavoriteSnapshot()
        val (tapped, change) = toggleFavoriteSnapshot(initial, "song-1", "netease", false, "req-1")!!
        assertTrue(change.liked)
        assertEquals(1, tapped.pending.size)

        // 重放只应用期望终态，重复应用不会再次翻转
        assertEquals(change.liked, tapped.pending.last().liked)
        val decoded = decodeFavoriteSnapshot(encodeFavoriteSnapshot(tapped))
        assertEquals(tapped, decoded)

        val acked = acknowledgeFavoriteSnapshot(tapped, listOf("req-1"))
        assertEquals(tapped.liked, acked.liked)
        assertTrue(acked.pending.isEmpty())
    }

    @Test
    fun repeatedToggleCoalescesLatestDesiredState() {
        val first = toggleFavoriteSnapshot(FavoriteSnapshot(), "a", "local", false, "r1")!!
        val (second, change) = toggleFavoriteSnapshot(first.first, "a", "local", false, "r2")!!
        assertEquals(false, change.liked)
        assertEquals(1, second.pending.size)
        assertEquals("r2", second.pending.single().requestId)
        // 旧 requestId 的迟到确认不能移除新意图
        assertEquals(second.pending, acknowledgeFavoriteSnapshot(second, listOf("r1")).pending)
    }

    @Test
    fun staleRendererWriteDoesNotOverridePendingTap() {
        val first = toggleFavoriteSnapshot(FavoriteSnapshot(), "a", "netease", false, "r1")!!
        val pending = syncFavoriteSnapshot(first.first, "a", "netease", false, 1L)
        assertEquals(true, pending.liked)
        // 更高版本且已确认后才接受权威值
        val confirmed = acknowledgeFavoriteSnapshot(pending, listOf("r1"))
        val synced = syncFavoriteSnapshot(confirmed, "a", "netease", false, 2L)
        assertEquals(false, synced.liked)
    }

    @Test
    fun rejectRevertsDisplayAndDropsIntent() {
        val (tapped, _) = toggleFavoriteSnapshot(FavoriteSnapshot(), "a", "netease", false, "r1")!!
        val (next, affected) = rejectFavoriteSnapshot(tapped, listOf("r1"), false)
        assertEquals(false, affected)
        assertEquals(false, next.liked)
        assertTrue(next.pending.isEmpty())
        assertNull(rejectFavoriteSnapshot(tapped, listOf("other"), true).second)
    }

    @Test
    fun trackSwitchKeepsPendingIntentForItsOwnIdentityOnly() {
        val (tapped, _) = toggleFavoriteSnapshot(FavoriteSnapshot(), "a", "netease", false, "r1")!!
        val other = syncFavoriteSnapshot(tapped, "b", "netease", false, 1L)
        assertEquals("b", other.trackId)
        assertEquals(false, other.liked)
        assertEquals(1, other.pending.size)
        assertEquals("r1", other.pending.last().requestId)
    }
}
