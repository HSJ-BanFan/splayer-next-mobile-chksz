package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 音频共存策略的纯判定单测
 *
 * 默认打断后续播；共存模式只忽略其他媒体造成的永久焦点丢失，反复短暂提示仍压低输出而非暂停
 */
class AudioFocusPolicyTest {
    /** HAL 尾波在宽限窗口内被忽略，窗口外仍使用系统媒体活跃信号 */
    @Test
    fun ignoresOwnMusicActiveTailUntilStandbyGraceExpires() {
        for (elapsed in listOf(0L, 400L, OWN_AUDIO_STANDBY_GRACE_MS)) {
            assertFalse(hasOtherAudioAfterOwnPlayback(true, 0, false, 1_000L, 1_000L + elapsed))
        }
        assertTrue(hasOtherAudioAfterOwnPlayback(true, 0, false, 1_000L, 4_501L))
        assertFalse(hasOtherAudioAfterOwnPlayback(false, 0, false, 1_000L, 4_501L))
        assertTrue(hasOtherAudioAfterOwnPlayback(true, 0, false, 0L, 400L))
        assertTrue(hasOtherAudioAfterOwnPlayback(true, 0, false, 1_000L, 999L))
    }

    /** 竞争用途配置与闹钟都能越过尾波宽限，不能被自身刚停播掩盖 */
    @Test
    fun detectsCompetingConfigsAndAlarmsImmediatelyDuringOwnTail() {
        for (musicActive in listOf(false, true)) {
            assertTrue(hasOtherAudioAfterOwnPlayback(musicActive, 1, false, 1_000L, 1_001L))
            assertTrue(hasOtherAudioAfterOwnPlayback(musicActive, 0, true, 1_000L, 1_001L))
        }
    }

    /** 只有焦点暂停与旁路暂停阻止后台错误跳曲，压低和共存仍属于播放态 */
    @Test
    fun onlyPausedStatesCountAsPausedForFocus() {
        assertTrue(FocusInterruption.Paused(false).pausedForFocus)
        assertTrue(FocusInterruption.Paused(true).pausedForFocus)
        assertTrue(FocusInterruption.SidePaused.pausedForFocus)
        assertFalse(FocusInterruption.Ducked.pausedForFocus)
        assertFalse(FocusInterruption.CoexistLost.pausedForFocus)
        assertFalse(FocusInterruption.None.pausedForFocus)
    }

    @Test
    fun parsesKnownModesAndFallsBackToResume() {
        assertEquals(AudioFocusMode.RESUME, AudioFocusMode.fromWire("resume"))
        assertEquals(AudioFocusMode.COEXIST, AudioFocusMode.fromWire("coexist"))
        assertEquals(AudioFocusMode.RESUME, AudioFocusMode.fromWire(null))
        assertEquals(AudioFocusMode.RESUME, AudioFocusMode.fromWire("unknown"))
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
                mode = AudioFocusMode.RESUME,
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
    fun treatsMoreThanOnePlaybackConfigAsAnotherPlayer() {
        assertFalse(hasOtherPlaybackAmongConfigs(0))
        assertFalse(hasOtherPlaybackAmongConfigs(1))
        assertTrue(hasOtherPlaybackAmongConfigs(2))
        assertTrue(hasOtherPlaybackAmongConfigs(3))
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
