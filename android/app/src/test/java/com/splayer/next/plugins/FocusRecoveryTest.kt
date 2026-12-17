package com.splayer.next.plugins

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 永久丢失音频焦点后的自动续播判定单测
 *
 * 只有用户仍想播放、处于永久丢失中断、对方已停声且具备续播条件时才重新申请焦点
 */
class FocusRecoveryTest {
    /**
     * 对方停止发声且已经观察到或由前台放行时可续播
     */
    @Test
    fun reclaimsWhenOtherAudioIsQuietAndResumeArmed() {
        assertTrue(shouldReclaimAudioFocus(true, true, true, false, true))
    }

    /**
     * 其他应用仍在发声时不能抢占焦点
     */
    @Test
    fun waitsWhileOtherAudioIsActive() {
        assertFalse(shouldReclaimAudioFocus(true, true, true, true, true))
    }

    /**
     * 还没看到对方发声、也未回到前台时不能贸然续播，避免打断正在启动的视频
     */
    @Test
    fun waitsUntilResumeIsArmed() {
        assertFalse(shouldReclaimAudioFocus(true, true, true, false, false))
    }

    /**
     * 短暂丢失由系统递回 GAIN 恢复，用户主动暂停或未处于中断时都不走永久丢失续播
     */
    @Test
    fun ignoresTransientLossAndUserPause() {
        assertFalse(shouldReclaimAudioFocus(true, true, false, false, true))
        assertFalse(shouldReclaimAudioFocus(false, true, true, false, true))
        assertFalse(shouldReclaimAudioFocus(true, false, true, false, true))
    }
}
