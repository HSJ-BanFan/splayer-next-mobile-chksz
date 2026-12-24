package com.splayer.next.plugins

import androidx.media3.common.Player
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 原生预置切歌起播看门狗的纯判定单测
 */
class TransitionWatchdogTest {
    @Test
    fun triggersWhenSameTokenStuckBufferingOrIdleWhilePlaying() {
        assertTrue(
            shouldTriggerTransitionWatchdog(
                expectedToken = "track-b",
                currentToken = "track-b",
                playWhenReady = true,
                playbackState = Player.STATE_BUFFERING,
            ),
        )
        assertTrue(
            shouldTriggerTransitionWatchdog(
                expectedToken = "track-b",
                currentToken = "track-b",
                playWhenReady = true,
                playbackState = Player.STATE_IDLE,
            ),
        )
    }

    @Test
    fun doesNotTriggerWhenReadyEndedPausedOrTokenChanged() {
        assertFalse(
            shouldTriggerTransitionWatchdog(
                expectedToken = "track-b",
                currentToken = "track-b",
                playWhenReady = true,
                playbackState = Player.STATE_READY,
            ),
        )
        assertFalse(
            shouldTriggerTransitionWatchdog(
                expectedToken = "track-b",
                currentToken = "track-b",
                playWhenReady = true,
                playbackState = Player.STATE_ENDED,
            ),
        )
        assertFalse(
            shouldTriggerTransitionWatchdog(
                expectedToken = "track-b",
                currentToken = "track-b",
                playWhenReady = false,
                playbackState = Player.STATE_BUFFERING,
            ),
        )
        assertFalse(
            shouldTriggerTransitionWatchdog(
                expectedToken = "track-b",
                currentToken = "track-c",
                playWhenReady = true,
                playbackState = Player.STATE_BUFFERING,
            ),
        )
        assertFalse(
            shouldTriggerTransitionWatchdog(
                expectedToken = "",
                currentToken = "",
                playWhenReady = true,
                playbackState = Player.STATE_BUFFERING,
            ),
        )
    }
}
