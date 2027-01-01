package com.splayer.next.plugins

import okhttp3.MediaType
import okhttp3.RequestBody
import okio.BufferedSink

/** 标记不可自动重复提交的业务体，连接恢复仍可在请求体发送前进行 */
internal class SingleSubmissionBody(private val body: RequestBody) : RequestBody() {
    /**
     * 保留原请求体的媒体类型
     * @returns 请求体媒体类型
     */
    override fun contentType(): MediaType? = body.contentType()

    /**
     * 保留原请求体的字节长度
     * @returns 请求体字节数
     */
    override fun contentLength(): Long = body.contentLength()

    /**
     * 告知 OkHttp 请求体不可用于连接恢复、重定向或响应重试
     * @returns 始终为 true
     */
    override fun isOneShot(): Boolean = true

    /**
     * 将原业务体写入连接
     * @param sink - 请求输出流
     */
    override fun writeTo(sink: BufferedSink) = body.writeTo(sink)
}
