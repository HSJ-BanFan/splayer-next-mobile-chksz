package com.splayer.next.plugins

import androidx.media3.common.C
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.source.LoadEventInfo
import androidx.media3.exoplayer.source.MediaLoadData
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import java.io.FileNotFoundException
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** 使用真实 Media3 错误对象核验失效地址交接与原有网络退避 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class MediaUrlLoadErrorHandlingPolicyTest {
    private val dataSpec = DataSpec.Builder().setUri("https://media.example.test/track.mp3").build()

    /** 主加载和预置窗口遇到鉴权拒绝或资源失效时均立即结束当前地址重试 */
    @Test
    fun rejectedMediaUrlsDoNotRetry() {
        for (minimumRetries in listOf(5, 2)) {
            val policy = policy(minimumRetries)
            for (status in listOf(403, 401, 410)) {
                for (errorCount in 1..6) {
                    assertEquals(
                        "minimum=$minimumRetries status=$status errorCount=$errorCount",
                        C.TIME_UNSET,
                        policy.getRetryDelayMsFor(loadError(httpError(status), errorCount)),
                    )
                }
            }
        }
    }

    /** 数据源包装 HTTP 异常后仍保留同一地址不可继续重试的语义 */
    @Test
    fun wrappedRejectedMediaUrlDoesNotRetry() {
        val error = IOException("source failed", httpError(403))
        assertEquals(C.TIME_UNSET, policy(5).getRetryDelayMsFor(loadError(error, 1)))
    }

    /** 限流、服务端故障和其他 HTTP 状态沿用 Media3 的零到五秒退避 */
    @Test
    fun otherHttpFailuresKeepDefaultBackoff() {
        val expectedDelays = listOf(0L, 1000L, 2000L, 3000L, 4000L, 5000L, 5000L)
        for (minimumRetries in listOf(5, 2)) {
            val policy = policy(minimumRetries)
            for (status in listOf(400, 404, 408, 416, 429, 500, 502, 503, 504)) {
                for ((index, expectedDelay) in expectedDelays.withIndex()) {
                    assertEquals(
                        "minimum=$minimumRetries status=$status errorCount=${index + 1}",
                        expectedDelay,
                        policy.getRetryDelayMsFor(loadError(httpError(status), index + 1)),
                    )
                }
            }
        }
    }

    /** 普通断流、超时和域名解析失败继续使用既有网络恢复预算 */
    @Test
    fun networkFailuresKeepDefaultBackoff() {
        val expectedDelays = listOf(0L, 1000L, 2000L, 3000L, 4000L, 5000L, 5000L)
        val errors = listOf(
            IOException("connection reset"),
            SocketTimeoutException("read timed out"),
            UnknownHostException("media.example.test"),
        )
        for (minimumRetries in listOf(5, 2)) {
            val policy = policy(minimumRetries)
            for (error in errors) {
                for ((index, expectedDelay) in expectedDelays.withIndex()) {
                    assertEquals(
                        "minimum=$minimumRetries error=${error.javaClass.simpleName} count=${index + 1}",
                        expectedDelay,
                        policy.getRetryDelayMsFor(loadError(error, index + 1)),
                    )
                }
            }
        }
    }

    /** 主加载五次与预置窗口两次的最小重试预算不因新策略改变 */
    @Test
    fun configuredMinimumRetriesArePreserved() {
        for (minimumRetries in listOf(5, 2)) {
            val policy = policy(minimumRetries)
            for (dataType in listOf(C.DATA_TYPE_MEDIA, C.DATA_TYPE_MEDIA_PROGRESSIVE_LIVE)) {
                assertEquals(minimumRetries, policy.getMinimumLoadableRetryCount(dataType))
            }
        }
    }

    /** Media3 已判定不可重试的本地文件故障继续立即失败 */
    @Test
    fun missingLocalFileKeepsDefaultFailurePolicy() {
        assertEquals(
            C.TIME_UNSET,
            policy(5).getRetryDelayMsFor(loadError(FileNotFoundException(), 1)),
        )
    }

    /**
     * 创建与生产路径相同重试预算的策略
     * @param minimumRetries - 主加载或预置窗口的最小重试次数
     * @returns 当前待验证的加载策略
     */
    private fun policy(minimumRetries: Int): MediaUrlLoadErrorHandlingPolicy =
        MediaUrlLoadErrorHandlingPolicy(minimumRetries)

    /**
     * 构造 Media3 原生 HTTP 状态异常，不通过字符串模拟错误类型
     * @param status - 音频请求返回的 HTTP 状态
     * @returns 带真实数据源上下文的响应异常
     */
    private fun httpError(status: Int): HttpDataSource.InvalidResponseCodeException =
        HttpDataSource.InvalidResponseCodeException(
            status,
            "fixture response",
            null,
            emptyMap(),
            dataSpec,
            byteArrayOf(),
        )

    /**
     * 构造播放器交给错误策略的完整加载信息
     * @param error - 本次数据源异常
     * @param errorCount - 当前地址已累计的错误次数
     * @returns 真实 Media3 加载错误上下文
     */
    private fun loadError(error: IOException, errorCount: Int): LoadErrorHandlingPolicy.LoadErrorInfo =
        LoadErrorHandlingPolicy.LoadErrorInfo(
            LoadEventInfo.Builder(1L, dataSpec, 0L).build(),
            MediaLoadData(C.DATA_TYPE_MEDIA),
            error,
            errorCount,
        )
}
