package com.splayer.next.overlay

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 浮窗歌词缓存的有界淘汰与归属键隔离单测
 */
class LyricOverlayCacheTest {
    /** 按归属键区分曲目，命中会刷新最近使用顺序，超出上限淘汰最久未用项 */
    @Test
    fun evictsLeastRecentlyUsedTimeline() {
        val cache = LyricOverlayCache(maxEntries = 2)
        val first = timeline("第一句")
        val second = timeline("第二句")
        val third = timeline("第三句")

        cache.put("first", first)
        cache.put("second", second)
        assertEquals(first, cache.get("first"))
        cache.put("third", third)

        assertNull(cache.get("second"))
        assertEquals(first, cache.get("first"))
        assertEquals(third, cache.get("third"))
        assertEquals(2, cache.size())
    }

    /** 空归属键不进入缓存，清空后不保留旧曲歌词 */
    @Test
    fun rejectsBlankKeyAndClearsEntries() {
        val cache = LyricOverlayCache()

        assertTrue(!cache.put("", timeline("无归属")))
        assertNull(cache.get(""))
        cache.put("current", timeline("当前句"))
        cache.clear()

        assertEquals(0, cache.size())
        assertNull(cache.get("current"))
    }

    /** 构造一条缓存时间轴，翻译留空 */
    private fun timeline(text: String): CachedOverlayTimeline =
        CachedOverlayTimeline(
            lines = listOf(OverlayLine(0L, 1000L, text, "")),
            title = "测试歌曲",
            artist = "测试歌手",
        )
}
