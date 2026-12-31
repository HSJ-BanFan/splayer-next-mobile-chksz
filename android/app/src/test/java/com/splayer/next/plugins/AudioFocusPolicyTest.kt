package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 三种互斥音频策略、迁移规则与系统申请门禁的纯判定单测
 */
class AudioFocusPolicyTest {
    /** 自身刚停播及保护窗口边界内，只有音乐活跃信号时忽略 HAL 尾波 */
    @Test
    fun ignoresMusicActiveWithinOwnStandbyGrace() {
        for (elapsed in listOf(0L, 1L, 3_500L)) {
            assertFalse(hasOtherAudioAfterOwnPlayback(0, true, 10_000L, 10_000L + elapsed))
        }
    }

    /** 超出保护窗口后重新采信系统音乐活跃信号 */
    @Test
    fun usesMusicActiveAfterOwnStandbyGrace() {
        assertTrue(hasOtherAudioAfterOwnPlayback(0, true, 10_000L, 13_501L))
        assertFalse(hasOtherAudioAfterOwnPlayback(0, false, 10_000L, 13_501L))
    }

    /** 竞争配置不受自身尾波保护或系统音乐活跃信号影响 */
    @Test
    fun competingConfigurationAlwaysTakesPriority() {
        assertTrue(hasOtherAudioAfterOwnPlayback(1, true, 10_000L, 10_001L))
        assertTrue(hasOtherAudioAfterOwnPlayback(1, false, 10_000L, 10_001L))
    }

    /** 未曾播放时不能借尾波窗口忽略系统音乐活跃信号 */
    @Test
    fun usesMusicActiveWithoutOwnPlaybackHistory() {
        assertTrue(hasOtherAudioAfterOwnPlayback(0, true, 0L, 1L))
        assertFalse(hasOtherAudioAfterOwnPlayback(0, false, 0L, 1L))
    }

    /** 时钟回退不能误进入自身停播保护窗口 */
    @Test
    fun usesMusicActiveWhenClockMovesBackwards() {
        assertTrue(hasOtherAudioAfterOwnPlayback(0, true, 10_000L, 9_999L))
        assertFalse(hasOtherAudioAfterOwnPlayback(0, false, 10_000L, 9_999L))
    }

    /** 显式保护时长仍包含截止毫秒，并在下一毫秒失效 */
    @Test
    fun respectsExplicitStandbyGraceBoundary() {
        assertFalse(hasOtherAudioAfterOwnPlayback(0, true, 100L, 125L, graceMs = 25L))
        assertTrue(hasOtherAudioAfterOwnPlayback(0, true, 100L, 126L, graceMs = 25L))
    }

    @Test
    fun parsesExclusiveModesAndMigratesLegacyResume() {
        assertEquals(AudioFocusMode.SYSTEM, AudioFocusMode.fromWire("resume"))
        assertEquals(AudioFocusMode.COEXIST, AudioFocusMode.fromWire("coexist"))
        assertEquals(AudioFocusMode.SYSTEM, AudioFocusMode.fromWire("system"))
        assertEquals(AudioFocusMode.EXPERIMENTAL_RESUME, AudioFocusMode.fromWire("experimental"))
        assertEquals(AudioFocusMode.SYSTEM, AudioFocusMode.fromWire(null))
        assertEquals(AudioFocusMode.SYSTEM, AudioFocusMode.fromWire("unknown"))
    }

    /** 共存底层门禁在手动授权与实验账户都存在时也不申请焦点 */
    @Test
    fun coexistRejectsEveryLowLevelFocusAuthorization() {
        val policy = AudioPolicyStateMachine(AudioFocusMode.COEXIST)
        policy.transition(AudioPolicyEvent.IntentChanged(true))
        assertFalse(policy.mayRequestFocus(userInitiated = true, compensationOwned = true))
        assertEquals(FocusAcquisition.COEXIST, policy.acquisitionForPlayback())
    }

    @Test
    fun ignoresOnlyPermanentMediaLossInCoexistMode() {
        assertTrue(
            shouldKeepPlayingOnFocusLoss(
                mode = AudioFocusMode.COEXIST,
                permanentLoss = true,
                playing = true,
                wantsPlay = true,
            ),
        )
        assertFalse(
            shouldKeepPlayingOnFocusLoss(
                mode = AudioFocusMode.SYSTEM,
                permanentLoss = true,
                playing = true,
                wantsPlay = true,
            ),
        )
        assertFalse(
            shouldKeepPlayingOnFocusLoss(
                mode = AudioFocusMode.COEXIST,
                permanentLoss = false,
                playing = true,
                wantsPlay = true,
            ),
        )
        assertFalse(
            shouldKeepPlayingOnFocusLoss(
                mode = AudioFocusMode.COEXIST,
                permanentLoss = true,
                playing = false,
                wantsPlay = true,
            ),
        )
        assertFalse(
            shouldKeepPlayingOnFocusLoss(
                mode = AudioFocusMode.COEXIST,
                permanentLoss = true,
                playing = true,
                wantsPlay = false,
            ),
        )
    }

