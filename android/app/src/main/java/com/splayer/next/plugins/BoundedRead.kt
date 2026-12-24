package com.splayer.next.plugins

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream

/**
 * 带硬上限的流读取工具
 *
 * 用于响应体与图片等桥接前需要整体读入内存的内容，
 * 超过上限立即中止，避免大内容把主进程内存撑爆
 */
object BoundedRead {
    /**
     * 超出读取上限时抛出的异常
     * @param limit - 允许的最大字节数
     * @param message - 错误描述
     */
    class LimitExceededException(val limit: Long, message: String) : IOException(message)

    /**
     * 读取输入流，累计字节数超过上限时抛出异常
     * @param stream - 待读取的输入流，不负责关闭
     * @param limit - 允许的最大字节数
     * @param bufferSize - 读取缓冲区大小，字节
     * @returns 读取到的全部字节
     */
    fun readBounded(stream: InputStream, limit: Long, bufferSize: Int = 64 * 1024): ByteArray {
        require(limit >= 0) { "limit 不能为负数" }
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(bufferSize)
        var total = 0L
        while (true) {
            val read = stream.read(buffer)
            if (read == -1) break
            total += read
            if (total > limit) {
                throw LimitExceededException(limit, "内容超过 $limit 字节上限")
            }
            output.write(buffer, 0, read)
        }
        return output.toByteArray()
    }
}
