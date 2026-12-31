package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 丢失音频焦点后的自动续播判定单测
 *
 * 只有用户仍想播放、处于中断状态、对方已停声足够久且具备续播条件时才重新申请焦点
 */
class FocusRecoveryTest {
    private val quiet = FocusRecoveryObservation(
        wantsPlay = true,
        hasPlayer = true,
        appInForeground = false,
        hardSideInterruption = false,
        otherAudioActive = false,
        resumeArmed = true,
        watchSince = 1_000L,
        quietSince = 2_000L,
    )
    private val recoveringStates = listOf(
        FocusInterruption.Paused(false), FocusInterruption.Paused(true),
        FocusInterruption.Ducked, FocusInterruption.CoexistLost, FocusInterruption.SidePaused,
    )

    /** 各互斥状态只发出对应动作，巡检先排异步静默复检再执行恢复 */
    @Test
    fun selectsOneRecoveryActionForEachState() {
        val actions = listOf(
            FocusRecoveryAction.RESUME, FocusRecoveryAction.RESUME,
            FocusRecoveryAction.RESTORE_VOLUME, FocusRecoveryAction.RECLAIM, FocusRecoveryAction.RESUME_SIDE,
        )
        for ((state, action) in recoveringStates.zip(actions)) {
            assertEquals(
                FocusRecoveryDecision(FocusRecoveryAction.CHECK_QUIET, true, 2_000L),
                decideFocusRecovery(state, quiet, 10_000L),
            )
            assertEquals(
                FocusRecoveryDecision(action, true, 2_000L),
                decideFocusRecovery(state, quiet, 10_000L, FocusRecoveryTrigger.QUIET_CHECK),
            )
        }
    }

    /** 用户不再希望播放、播放器消失或中断已清除时，所有入口都停止观察 */
    @Test
    fun stopsObservationWithoutPlaybackIntentPlayerOrInterruption() {
        val stopped = FocusRecoveryDecision(FocusRecoveryAction.STOP, false, 0L)
        for (trigger in FocusRecoveryTrigger.entries) {
            assertEquals(stopped, decideFocusRecovery(FocusInterruption.None, quiet, 10_000L, trigger))
            for (state in recoveringStates) {
                assertEquals(stopped, decideFocusRecovery(state, quiet.copy(wantsPlay = false), 10_000L, trigger))
                assertEquals(stopped, decideFocusRecovery(state, quiet.copy(hasPlayer = false), 10_000L, trigger))
            }
        }
    }

    /** 硬中断阻断焦点与旁路续播，并把共存播放切到旁路暂停 */
    @Test
    fun hardInterruptionsBlockRecoveryAcrossForegroundAndBackground() {
        for (foreground in listOf(false, true)) {
            for (trigger in FocusRecoveryTrigger.entries) {
                val blocked = quiet.copy(hardSideInterruption = true, appInForeground = foreground)
                for (state in recoveringStates.filter { it.pausedForFocus }) {
                    assertEquals(
                        FocusRecoveryDecision(FocusRecoveryAction.WAIT, true, 0L, 500L),
                        decideFocusRecovery(state, blocked, 10_000L, trigger),
                    )
                }
                assertEquals(
                    FocusRecoveryAction.SIDE_PAUSE,
                    decideFocusRecovery(FocusInterruption.CoexistLost, blocked, 10_000L, trigger).action,
                )
            }
        }
    }

    /** duck 仍按短提示停声恢复音量，旁路硬中断策略只作用于原有状态 */
    @Test
    fun preservesDuckRecoveryAndSidePauseMediaBoundary() {
        assertEquals(
            FocusRecoveryAction.RESTORE_VOLUME,
            decideFocusRecovery(FocusInterruption.Ducked, quiet.copy(hardSideInterruption = true),
                10_000L, FocusRecoveryTrigger.QUIET_CHECK).action,
        )
        assertEquals(
            FocusRecoveryAction.RESUME_SIDE,
            decideFocusRecovery(FocusInterruption.SidePaused, quiet.copy(otherAudioActive = true),
                10_000L, FocusRecoveryTrigger.QUIET_CHECK).action,
        )
    }

