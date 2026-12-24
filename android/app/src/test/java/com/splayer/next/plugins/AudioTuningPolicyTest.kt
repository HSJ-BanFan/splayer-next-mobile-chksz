package com.splayer.next.plugins

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/**
 * 均衡器频段映射与播放参数约束的纯逻辑单测
 */
class AudioTuningPolicyTest {
    /** 设备范围比请求窄时裁剪每个频段，不因整组越界放弃应用 */
    @Test
    fun mapBandGainsClampsEqualSizedRequestToNarrowDeviceRange() {
        val mapped = AudioTuningPolicy.mapBandGains(
            floatArrayOf(-12f, 30f, 0f),
            doubleArrayOf(100.0, 1000.0, 8000.0),
            -3f,
            3f,
        )

        assertArrayEquals(floatArrayOf(-3f, 3f, 0f), mapped, 0.001f)
    }

    /** 请求频段数与设备不同时映射到真实中心频率，并全部落在设备范围 */
    @Test
    fun mapBandGainsResamplesLegacyTenBandsIntoDeviceRange() {
        val requested = floatArrayOf(0f, 24f, -24f, -3f, 0f, 3f, 24f, -24f, 0f, 12f)
        val mapped = AudioTuningPolicy.mapBandGains(
            requested,
            doubleArrayOf(62.0, 1000.0, 16000.0),
            -4f,
            4f,
        )

        assertArrayEquals(floatArrayOf(4f, 3f, 4f), mapped, 0.001f)
    }

    /** 前置增益仅接受 0 至 12 dB，超出范围由原生拒绝 */
    @Test
    fun validateEqualizerRequestRejectsNegativePreamp() {
        val bands = floatArrayOf(0f, 1f, 2f)

        AudioTuningPolicy.validateEqualizerRequest(bands, 0f)
        AudioTuningPolicy.validateEqualizerRequest(bands, 12f)
        assertThrows(IllegalArgumentException::class.java) {
            AudioTuningPolicy.validateEqualizerRequest(bands, -1f)
        }
    }
}
