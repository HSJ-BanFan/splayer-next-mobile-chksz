package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 后台播放出错原生兜底跳下一首判定单测 */
class BackgroundErrorSkipPolicyTest {
    private fun decide(
        appInForeground: Boolean = false,
        wantsPlay: Boolean = true,
        pausedForFocus: Boolean = false,
        playbackStateIdle: Boolean = true,
        expectedToken: String = "track-b",
        currentToken: String = "track-b",
        lastErrorToken: String = "track-b",
        hasLastError: Boolean = true,
        repeatOne: Boolean = false,
        currentMediaItemIndex: Int = 2,
        mediaItemCount: Int = 5,
        consecutiveSkips: Int = 0,
        networkConnected: Boolean = true,
        networkValidated: Boolean = true,
        nextItemIsLocal: Boolean = false,
        errorHttpStatus: Int? = null,
        errorPositionMs: Long = 0L,
        loopWindow: Boolean = false,
        maxConsecutiveSkips: Int = MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS,
    ): BackgroundErrorSkipDecision = decideBackgroundErrorSkip(
        appInForeground = appInForeground,
        wantsPlay = wantsPlay,
        pausedForFocus = pausedForFocus,
        playbackStateIdle = playbackStateIdle,
        expectedToken = expectedToken,
        currentToken = currentToken,
        lastErrorToken = lastErrorToken,
        hasLastError = hasLastError,
        repeatOne = repeatOne,
        currentMediaItemIndex = currentMediaItemIndex,
        mediaItemCount = mediaItemCount,
        consecutiveSkips = consecutiveSkips,
        networkConnected = networkConnected,
        networkValidated = networkValidated,
        nextItemIsLocal = nextItemIsLocal,
        errorHttpStatus = errorHttpStatus,
        errorPositionMs = errorPositionMs,
        loopWindow = loopWindow,
        maxConsecutiveSkips = maxConsecutiveSkips,
    )

    private fun schedule(
        appInForeground: Boolean = false,
        wantsPlay: Boolean = true,
        pausedForFocus: Boolean = false,
        repeatOne: Boolean = false,
        currentMediaItemIndex: Int = 2,
        mediaItemCount: Int = 5,
        consecutiveSkips: Int = 0,
        networkConnected: Boolean = true,
        networkValidated: Boolean = true,
        nextItemIsLocal: Boolean = false,
        errorHttpStatus: Int? = null,
        errorPositionMs: Long = 0L,
        loopWindow: Boolean = false,
        maxConsecutiveSkips: Int = MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS,
    ): Boolean = shouldScheduleBackgroundErrorSkip(
        appInForeground = appInForeground,
        wantsPlay = wantsPlay,
        pausedForFocus = pausedForFocus,
        repeatOne = repeatOne,
        currentMediaItemIndex = currentMediaItemIndex,
        mediaItemCount = mediaItemCount,
        consecutiveSkips = consecutiveSkips,
        networkConnected = networkConnected,
        networkValidated = networkValidated,
        nextItemIsLocal = nextItemIsLocal,
        errorHttpStatus = errorHttpStatus,
        errorPositionMs = errorPositionMs,
        loopWindow = loopWindow,
        maxConsecutiveSkips = maxConsecutiveSkips,
    )

    @Test
    fun usesExpectedGracePeriodAndSkipCap() {
        assertEquals(4_500L, BACKGROUND_ERROR_SKIP_DELAY_MS)
        assertEquals(3, MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS)
        assertEquals(1_000L, BACKGROUND_ERROR_STARTUP_POSITION_MAX_MS)
    }

    @Test
    fun skipsToForwardItemWhenBackgroundIdleAndOnline() {
        assertEquals(BackgroundErrorSkipDecision.SkipToIndex(3), decide())
        assertEquals(
            BackgroundErrorSkipDecision.SkipToIndex(1),
            decide(currentMediaItemIndex = 0, mediaItemCount = 2),
        )
        assertTrue(schedule())
    }