    /** 竞争播放重新出现时取消静默计时并放行后续停声恢复 */
    @Test
    fun activityArmsRecoveryAndRestartsTheFullQuietDebounce() {
        val state = FocusInterruption.Paused(true)
        for (trigger in FocusRecoveryTrigger.entries) {
            for (activeState in recoveringStates.filter { it != FocusInterruption.SidePaused }) {
                assertEquals(
                    FocusRecoveryDecision(FocusRecoveryAction.WAIT, true, 0L, 500L),
                    decideFocusRecovery(activeState, quiet.copy(resumeArmed = false, otherAudioActive = true),
                        10_000L, trigger),
                )
            }
        }
        val stopped = decideFocusRecovery(state, quiet.copy(quietSince = 0L), 10_000L)
        assertEquals(FocusRecoveryDecision(FocusRecoveryAction.CHECK_QUIET, true, 10_000L, 700L), stopped)
        val next = quiet.copy(quietSince = stopped.quietSince, resumeArmed = stopped.resumeArmed)
        assertEquals(
            FocusRecoveryDecision(FocusRecoveryAction.CHECK_QUIET, true, 10_000L, 1L),
            decideFocusRecovery(state, next, 10_699L, FocusRecoveryTrigger.QUIET_CHECK),
        )
        assertEquals(FocusRecoveryAction.RESUME,
            decideFocusRecovery(state, next, 10_700L, FocusRecoveryTrigger.QUIET_CHECK).action)
    }

    /** 普通巡检先停稳，只有前台暂停补检让停稳与静默并行，避免串行多等 200ms */
    @Test
    fun foregroundPausedRecoveryPreservesParallelSettleAndQuietDebounce() {
        val unsettled = quiet.copy(
            appInForeground = true, resumeArmed = false, watchSince = 10_000L, quietSince = 0L,
        )
        for (state in recoveringStates) {
            assertEquals(
                FocusRecoveryDecision(FocusRecoveryAction.WAIT, false, 0L, 300L),
                decideFocusRecovery(state, unsettled, 10_100L),
            )
        }
        for (permanent in listOf(false, true)) {
            val state = FocusInterruption.Paused(permanent)
            val foreground = decideFocusRecovery(state, unsettled, 10_100L, FocusRecoveryTrigger.FOREGROUND)
            assertEquals(FocusRecoveryDecision(FocusRecoveryAction.CHECK_QUIET, true, 10_100L, 300L), foreground)
            val next = unsettled.copy(resumeArmed = foreground.resumeArmed, quietSince = foreground.quietSince)
            assertEquals(FocusRecoveryAction.RESUME,
                decideFocusRecovery(state, next, 10_400L, FocusRecoveryTrigger.QUIET_CHECK).action)
            assertEquals(
                FocusRecoveryDecision(FocusRecoveryAction.CHECK_QUIET, true, 10_100L, if (permanent) 400L else 1_200L),
                decideFocusRecovery(state, next.copy(appInForeground = false), 10_400L, FocusRecoveryTrigger.QUIET_CHECK),
            )
        }
    }

