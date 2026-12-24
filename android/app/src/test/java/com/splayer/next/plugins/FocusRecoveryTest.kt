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
     * 短暂丢失与永久丢失都保留观察任务，短暂丢失没等到 GAIN 时也能兜底
     */
    @Test
    fun watchesBothTransientAndPermanentInterruptions() {
        assertTrue(shouldWatchAudioFocusRecovery(true, true, true))
        assertFalse(shouldWatchAudioFocusRecovery(false, true, true))
        assertFalse(shouldWatchAudioFocusRecovery(true, false, true))
        assertFalse(shouldWatchAudioFocusRecovery(true, true, false))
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
