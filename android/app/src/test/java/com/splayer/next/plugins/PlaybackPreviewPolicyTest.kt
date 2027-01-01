package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 预览归属与原音频策略共用意图、焦点和恢复权限 */
class PlaybackPreviewPolicyTest {
    /** 有效主歌预览在DUCK期间结束只能等待真实GAIN，不遗失恢复资格 */
    @Test
    fun ownedPreviewEndingDuringDuckWaitsForGain() {
        for (mode in listOf(AudioFocusMode.SYSTEM, AudioFocusMode.EXPERIMENTAL_RESUME)) {
            val policy = AudioPolicyStateMachine(mode)
            policy.transition(AudioPolicyEvent.IntentChanged(true))
            policy.transition(AudioPolicyEvent.FocusGranted)
            val intent = policy.intent
            policy.beginPreview("voice", "track", true)
            policy.transition(AudioPolicyEvent.FocusDucked)
            assertFalse(policy.endPreview("voice", "track", true))
            assertTrue("有效DUCK预览结束必须保留FOCUS等待", policy.pausedForFocus)
            assertFalse(policy.mayStartPlayback)
            assertFalse(policy.mayContinuePlayback)
            assertFalse(policy.mayRequestFocus(false, false))
            assertTrue(policy.transition(AudioPolicyEvent.FocusGranted).contains(AudioPolicyEffect.RESUME))
            assertTrue(policy.mayStartPlayback)
            assertEquals(intent, policy.intent)
        }
    }

    /** 原主歌预暂停、拒绝恢复、错误媒体和旧token均不能制造DUCK等待 */
    @Test
    fun unownedDuckPreviewCannotCreateResumeWait() {
        for (reason in listOf("paused", "cancelled", "media", "token")) {
            val policy = AudioPolicyStateMachine()
            if (reason != "paused") policy.transition(AudioPolicyEvent.IntentChanged(true))
            policy.transition(AudioPolicyEvent.FocusGranted)
            policy.beginPreview("voice", "track", reason != "paused")
            policy.transition(AudioPolicyEvent.FocusDucked)
            assertFalse(policy.endPreview(if (reason == "token") "stale" else "voice",
                if (reason == "media") "changed" else "track", reason != "cancelled"))
            assertFalse(policy.pausedForFocus)
            assertFalse(policy.transition(AudioPolicyEvent.FocusGranted).contains(AudioPolicyEffect.RESUME))
        }
    }

    /** DUCK等待被新手动暂停意图取消，GAIN不能重新起播 */
    @Test
    fun manualPauseCancelsEndedDuckPreviewWait() {
        val policy = AudioPolicyStateMachine()
        policy.transition(AudioPolicyEvent.IntentChanged(true))
        policy.transition(AudioPolicyEvent.FocusGranted)
        policy.beginPreview("voice", "track", true)
        policy.transition(AudioPolicyEvent.FocusDucked)
        policy.endPreview("voice", "track", true)
        policy.transition(AudioPolicyEvent.IntentChanged(false))
        assertFalse(policy.transition(AudioPolicyEvent.FocusGranted).contains(AudioPolicyEffect.RESUME))
        assertFalse(policy.mayStartPlayback)
    }

    /** DUCK后的临时LOSS继续等待GAIN，硬中断也不能被预览结束绕过 */
    @Test
    fun endedDuckPreviewKeepsTransientAndHardSuppression() {
        val policy = AudioPolicyStateMachine()
        policy.transition(AudioPolicyEvent.IntentChanged(true))
        policy.transition(AudioPolicyEvent.FocusGranted)
        policy.beginPreview("voice", "track", true)
        policy.transition(AudioPolicyEvent.FocusDucked)
        policy.transition(AudioPolicyEvent.FocusLost(false, false))
        policy.transition(AudioPolicyEvent.FocusDucked)
        assertFalse(policy.endPreview("voice", "track", true))
        assertTrue(policy.pausedForFocus)
        assertFalse(policy.mayContinuePlayback)
        policy.transition(AudioPolicyEvent.HardObserved(setOf(HardInterruption.ALARM)))
        assertFalse(policy.transition(AudioPolicyEvent.FocusGranted).contains(AudioPolicyEffect.RESUME))
        assertTrue(policy.pausedForHard)
        assertFalse(policy.mayStartPlayback)
        policy.transition(AudioPolicyEvent.HardObserved(emptySet()))
        assertTrue(policy.transition(AudioPolicyEvent.HardReleased).contains(AudioPolicyEffect.RESUME))
    }

    /** 原音乐暂停的预览在临时失焦后收到 DUCK，必须等待真实 GAIN */
    @Test
    fun prePausedVoiceCannotRestartOnDuckAfterTransientLoss() {
        for (mode in listOf(AudioFocusMode.SYSTEM, AudioFocusMode.EXPERIMENTAL_RESUME)) {
            val policy = AudioPolicyStateMachine(mode)
            policy.transition(AudioPolicyEvent.FocusGranted)
            assertTrue(policy.beginPreview("voice-paused", "track", false))
            assertTrue(policy.mayPlayPreview)
            policy.transition(AudioPolicyEvent.FocusLost(false, false))
            assertFalse(policy.mayPlayPreview)
            policy.transition(AudioPolicyEvent.FocusDucked)
            assertFalse("原音乐暂停时，DUCK 不能代替 GAIN 恢复语音", policy.mayPlayPreview)
            assertFalse(policy.intent.desiredPlay)
            policy.transition(AudioPolicyEvent.FocusGranted)
            assertTrue(policy.mayPlayPreview)
            assertFalse(policy.endPreview("voice-paused", "track", true))
            assertFalse(policy.mayStartPlayback)
        }
    }