    /** 回到前台放行尚未 arm 的暂停与共存状态，重复补检不能延后既有静默起点 */
    @Test
    fun foregroundArmsUnobservedLossWithoutRestartingQuietTime() {
        val unarmed = quiet.copy(appInForeground = true, resumeArmed = false, quietSince = 0L)
        for (state in listOf(FocusInterruption.Paused(false), FocusInterruption.Paused(true),
            FocusInterruption.CoexistLost)) {
            val first = decideFocusRecovery(state, unarmed, 10_000L, FocusRecoveryTrigger.FOREGROUND)
            assertEquals(FocusRecoveryDecision(FocusRecoveryAction.CHECK_QUIET, true, 10_000L, 200L), first)
            assertEquals(
                FocusRecoveryDecision(FocusRecoveryAction.CHECK_QUIET, true, 10_000L, 100L),
                decideFocusRecovery(state, unarmed.copy(resumeArmed = first.resumeArmed, quietSince = first.quietSince),
                    10_100L, FocusRecoveryTrigger.FOREGROUND),
            )
        }
        assertEquals(
            FocusRecoveryDecision(FocusRecoveryAction.WAIT, false, 0L, 500L),
            decideFocusRecovery(FocusInterruption.Paused(true), unarmed.copy(hardSideInterruption = true),
                10_000L, FocusRecoveryTrigger.FOREGROUND),
        )
    }

    /** 各状态保持既定静默阈值，未达阈值的复检不会重置静默起点 */
    @Test
    fun usesExistingQuietDelaysInBothAppStates() {
        for (foreground in listOf(false, true)) {
            val delays = listOf(
                if (foreground) 200L else 1_500L, if (foreground) 200L else 700L,
                700L, if (foreground) 200L else 700L, 700L,
            )
            for ((state, delay) in recoveringStates.zip(delays)) {
                assertEquals(
                    FocusRecoveryDecision(FocusRecoveryAction.CHECK_QUIET, true, 2_000L, delay - 100L),
                    decideFocusRecovery(state, quiet.copy(appInForeground = foreground),
                        2_100L, FocusRecoveryTrigger.QUIET_CHECK),
                )
            }
        }
    }

    /** 保留共存与永久暂停的 4 秒兜底，以及短暂暂停的 6 秒兜底 */
    @Test
    fun unarmedFallbackStillReclaimsCoexistFocusAfterFourSeconds() {
        val cases = listOf(
            Triple(FocusInterruption.CoexistLost, 4_000L, FocusRecoveryAction.RECLAIM),
            Triple(FocusInterruption.Paused(true), 4_000L, FocusRecoveryAction.RESUME),
            Triple(FocusInterruption.Paused(false), 6_000L, FocusRecoveryAction.RESUME),
        )
        val unarmed = quiet.copy(resumeArmed = false)
        for ((state, timeout, action) in cases) {
            assertEquals(
                FocusRecoveryDecision(FocusRecoveryAction.WAIT, false, 2_000L, 500L),
                decideFocusRecovery(state, unarmed, 2_000L + timeout - 1L),
            )
            val ready = decideFocusRecovery(state, unarmed, 2_000L + timeout)
            assertEquals(FocusRecoveryDecision(FocusRecoveryAction.CHECK_QUIET, true, 2_000L), ready)
            assertEquals(FocusRecoveryDecision(action, true, 2_000L),
                decideFocusRecovery(state, unarmed.copy(resumeArmed = ready.resumeArmed),
                    2_000L + timeout, FocusRecoveryTrigger.QUIET_CHECK))
        }
    }

    /**
     * 对方停止发声且已经观察到或由前台放行、安静时间达标时可续播
     */
    @Test
    fun reclaimsWhenOtherAudioIsQuietLongEnoughAndResumeArmed() {
        assertTrue(shouldReclaimAudioFocus(true, true, false, true, 700L, 700L))
        assertTrue(shouldReclaimAudioFocus(true, true, false, true, 900L, 700L))
    }

    /**
     * 其他应用仍在发声时不能抢占焦点
     */
    @Test
    fun waitsWhileOtherAudioIsActive() {
        assertFalse(shouldReclaimAudioFocus(true, true, true, true, 5_000L, 700L))
    }

    /**
     * 对方刚停声、安静时间不足去抖时不能立刻续播，避免视频短暂缓冲时抢焦点
     */
    @Test
    fun waitsDuringQuietDebounce() {
        assertFalse(shouldReclaimAudioFocus(true, true, false, true, 200L, 700L))
    }

