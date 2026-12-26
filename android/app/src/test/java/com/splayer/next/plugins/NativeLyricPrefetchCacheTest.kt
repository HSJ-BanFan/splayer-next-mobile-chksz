package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 原生歌词预取有界缓存容量、LRU、TTL 与字符预算测试
 */
class NativeLyricPrefetchCacheTest {
    private fun marks(text: String, count: Int = 1): List<NotificationLyricMark> =
        (0 until count).map { index ->
            NotificationLyricMark(
                startTime = index * 1_000L,
                endTime = (index + 1) * 1_000L,
                text = text.take(40),
                isBackground = false,
                translatedText = text.take(40),
            )
        }

    @Test
    fun evictsLeastRecentlyUsedEntryAtCapacity() {
        val cache = NativeLyricPrefetchCache(maxEntries = 2)
        assertTrue(cache.put("a", 1L, marks("a")))
        assertTrue(cache.put("b", 1L, marks("b")))
        assertNotNull(cache.get("a"))
        assertTrue(cache.put("c", 1L, marks("c")))
        assertEquals(2, cache.size())
        assertNotNull(cache.get("a"))
        assertNull(cache.get("b"))
        assertNotNull(cache.get("c"))
    }

    @Test
    fun expiresPositiveAndNegativeEntriesByTtl() {
        var now = 1_000L
        val cache = NativeLyricPrefetchCache(
            positiveTtlMs = 1_000L,
            negativeTtlMs = 200L,
            clock = { now },
        )
        cache.put("hit", 1L, marks("hit"))
        cache.putMiss("miss", 1L, "empty")
        assertNotNull(cache.get("hit"))
        assertNotNull(cache.get("miss"))

        now += 201L
        assertNull(cache.get("miss"))
        assertNotNull(cache.get("hit"))

        now += 800L
        assertNull(cache.get("hit"))
        assertEquals(0, cache.size())
    }

    @Test
    fun rejectsOversizedTimelineAndEnforcesTotalCharacterBudget() {
        val cache = NativeLyricPrefetchCache(
            maxEntries = 10,
            maxEntryChars = 100,
            maxTotalChars = 200,
        )
        val tooLarge = List(4) { marks("字".repeat(40)) }.flatten()
        assertTrue(tooLarge.sumOf { it.text.length + it.translatedText.length } > 100)
        assertTrue(!cache.put("too-large", 1L, tooLarge))
        assertEquals(0, cache.size())

        assertTrue(cache.put("a", 1L, marks("a".repeat(40))))
        assertTrue(cache.put("b", 1L, marks("b".repeat(40))))
        assertTrue(cache.put("c", 1L, marks("c".repeat(40))))
        // 每条约 80 字符，写入第三条后按总预算 200 淘汰最早条目
        assertEquals(2, cache.size())
        assertNull(cache.get("a"))
        assertNotNull(cache.get("c"))
    }
}