    /** 准备期间变为 duck 时保留语音输出许可，不恢复被压制的主歌曲 */
    @Test
    fun preparingVoiceMayStartDuckedAndResumeWithoutFocusRequest() {
        val policy = AudioPolicyStateMachine()
        policy.transition(AudioPolicyEvent.IntentChanged(true))
        policy.transition(AudioPolicyEvent.FocusGranted)
        policy.beginPreview("voice", "track", true)
        assertTrue(policy.mayPlayPreview)
        policy.transition(AudioPolicyEvent.FocusDucked)
        assertTrue(policy.mayPlayPreview)
        assertFalse(policy.mayStartPlayback)
        val originalIntent = policy.intent
        policy.transition(AudioPolicyEvent.FocusLost(false, false))
        assertFalse(policy.mayPlayPreview)
        policy.transition(AudioPolicyEvent.FocusDucked)
        assertFalse(policy.mayPlayPreview)
        policy.transition(AudioPolicyEvent.FocusGranted)
        assertTrue(policy.mayPlayPreview)
        assertEquals(originalIntent, policy.intent)
    }
    /** 三模式的有效预览只临时压制输出，不推进意图或策略代次 */
    @Test
    fun resumesOnlyTheOwnedPlayingOccurrence() {
        for (mode in AudioFocusMode.entries) {
            val policy = AudioPolicyStateMachine(mode)
            policy.transition(AudioPolicyEvent.IntentChanged(true))
            policy.transition(AudioPolicyEvent.FocusGranted)
            val intent = policy.intent
            val generation = policy.policyGeneration
            assertTrue(policy.beginPreview("voice-a", "track-a", true))
            assertEquals(intent, policy.intent)
            assertEquals(generation, policy.policyGeneration)
            assertFalse(policy.mayStartPlayback)
            assertFalse(policy.mayContinuePlayback)
            assertFalse(policy.endPreview("stale", "track-a", true))
            assertTrue(policy.endPreview("voice-a", "track-a", true))
            assertEquals(intent, policy.intent)
        }
    }

    /** 原音乐暂停及媒体项变化不会恢复旧输出 */
    @Test
    fun preservesPausedMusicAndRejectsChangedMedia() {
        val policy = AudioPolicyStateMachine()
        policy.transition(AudioPolicyEvent.FocusGranted)
        assertTrue(policy.beginPreview("paused", "track-a", false))
        assertFalse(policy.endPreview("paused", "track-a", true))
        policy.transition(AudioPolicyEvent.IntentChanged(true))
        assertTrue(policy.beginPreview("switched", "track-a", true))
        assertFalse(policy.endPreview("switched", "track-b", true))
    }

    /** 手动暂停、播放与策略切换直接撤销旧预览 */
    @Test
    fun newerIntentOrPolicyRevokesPreview() {
        for (playing in listOf(false, true)) {
            val policy = AudioPolicyStateMachine()
            policy.transition(AudioPolicyEvent.IntentChanged(true))
            policy.transition(AudioPolicyEvent.FocusGranted)
            policy.beginPreview("voice", "track", true)
            policy.transition(AudioPolicyEvent.IntentChanged(playing))
            assertFalse(policy.endPreview("voice", "track", true))
        }
        val policy = AudioPolicyStateMachine()
        policy.beginPreview("voice", "track", false)
        policy.transition(AudioPolicyEvent.PolicyChanged(AudioFocusMode.COEXIST))
        assertEquals(null, policy.preview)
    }

    /** 永久失焦和硬中断不得被旧语音结束绕过，共存也不绕过硬中断 */
    @Test
    fun permanentLossAndHardInterruptionRevokeAllModes() {
        for (mode in AudioFocusMode.entries) {
            for (event in listOf(AudioPolicyEvent.FocusLost(true, false), AudioPolicyEvent.HardObserved(setOf(HardInterruption.ALARM)))) {
                val policy = AudioPolicyStateMachine(mode)
                policy.transition(AudioPolicyEvent.IntentChanged(true))
                policy.transition(AudioPolicyEvent.FocusGranted)
                policy.beginPreview("voice", "track", true)
                policy.transition(event)
                assertEquals(null, policy.preview)
                assertFalse(policy.endPreview("voice", "track", true))
            }
        }
    }

    /** 临时失焦在语音结束时保持暂停，只有系统归还焦点才可继续 */
    @Test
    fun transientLossDoesNotManufactureFocusAuthority() {
        val policy = AudioPolicyStateMachine()
        policy.transition(AudioPolicyEvent.IntentChanged(true))
        policy.transition(AudioPolicyEvent.FocusGranted)
        policy.beginPreview("voice", "track", true)
        policy.transition(AudioPolicyEvent.FocusLost(false, false))
        assertFalse(policy.endPreview("voice", "track", true))
        assertFalse(policy.mayRequestFocus(false, false))
        assertFalse(policy.mayStartPlayback)
        assertTrue(policy.transition(AudioPolicyEvent.FocusGranted).contains(AudioPolicyEffect.RESUME))
    }
}
