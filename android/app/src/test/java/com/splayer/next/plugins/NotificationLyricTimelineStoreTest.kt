package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 通知栏歌词时间轴合并、版本竞态与容量淘汰单元测试
 */
class NotificationLyricTimelineStoreTest {
    private fun mark(
        start: Long,
        end: Long,
        text: String,
        translated: String = text,
        background: Boolean = false,
    ) = NotificationLyricMark(start, end, text, background, translated)

    private fun storeWithPreferences(
        preferenceVersion: Long,
        showTranslation: Boolean = false,
        offsetMs: Long = 0L,
    ): NotificationLyricTimelineStore {
        val store = NotificationLyricTimelineStore()
        store.update(
            itemKey = "",
            marks = emptyList(),
            offsetMs = offsetMs,
            asTitle = true,
            showTranslation = showTranslation,
            version = 0L,
            preferenceVersion = preferenceVersion,
            preferenceOnly = true,
            isKnownKey = { true },
        )
        return store
    }

    @Test
    fun rendererOverridesNativeAndStaleRendererPushIsRejected() {
        val store = storeWithPreferences(10L)
        val nativeMarks = listOf(mark(0, 1_000, "native"))
        assertTrue(
            store.update(
                itemKey = "root",
                marks = nativeMarks,
                offsetMs = 0,
                asTitle = true,
                showTranslation = false,
                source = LYRIC_TIMELINE_SOURCE_NATIVE,
                version = 10L,
                preferenceVersion = 10L,
                isKnownKey = { true },
            ),
        )
        assertEquals("native", store.timeline("root")?.marks?.first()?.text)

        assertTrue(
            store.update(
                itemKey = "root",
                marks = listOf(mark(0, 1_000, "renderer")),
                offsetMs = 0,
                asTitle = true,
                showTranslation = false,
                source = LYRIC_TIMELINE_SOURCE_RENDERER,
                version = 100L,
                preferenceVersion = 10L,
                isKnownKey = { true },
            ),
        )
        assertEquals("renderer", store.timeline("root")?.marks?.first()?.text)

        // 原生预取不得覆盖同一偏好版本下更新的渲染层时间轴
        assertFalse(
            store.update(
                itemKey = "root",
                marks = nativeMarks,
                offsetMs = 0,
                asTitle = true,
                showTranslation = false,
                source = LYRIC_TIMELINE_SOURCE_NATIVE,
                version = 10L,
                preferenceVersion = 10L,
                isKnownKey = { true },
            ),
        )
        assertEquals("renderer", store.timeline("root")?.marks?.first()?.text)

        // 迟到的旧版本渲染层载荷被拒绝
        assertFalse(
            store.update(
                itemKey = "root",
                marks = listOf(mark(0, 1_000, "stale")),
                offsetMs = 0,
                asTitle = true,
                showTranslation = false,
                source = LYRIC_TIMELINE_SOURCE_RENDERER,
                version = 90L,
                preferenceVersion = 10L,
                isKnownKey = { true },
            ),
        )
        assertEquals("renderer", store.timeline("root")?.marks?.first()?.text)
    }

    @Test
    fun nativeFillsMissingTimelineAndReplacesOlderPreferenceRenderer() {
        val store = storeWithPreferences(20L)
        val nativeMarks = listOf(mark(0, 2_000, "native"))
        assertTrue(
            store.update(
                itemKey = "missing",
                marks = nativeMarks,
                offsetMs = 0,
                asTitle = true,
                showTranslation = false,
                source = LYRIC_TIMELINE_SOURCE_NATIVE,
                version = 20L,
                preferenceVersion = 20L,
                isKnownKey = { true },
            ),
        )
        assertEquals("native", store.timeline("missing")?.marks?.first()?.text)

        // 渲染层在旧偏好版本下给过时间轴，原生按新偏好版本可替换
        val olderStore = storeWithPreferences(10L)
        olderStore.update(
            itemKey = "track",
            marks = listOf(mark(0, 2_000, "old renderer")),
            offsetMs = 0,
            asTitle = true,
            showTranslation = false,
            source = LYRIC_TIMELINE_SOURCE_RENDERER,
            version = 101L,
            preferenceVersion = 10L,
            isKnownKey = { true },
        )
        olderStore.update(
            itemKey = "",
            marks = emptyList(),
            offsetMs = 0,
            asTitle = true,
            showTranslation = true,
            version = 0L,
            preferenceVersion = 20L,
            preferenceOnly = true,
            isKnownKey = { true },
        )
        assertTrue(
            olderStore.update(
                itemKey = "track",
                marks = nativeMarks,
                offsetMs = 0,
                asTitle = true,
                showTranslation = true,
                source = LYRIC_TIMELINE_SOURCE_NATIVE,
                version = 20L,
                preferenceVersion = 20L,
                isKnownKey = { true },
            ),
        )
        assertEquals("native", olderStore.timeline("track")?.marks?.first()?.text)
        assertTrue(olderStore.timeline("track")?.showTranslation == true)
    }

