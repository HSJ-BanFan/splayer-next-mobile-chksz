package com.splayer.next.plugins

import androidx.media3.common.C
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy

/**
 * 媒体地址被拒绝或失效时立即交给上层刷新，其余错误保留默认退避
 * @param minimumLoadableRetryCount - 主加载或预置窗口原有的最小重试次数
 */
internal class MediaUrlLoadErrorHandlingPolicy(minimumLoadableRetryCount: Int) :
    DefaultLoadErrorHandlingPolicy(minimumLoadableRetryCount) {
    /**
     * 停止对已被服务器明确拒绝的地址重试，保留包装异常中的 HTTP 状态
     * @param loadErrorInfo - 当前媒体请求的异常和累计失败次数
     * @returns 默认重试等待毫秒数，地址需要刷新时返回 C.TIME_UNSET
     */
    override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
        var cause: Throwable? = loadErrorInfo.exception
        while (cause != null) {
            if (cause is HttpDataSource.InvalidResponseCodeException) {
                when (cause.responseCode) {
                    401, 403, 410 -> return C.TIME_UNSET
                }
            }
            cause = cause.cause
        }
        return super.getRetryDelayMsFor(loadErrorInfo)
    }
}