    @Test
    fun neverSkipsInForeground() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.FOREGROUND),
            decide(appInForeground = true),
        )
        assertFalse(schedule(appInForeground = true))
    }

    @Test
    fun doesNotSkipWhenUserPausedOrStopped() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NOT_PLAYING),
            decide(wantsPlay = false),
        )
        assertFalse(schedule(wantsPlay = false))
    }

    @Test
    fun doesNotSkipWhenPlaybackLeftIdle() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NOT_IDLE),
            decide(playbackStateIdle = false),
        )
    }

    @Test
    fun doesNotSkipWhilePausedForFocus() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.FOCUS_PAUSED),
            decide(pausedForFocus = true),
        )
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.FOCUS_PAUSED),
            decide(pausedForFocus = true, networkConnected = false, nextItemIsLocal = true),
        )
        assertFalse(schedule(pausedForFocus = true))
        assertFalse(schedule(pausedForFocus = true, networkConnected = false, nextItemIsLocal = true))
        assertEquals(BackgroundErrorSkipDecision.SkipToIndex(3), decide(pausedForFocus = false))
        assertTrue(schedule(pausedForFocus = false))
    }

    @Test
    fun doesNotSkipWithoutExpectedToken() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.MISSING_TOKEN),
            decide(expectedToken = "", currentToken = "", lastErrorToken = ""),
        )
    }

    @Test
    fun doesNotSkipWhenJsLoadedAnotherTrackDuringGracePeriod() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.TOKEN_MISMATCH),
            decide(currentToken = "track-c"),
        )
    }

    @Test
    fun doesNotSkipWhenLastErrorBelongsToAnotherTrack() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.TOKEN_MISMATCH),
            decide(lastErrorToken = "track-a"),
        )
    }

    @Test
    fun doesNotSkipWithoutUnresolvedError() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NO_ERROR),
            decide(hasLastError = false),
        )
    }

    @Test
    fun neverSkipsWhenRepeatOneIsEnabled() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.REPEAT_ONE),
            decide(repeatOne = true),
        )
        assertFalse(schedule(repeatOne = true))
    }

    @Test
    fun doesNotSkipAtLastItemOrEmptyQueue() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NO_NEXT_ITEM),
            decide(currentMediaItemIndex = 4, mediaItemCount = 5),
        )
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NO_NEXT_ITEM),
            decide(currentMediaItemIndex = -1, mediaItemCount = 0),
        )
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NO_NEXT_ITEM),
            decide(currentMediaItemIndex = -1, mediaItemCount = 3),
        )
        assertFalse(schedule(currentMediaItemIndex = 4, mediaItemCount = 5))
        assertFalse(schedule(currentMediaItemIndex = -1, mediaItemCount = 0))
    }

    @Test
    fun respectsConsecutiveSkipCap() {
        assertEquals(
            BackgroundErrorSkipDecision.SkipToIndex(3),
            decide(consecutiveSkips = MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS - 1),
        )
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.SKIP_LIMIT_REACHED),
            decide(consecutiveSkips = MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS),
        )
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.SKIP_LIMIT_REACHED),
            decide(consecutiveSkips = 5),
        )
        assertFalse(schedule(consecutiveSkips = MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS))
        assertEquals(
            BackgroundErrorSkipDecision.SkipToIndex(3),
            decide(consecutiveSkips = 1, maxConsecutiveSkips = 2),
        )
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.SKIP_LIMIT_REACHED),
            decide(consecutiveSkips = 2, maxConsecutiveSkips = 2),
        )
        assertFalse(schedule(consecutiveSkips = 2, maxConsecutiveSkips = 2))
    }

    @Test
    fun keepsCurrentTrackWhenOfflineAndNextItemIsRemote() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.OFFLINE_REMOTE_NEXT),
            decide(networkConnected = false, nextItemIsLocal = false),
        )
        assertFalse(schedule(networkConnected = false, nextItemIsLocal = false))
        // 网络已连通但未通过系统校验时仍按不可用处理，避免在假连通上跳到远程曲目
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.OFFLINE_REMOTE_NEXT),
            decide(networkConnected = true, networkValidated = false, nextItemIsLocal = false),
        )
        assertFalse(
            schedule(networkConnected = true, networkValidated = false, nextItemIsLocal = false),
        )
    }

    @Test
    fun skipsOfflineWhenNextItemIsLocal() {
        assertEquals(
            BackgroundErrorSkipDecision.SkipToIndex(3),
            decide(networkConnected = false, nextItemIsLocal = true),
        )
        assertTrue(schedule(networkConnected = false, nextItemIsLocal = true))
        assertEquals(
            BackgroundErrorSkipDecision.SkipToIndex(3),
            decide(
                networkConnected = true,
                networkValidated = false,
                nextItemIsLocal = true,
            ),
        )
        assertTrue(
            schedule(networkConnected = true, networkValidated = false, nextItemIsLocal = true),
        )
    }

    @Test
    fun keepsMidTrackNetworkDropForNativeResume() {
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(
                BackgroundErrorSkipBlockReason.MID_TRACK_NETWORK_ERROR,
            ),
            decide(
                networkConnected = false,
                errorHttpStatus = null,
                errorPositionMs = BACKGROUND_ERROR_STARTUP_POSITION_MAX_MS + 1,
            ),
        )
        assertFalse(
            schedule(
                networkConnected = false,
                errorHttpStatus = null,
                errorPositionMs = BACKGROUND_ERROR_STARTUP_POSITION_MAX_MS + 1,
            ),
        )
        // 起播位置内的非 HTTP 错误（含预置切歌看门狗超时）仍允许跳过
        assertEquals(
            BackgroundErrorSkipDecision.SkipToIndex(3),
            decide(errorHttpStatus = null, errorPositionMs = BACKGROUND_ERROR_STARTUP_POSITION_MAX_MS),
        )
        assertTrue(
            schedule(errorHttpStatus = null, errorPositionMs = BACKGROUND_ERROR_STARTUP_POSITION_MAX_MS),
        )
        // 显式 HTTP 错误即使发生在播放中途也照常跳过
        assertEquals(
            BackgroundErrorSkipDecision.SkipToIndex(3),
            decide(errorHttpStatus = 410, errorPositionMs = 90_000L),
        )
        assertTrue(schedule(errorHttpStatus = 410, errorPositionMs = 90_000L))
    }

    @Test
    fun resolvesLoopWindowWrapAroundTarget() {
        assertEquals(3, resolveBackgroundErrorSkipTargetIndex(2, 5, loopWindow = false))
        assertEquals(3, resolveBackgroundErrorSkipTargetIndex(2, 5, loopWindow = true))
        assertEquals(0, resolveBackgroundErrorSkipTargetIndex(4, 5, loopWindow = true))
        assertEquals(null, resolveBackgroundErrorSkipTargetIndex(4, 5, loopWindow = false))
        assertEquals(null, resolveBackgroundErrorSkipTargetIndex(0, 1, loopWindow = true))
        assertEquals(null, resolveBackgroundErrorSkipTargetIndex(-1, 5, loopWindow = true))
        assertEquals(null, resolveBackgroundErrorSkipTargetIndex(0, 0, loopWindow = true))
    }

    @Test
    fun wrapsToFirstItemWhenLoopWindowCoversWholeQueue() {
        assertEquals(
            BackgroundErrorSkipDecision.SkipToIndex(0),
            decide(currentMediaItemIndex = 4, mediaItemCount = 5, loopWindow = true),
        )
        assertTrue(schedule(currentMediaItemIndex = 4, mediaItemCount = 5, loopWindow = true))
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NO_NEXT_ITEM),
            decide(currentMediaItemIndex = 4, mediaItemCount = 5, loopWindow = false),
        )
        assertEquals(
            BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NO_NEXT_ITEM),
            decide(currentMediaItemIndex = 0, mediaItemCount = 1, loopWindow = true),
        )
        assertFalse(schedule(currentMediaItemIndex = 0, mediaItemCount = 1, loopWindow = true))
    }

    @Test
    fun skipsOnlineRegardlessOfErrorKind() {
        // 403/410 刷地址与超时、解码等非 HTTP 错误共用同一在线分支
        assertEquals(
            BackgroundErrorSkipDecision.SkipToIndex(3),
            decide(networkConnected = true, nextItemIsLocal = false),
        )
        assertEquals(
            BackgroundErrorSkipDecision.SkipToIndex(3),
            decide(networkConnected = true, nextItemIsLocal = true),
        )
        assertTrue(schedule(networkConnected = true, nextItemIsLocal = false))
    }

    @Test
    fun detectsLocalMediaUrisCaseInsensitively() {
        assertTrue(isLocalMediaUri("file:///storage/emulated/0/Music/a.mp3"))
        assertTrue(isLocalMediaUri("FILE:///storage/emulated/0/Music/a.mp3"))
        assertTrue(isLocalMediaUri("File:///storage/emulated/0/Music/a.mp3"))
        assertTrue(isLocalMediaUri("content://media/external/audio/media/1"))
        assertTrue(isLocalMediaUri("CONTENT://media/external/audio/media/1"))
        assertTrue(isLocalMediaUri("https://localhost/_capacitor_file_/data/user/0/cache/songs/a.mp3"))
        assertTrue(isLocalMediaUri("http://localhost/_capacitor_file_/data/user/0/cache/songs/a.mp3"))
        assertTrue(isLocalMediaUri("http://127.0.0.1:8080/_capacitor_file_/cache/songs/a.mp3"))
        assertTrue(isLocalMediaUri("capacitor://localhost/_capacitor_file_/cache/songs/a.mp3"))
        assertTrue(isLocalMediaUri("https://localhost/_capacitor_content_/media/external/audio/media/1"))
        assertFalse(isLocalMediaUri("https://example.com/a.mp3"))
        assertFalse(isLocalMediaUri("http://example.com/a.mp3"))
        assertFalse(isLocalMediaUri("HTTPS://example.com/a.mp3"))
        assertFalse(isLocalMediaUri("https://evil.example.com/_capacitor_file_/data/user/0/a.mp3"))
        assertFalse(isLocalMediaUri("https://evil.example.com/_capacitor_content_/media/1"))
        assertFalse(isLocalMediaUri("file:/storage/emulated/0/Music/a.mp3"))
        assertFalse(isLocalMediaUri("content:/media/external/audio/media/1"))
        assertFalse(isLocalMediaUri(null))
        assertFalse(isLocalMediaUri(""))
        assertFalse(isLocalMediaUri("   "))
    }

    @Test
    fun extractsCapacitorLocalPathsAndContentUrisSafely() {
        assertEquals(
            "/data/user/0/com.splayer.next/cache/songs/Track #1?v=2.mp3",
            extractCapacitorLocalFilePath(
                "https://localhost/_capacitor_file_/data/user/0/com.splayer.next/cache/songs/Track #1?v=2.mp3",
            ),
        )
        assertEquals(
            "/cache/a.mp3",
            extractCapacitorLocalFilePath("http://127.0.0.1:8080/_capacitor_file_/cache/a.mp3"),
        )
        assertEquals(
            null,
            extractCapacitorLocalFilePath("https://cdn.example.com/_capacitor_file_/cache/a.mp3"),
        )
        assertEquals(
            "content://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2Fa.mp3",
            extractCapacitorLocalContentUri(
                "https://localhost/_capacitor_content_/com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2Fa.mp3",
            ),
        )
        assertEquals(
            null,
            extractCapacitorLocalContentUri("https://cdn.example.com/_capacitor_content_/media/1"),
        )
    }

    @Test
    fun shouldScheduleMatchesDecisionAcrossAllGates() {
        val token = "track-b"
        val queueBounds = listOf(-1 to 0, -1 to 3, 0 to 1, 0 to 2, 2 to 5, 4 to 5)
        for (appInForeground in listOf(false, true)) {
            for (wantsPlay in listOf(false, true)) {
                for (pausedForFocus in listOf(false, true)) {
                    for (repeatOne in listOf(false, true)) {
                        for (networkConnected in listOf(false, true)) {
                            for (networkValidated in listOf(false, true)) {
                                for (nextItemIsLocal in listOf(false, true)) {
                                    for (errorHttpStatus in listOf(null, 410)) {
                                        for (errorPositionMs in listOf(0L, 5_000L)) {
                                            for (loopWindow in listOf(false, true)) {
                                                for ((index, count) in queueBounds) {
                                                    for (skips in 0..MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS) {
                                                        val scheduled = shouldScheduleBackgroundErrorSkip(
                                                            appInForeground = appInForeground,
                                                            wantsPlay = wantsPlay,
                                                            pausedForFocus = pausedForFocus,
                                                            repeatOne = repeatOne,
                                                            currentMediaItemIndex = index,
                                                            mediaItemCount = count,
                                                            consecutiveSkips = skips,
                                                            networkConnected = networkConnected,
                                                            networkValidated = networkValidated,
                                                            nextItemIsLocal = nextItemIsLocal,
                                                            errorHttpStatus = errorHttpStatus,
                                                            errorPositionMs = errorPositionMs,
                                                            loopWindow = loopWindow,
                                                        )
                                                        val decision = decideBackgroundErrorSkip(
                                                            appInForeground = appInForeground,
                                                            wantsPlay = wantsPlay,
                                                            pausedForFocus = pausedForFocus,
                                                            playbackStateIdle = true,
                                                            expectedToken = token,
                                                            currentToken = token,
                                                            lastErrorToken = token,
                                                            hasLastError = true,
                                                            repeatOne = repeatOne,
                                                            currentMediaItemIndex = index,
                                                            mediaItemCount = count,
                                                            consecutiveSkips = skips,
                                                            networkConnected = networkConnected,
                                                            networkValidated = networkValidated,
                                                            nextItemIsLocal = nextItemIsLocal,
                                                            errorHttpStatus = errorHttpStatus,
                                                            errorPositionMs = errorPositionMs,
                                                            loopWindow = loopWindow,
                                                        )
                                                        assertEquals(
                                                            "foreground=$appInForeground wantsPlay=$wantsPlay " +
                                                                "pausedForFocus=$pausedForFocus repeatOne=$repeatOne " +
                                                                "network=$networkConnected validated=$networkValidated " +
                                                                "local=$nextItemIsLocal http=$errorHttpStatus " +
                                                                "pos=$errorPositionMs loop=$loopWindow " +
                                                                "index=$index count=$count skips=$skips",
                                                            decision is BackgroundErrorSkipDecision.SkipToIndex,
                                                            scheduled,
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
