package com.splayer.next.plugins

import androidx.media3.common.Player
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 通知栏歌词文字与时间轴派生的单元测试
 */
class NotificationLyricTextsTest {
    /** 歌词标题模式把歌词提到标题，歌曲信息挪到副标题 */
    @Test
    fun titleModePutsLyricInTitle() {
        val texts = resolveNotificationLyricTexts(
            title = "晴天",
            artist = "周杰伦",
            lyric = "故事的小黄花",
            asTitle = true,
        )
        assertEquals(NotificationLyricTexts("故事的小黄花", "晴天 · 周杰伦"), texts)
    }

    /** 歌词标题模式下缺少歌手时副标题只保留歌名 */
    @Test
    fun titleModeWithoutArtistKeepsSongTitleOnly() {
        val texts = resolveNotificationLyricTexts("晴天", "", "故事的小黄花", true)
        assertEquals(NotificationLyricTexts("故事的小黄花", "晴天"), texts)
    }

    /** 开关关闭时不产出歌词文字，通知栏回到纯歌曲信息 */
    @Test
    fun disabledModeNeverShowsLyric() {
        assertNull(resolveNotificationLyricTexts("晴天", "周杰伦", "故事的小黄花", false))
        assertNull(resolveNotificationLyricTexts("晴天", "", "故事的小黄花", false))
    }

    /** 没有歌词时沿用原元数据 */
    @Test
    fun emptyLyricLeavesMetadataUnchanged() {
        assertNull(resolveNotificationLyricTexts("晴天", "周杰伦", "", true))
        assertNull(resolveNotificationLyricTexts("晴天", "周杰伦", "", false))
    }

    /** 首句开始前当前行为空，下一行占位第一句 */
    @Test
    fun beforeFirstLineShowsNextPlaceholder() {
        val timeline = timelineOf(
            mark(1000, 2000, "第一句"),
            mark(2000, 3000, "第二句"),
        )
        assertEquals(NotificationLyricLines("", "第一句"), notificationLyricLinesAt(timeline, 0))
        assertEquals(NotificationLyricLines("", "第一句"), notificationLyricLinesAt(timeline, 999))
    }

    /** 播放到达行起点即切到该行，并给出下一行 */
    @Test
    fun boundariesSwitchToStartedLine() {
        val timeline = timelineOf(
            mark(1000, 2000, "第一句"),
            mark(2000, 3000, "第二句"),
        )
        assertEquals(NotificationLyricLines("第一句", "第二句"), notificationLyricLinesAt(timeline, 1000))
        assertEquals(NotificationLyricLines("第二句", ""), notificationLyricLinesAt(timeline, 2000))
    }

    /** 最后一行结束后继续保持最后一行，下一行为空 */
    @Test
    fun lastLineStaysAfterItsEnd() {
        val timeline = timelineOf(mark(1000, 2000, "只有一句"))
        assertEquals(NotificationLyricLines("只有一句", ""), notificationLyricLinesAt(timeline, 60_000))
    }

    /** 偏移量叠加到播放位置上再取行 */
    @Test
    fun offsetShiftsTimelinePosition() {
        val timeline = NotificationLyricTimeline(
            listOf(mark(1000, 2000, "第一句"), mark(2000, 3000, "第二句")),
            offsetMs = 500,
        )
        assertEquals(NotificationLyricLines("第一句", "第二句"), notificationLyricLinesAt(timeline, 500))
        assertEquals(NotificationLyricLines("第二句", ""), notificationLyricLinesAt(timeline, 1500))
    }

    /** 空行文本照常参与时间轴，前后行关系不被跳过 */
    @Test
    fun blankLineTextStillOccupiesItsSlot() {
        val timeline = timelineOf(
            mark(1000, 2000, ""),
            mark(2000, 3000, "第二句"),
            mark(3000, 4000, ""),
        )
        assertEquals(NotificationLyricLines("", "第二句"), notificationLyricLinesAt(timeline, 1500))
        assertEquals(NotificationLyricLines("", ""), notificationLyricLinesAt(timeline, 2500 + 500))
    }

    /** 翻译显示开启时优先取译文，缺失译文或原文时回退另一种文本 */
    @Test
    fun translationModePrefersTranslationAndFallsBackToOriginal() {
        val timeline = NotificationLyricTimeline(
            listOf(
                mark(1000, 2000, "Original", translatedText = "译文"),
                mark(2000, 3000, "Only original"),
                mark(3000, 4000, "", translatedText = "只有译文"),
            ),
            offsetMs = 0,
            showTranslation = true,
        )

        assertEquals(
            NotificationLyricLines("译文", "Only original"),
            notificationLyricLinesAt(timeline, 1100),
        )
        assertEquals(
            NotificationLyricLines("Only original", "只有译文"),
            notificationLyricLinesAt(timeline, 2100),
        )
        assertEquals(NotificationLyricLines("只有译文", ""), notificationLyricLinesAt(timeline, 3100))
        assertEquals(NotificationLyricLines("", "译文"), notificationLyricLinesAt(timeline, 0))
    }