    /**
     * 还没看到对方发声、也未回到前台时不能贸然续播，避免打断正在启动的视频
     */
    @Test
    fun waitsUntilResumeIsArmed() {
        assertFalse(shouldReclaimAudioFocus(true, true, false, false, 5_000L, 700L))
    }

    /**
     * 用户主动暂停或未处于中断时都不自动续播
     */
    @Test
    fun ignoresUserPauseAndNoInterruption() {
        assertFalse(shouldReclaimAudioFocus(false, true, false, true, 5_000L, 700L))
        assertFalse(shouldReclaimAudioFocus(true, false, false, true, 5_000L, 700L))
    }

    /**
     * 回到前台去抖最短，后台永久丢失次之，短暂丢失兜底最长
     */
    @Test
    fun choosesResumeDelayByFocusKindAndForeground() {
        val foreground = audioFocusResumeDelayMs(permanentLoss = true, appInForeground = true)
        val recentForeground = audioFocusResumeDelayMs(permanentLoss = false, appInForeground = true)
        val permanentBackground = audioFocusResumeDelayMs(permanentLoss = true, appInForeground = false)
        val transientBackground = audioFocusResumeDelayMs(permanentLoss = false, appInForeground = false)
        assertTrue(foreground > 0L)
        assertEquals(foreground, recentForeground)
        assertTrue(foreground < permanentBackground)
        assertTrue(permanentBackground < transientBackground)
    }

    /**
     * 对方静音占焦或短于停稳窗口时，后台持续静默达到兜底阈值后允许恢复焦点
     */
    @Test
    fun armsUnarmedResumeAfterSilenceTimeout() {
        assertFalse(
            shouldArmUnarmedFocusResume(
                permanentLoss = true,
                silentForMs = FOCUS_PERMANENT_UNARMED_RESUME_DELAY_MS - 1L,
                hardSideInterruption = false,
                appInForeground = false,
            ),
        )
        assertTrue(
            shouldArmUnarmedFocusResume(
                permanentLoss = true,
                silentForMs = FOCUS_PERMANENT_UNARMED_RESUME_DELAY_MS,
                hardSideInterruption = false,
                appInForeground = false,
            ),
        )
        assertFalse(
            shouldArmUnarmedFocusResume(
                permanentLoss = false,
                silentForMs = FOCUS_TRANSIENT_UNARMED_RESUME_DELAY_MS - 1L,
                hardSideInterruption = false,
                appInForeground = false,
            ),
        )
        assertTrue(
            shouldArmUnarmedFocusResume(
                permanentLoss = false,
                silentForMs = FOCUS_TRANSIENT_UNARMED_RESUME_DELAY_MS,
                hardSideInterruption = false,
                appInForeground = false,
            ),
        )
    }

    /**
     * 通话、录音或闹钟等硬中断进行中，无论静默多久或回到前台都不得抢回焦点
     */
    @Test
    fun neverArmsUnarmedResumeDuringHardSideInterruption() {
        assertFalse(
            shouldArmUnarmedFocusResume(
                permanentLoss = true,
                silentForMs = 60_000L,
                hardSideInterruption = true,
                appInForeground = false,
            ),
        )
        assertFalse(
            shouldArmUnarmedFocusResume(
                permanentLoss = false,
                silentForMs = 0L,
                hardSideInterruption = true,
                appInForeground = true,
            ),
        )
    }

    /**
     * 无硬中断时回到前台立即放行续播，覆盖未归还 GAIN 的短暂焦点丢失
     */
    @Test
    fun armsUnarmedResumeImmediatelyInForegroundWhenSafe() {
        assertTrue(
            shouldArmUnarmedFocusResume(
                permanentLoss = true,
                silentForMs = 0L,
                hardSideInterruption = false,
                appInForeground = true,
            ),
        )
        assertTrue(
            shouldArmUnarmedFocusResume(
                permanentLoss = false,
                silentForMs = 0L,
                hardSideInterruption = false,
                appInForeground = true,
            ),
        )
    }
}