    @Test
    fun ducksOnlyWhilePlayingAndNotAlreadyPausedByFocus() {
        assertTrue(shouldDuckForFocusLoss(wantsPlay = true, interrupted = false, playWhenReady = true))
        assertFalse(shouldDuckForFocusLoss(wantsPlay = true, interrupted = true, playWhenReady = true))
        assertFalse(shouldDuckForFocusLoss(wantsPlay = false, interrupted = false, playWhenReady = true))
        assertFalse(shouldDuckForFocusLoss(wantsPlay = true, interrupted = false, playWhenReady = false))
    }

    @Test
    fun scalesOutputVolumeOnlyWhenDucked() {
        assertEquals(1f, outputVolumeOf(1f, ducked = false), 0.0001f)
        assertEquals(0.2f, outputVolumeOf(1f, ducked = true), 0.0001f)
        assertEquals(0.1f, outputVolumeOf(0.5f, ducked = true), 0.0001f)
        assertEquals(1f, outputVolumeOf(1.4f, ducked = false), 0.0001f)
        assertEquals(0f, outputVolumeOf(-1f, ducked = true), 0.0001f)
    }

    @Test
    fun filtersNonCompetingSystemPlaybackUsages() {
        assertFalse(isCompetingPlaybackUsage(android.media.AudioAttributes.USAGE_ASSISTANCE_SONIFICATION))
        assertFalse(isCompetingPlaybackUsage(android.media.AudioAttributes.USAGE_NOTIFICATION))
        assertFalse(isCompetingPlaybackUsage(android.media.AudioAttributes.USAGE_NOTIFICATION_EVENT))
        assertFalse(isCompetingPlaybackUsage(android.media.AudioAttributes.USAGE_ASSISTANCE_ACCESSIBILITY))
        assertFalse(isCompetingPlaybackUsage(android.media.AudioAttributes.USAGE_VOICE_COMMUNICATION_SIGNALLING))

        assertTrue(isCompetingPlaybackUsage(android.media.AudioAttributes.USAGE_MEDIA))
        assertTrue(isCompetingPlaybackUsage(android.media.AudioAttributes.USAGE_VOICE_COMMUNICATION))
        assertTrue(isCompetingPlaybackUsage(android.media.AudioAttributes.USAGE_ALARM))
        assertTrue(isCompetingPlaybackUsage(android.media.AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE))
        assertTrue(isCompetingPlaybackUsage(android.media.AudioAttributes.USAGE_GAME))
    }

    @Test
    fun excludesAlwaysOnAndSystemRecordingSourcesFromHardInterruptions() {
        assertFalse(isHardRecordingSource(1999)) // HOTWORD
        assertFalse(isHardRecordingSource(1998)) // RADIO_TUNER
        assertFalse(isHardRecordingSource(1997)) // ECHO_REFERENCE
        assertFalse(isHardRecordingSource(android.media.MediaRecorder.AudioSource.REMOTE_SUBMIX))
        assertFalse(isHardRecordingSource(android.media.MediaRecorder.AudioSource.VOICE_RECOGNITION))

        assertTrue(isHardRecordingSource(android.media.MediaRecorder.AudioSource.MIC))
        assertTrue(isHardRecordingSource(android.media.MediaRecorder.AudioSource.VOICE_COMMUNICATION))
        assertTrue(isHardRecordingSource(android.media.MediaRecorder.AudioSource.VOICE_CALL))
        assertTrue(isHardRecordingSource(android.media.MediaRecorder.AudioSource.CAMCORDER))
    }

    @Test
    fun tracksFocusRequestGenerationAndRejectsStaleCallbacks() {
        val tracker = AudioFocusRequestTracker()
        assertFalse(tracker.isCurrentRequest(0L))

        val first = tracker.beginRequest()
        assertTrue(tracker.isCurrentRequest(first))

        tracker.invalidateRequests()
        assertFalse(tracker.isCurrentRequest(first))

        val second = tracker.beginRequest()
        assertFalse(tracker.isCurrentRequest(first))
        assertTrue(tracker.isCurrentRequest(second))

        val third = tracker.beginRequest()
        assertFalse(tracker.isCurrentRequest(second))
        assertTrue(tracker.isCurrentRequest(third))
    }
}