    /** 翻译显示关闭时保持原有原文展示，不读取译文 */
    @Test
    fun translationModeOffKeepsOriginalText() {
        val timeline = NotificationLyricTimeline(
            listOf(
                mark(1000, 2000, "Original", translatedText = "译文"),
                mark(2000, 3000, "Original 2", translatedText = "译文 2"),
            ),
            offsetMs = 0,
            showTranslation = false,
        )

        assertEquals(
            NotificationLyricLines("Original", "Original 2"),
            notificationLyricLinesAt(timeline, 1500),
        )
    }

    /** 空时间轴不产出任何文字 */
    @Test
    fun emptyTimelineShowsNothing() {
        assertEquals(NotificationLyricLines("", ""), notificationLyricLinesAt(timelineOf(), 0))
    }

    /** 负偏移与负数位置按相加结果查找 */
    @Test
    fun negativeTimeAndOffsetAreSupported() {
        val timeline = NotificationLyricTimeline(listOf(mark(1000, 2000, "第一句")), offsetMs = -500)
        assertEquals(NotificationLyricLines("", "第一句"), notificationLyricLinesAt(timeline, 0))
        assertEquals(NotificationLyricLines("第一句", ""), notificationLyricLinesAt(timeline, 1500))
    }

    /** 后台播放位置推进时，原生时间轴直接驱动原文/译文/背景行切换，不依赖 WebView RAF */
    @Test
    fun backgroundTimelineAdvancesByPlaybackPositionWithTranslationAndBackground() {
        val marks = NativeLyricParser.parse(
            NativeLyricPayload(
                content = "[00:00.00]Main\n[00:02.00]Second (echo)\n[00:05.00]Last",
                format = "lrc",
                translation = "[00:00.00]主\n[00:02.00]第二\n[00:05.00]最后",
            ),
            durationMs = 10_000L,
        )
        val timeline = NotificationLyricTimeline(marks, offsetMs = 200L, showTranslation = true)

        assertEquals(NotificationLyricLines("主", "第二"), notificationLyricLinesAt(timeline, 1_500))
        assertEquals(NotificationLyricLines("echo", "最后"), notificationLyricLinesAt(timeline, 2_500))
        assertEquals(NotificationLyricLines("最后", ""), notificationLyricLinesAt(timeline, 5_100))
    }

    /** 间奏占位行在时间窗口内保持展示，前后行照常推进 */
    @Test
    fun interludePlaceholderIsShownBetweenLines() {
        val marks = NativeLyricParser.parse(
            NativeLyricPayload(
                content = "[00:00.00]Before\n[00:02.00]\n[00:05.00]After",
                format = "lrc",
            ),
            durationMs = 9_000L,
        )
        val timeline = NotificationLyricTimeline(marks, offsetMs = 0L)
        assertEquals(NotificationLyricLines("Before", "···"), notificationLyricLinesAt(timeline, 1_000))
        assertEquals(NotificationLyricLines("···", "After"), notificationLyricLinesAt(timeline, 3_000))
        assertEquals(NotificationLyricLines("After", ""), notificationLyricLinesAt(timeline, 6_000))
    }

    /** 单曲循环停在同一媒体项下标时不算回绕，歌词身份相同也不能当回绕 */
    @Test
    fun repeatOnSameItemIndexIsNotWrap() {
        assertFalse(isRepeatWrap(Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT, 3, 3))
    }

    /** 相邻重复曲或队尾回到队首同曲：REPEAT 且下标变化才算跨媒体项回绕 */
    @Test
    fun repeatAcrossIndexesIsWrapEvenForDuplicateTracks() {
        assertTrue(isRepeatWrap(Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT, 2, 3))
        assertTrue(isRepeatWrap(Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT, 5, 0))
    }

    /** 自动前进与未知旧下标不按回绕处理 */
    @Test
    fun autoAdvanceAndUnknownPreviousIndexAreNotWrap() {
        assertFalse(isRepeatWrap(Player.MEDIA_ITEM_TRANSITION_REASON_AUTO, 2, 3))
        assertFalse(isRepeatWrap(Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT, -1, 0))
    }

    /** 构造一条通知栏歌词行，译文缺省时与原文一致 */
    private fun mark(
        start: Long,
        end: Long,
        text: String,
        translatedText: String = text,
        background: Boolean = false,
    ) = NotificationLyricMark(start, end, text, background, translatedText)

    /** 用若干行构造零偏移时间轴 */
    private fun timelineOf(vararg marks: NotificationLyricMark) = NotificationLyricTimeline(marks.toList(), 0L)
}