    @Test
    fun rendererEmptyKeepsNativeTimelineAtSamePreferenceAndDropsStaleNative() {
        val store = storeWithPreferences(5L)
        store.update(
            itemKey = "current",
            marks = listOf(mark(0, 1_000, "native")),
            offsetMs = 0,
            asTitle = true,
            showTranslation = false,
            source = LYRIC_TIMELINE_SOURCE_NATIVE,
            version = 5L,
            preferenceVersion = 5L,
            isKnownKey = { true },
        )

        assertTrue(
            store.update(
                itemKey = "current",
                marks = emptyList(),
                offsetMs = 250L,
                asTitle = true,
                showTranslation = true,
                source = LYRIC_TIMELINE_SOURCE_RENDERER,
                version = 50L,
                preferenceVersion = 5L,
                isKnownKey = { true },
            ),
        )
        val kept = store.timeline("current")
        assertEquals("native", kept?.marks?.first()?.text)
        assertEquals(250L, kept?.offsetMs)
        assertTrue(kept?.showTranslation == true)

        // 偏好版本变化后旧原生时间轴过期，渲染层空结果将其移除
        store.update(
            itemKey = "",
            marks = emptyList(),
            offsetMs = 0,
            asTitle = true,
            showTranslation = false,
            preferenceVersion = 6L,
            preferenceOnly = true,
            isKnownKey = { true },
        )
        assertTrue(
            store.update(
                itemKey = "current",
                marks = emptyList(),
                offsetMs = 0,
                asTitle = true,
                showTranslation = false,
                source = LYRIC_TIMELINE_SOURCE_RENDERER,
                version = 60L,
                preferenceVersion = 6L,
                isKnownKey = { true },
            ),
        )
        assertNull(store.timeline("current"))

        // 渲染层自己写过的时间轴可被后续空结果清掉
        store.update(
            itemKey = "renderer-only",
            marks = listOf(mark(0, 1_000, "renderer")),
            offsetMs = 0,
            asTitle = true,
            showTranslation = false,
            version = 70L,
            preferenceVersion = 6L,
            isKnownKey = { true },
        )
        store.update(
            itemKey = "renderer-only",
            marks = emptyList(),
            offsetMs = 0,
            asTitle = true,
            showTranslation = false,
            version = 71L,
            preferenceVersion = 6L,
            isKnownKey = { true },
        )
        assertNull(store.timeline("renderer-only"))
    }

    @Test
    fun nativeNeverWritesEmptyTimelineOrInvalidPreference() {
        val store = storeWithPreferences(12L)
        assertFalse(
            store.update(
                itemKey = "track",
                marks = emptyList(),
                offsetMs = 0,
                asTitle = true,
                showTranslation = false,
                source = LYRIC_TIMELINE_SOURCE_NATIVE,
                version = 12L,
                preferenceVersion = 12L,
                isKnownKey = { true },
            ),
        )
        assertFalse(
            store.update(
                itemKey = "track",
                marks = listOf(mark(0, 1_000, "native")),
                offsetMs = 0,
                asTitle = true,
                showTranslation = false,
                source = LYRIC_TIMELINE_SOURCE_NATIVE,
                version = 11L,
                preferenceVersion = 11L,
                isKnownKey = { true },
            ),
        )
        assertNull(store.timeline("track"))
    }

    @Test
    fun preferenceOnlyAndDisableKeepOrClearTimelinesAsSpecified() {
        val store = storeWithPreferences(1L)
        store.update(
            itemKey = "track",
            marks = listOf(mark(0, 1_000, "line")),
            offsetMs = 0,
            asTitle = true,
            showTranslation = false,
            source = LYRIC_TIMELINE_SOURCE_RENDERER,
            version = 10L,
            preferenceVersion = 1L,
            isKnownKey = { true },
        )
        store.update(
            itemKey = "other",
            marks = listOf(mark(0, 1_000, "other")),
            offsetMs = 0,
            asTitle = true,
            showTranslation = false,
            source = LYRIC_TIMELINE_SOURCE_RENDERER,
            version = 11L,
            preferenceVersion = 1L,
            isKnownKey = { true },
        )

        // 仅同步偏好不得清空已有时间轴
        assertTrue(
            store.update(
                itemKey = "track",
                marks = emptyList(),
                offsetMs = 300L,
                asTitle = true,
                showTranslation = true,
                version = 12L,
                preferenceVersion = 1L,
                preferenceOnly = true,
                isKnownKey = { true },
            ),
        )
        assertEquals(2, store.keys().size)
        assertEquals(300L, store.preferences.offsetMs)
        assertTrue(store.preferences.showTranslation)

        // 关闭通知栏歌词清空全部时间轴
        assertTrue(
            store.update(
                itemKey = "track",
                marks = emptyList(),
                offsetMs = 0L,
                asTitle = false,
                showTranslation = false,
                version = 13L,
                preferenceVersion = 1L,
                isKnownKey = { true },
            ),
        )
        assertFalse(store.preferences.enabled)
        assertTrue(store.keys().isEmpty())
    }

    @Test
    fun trimEvictsOldestUnprotectedEntriesBeyondCapacity() {
        val store = NotificationLyricTimelineStore(maxEntries = 3)
        for (index in 1..4) {
            store.update(
                itemKey = "item-$index",
                marks = listOf(mark(0, 1_000, "line-$index")),
                offsetMs = 0,
                asTitle = true,
                showTranslation = false,
                version = index.toLong(),
                preferenceVersion = 1L,
                isKnownKey = { true },
            )
        }
        assertEquals(setOf("item-2", "item-3", "item-4"), store.keys())

        // 保护最旧 item-2 时下一次写入应淘汰 item-3
        store.update(
            itemKey = "item-5",
            marks = listOf(mark(0, 1_000, "line-5")),
            offsetMs = 0,
            asTitle = true,
            showTranslation = false,
            version = 5L,
            preferenceVersion = 1L,
            isKnownKey = { true },
            protectedKeys = setOf("item-2"),
        )
        assertEquals(setOf("item-2", "item-4", "item-5"), store.keys())
    }
}
