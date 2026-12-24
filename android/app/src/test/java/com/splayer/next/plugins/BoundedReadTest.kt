package com.splayer.next.plugins

import java.io.ByteArrayInputStream
import java.io.InputStream
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test

/**
 * 带上限流读取的单元测试
 *
 * 覆盖恰好达到上限、超过上限与零上限三种边界
 */
class BoundedReadTest {
    /**
     * 未超过上限时应完整读回内容
     */
    @Test
    fun readsContentWithinLimit() {
        val payload = ByteArray(10) { it.toByte() }
        val bytes = BoundedRead.readBounded(ByteArrayInputStream(payload), 16)
        assertArrayEquals(payload, bytes)
    }

    /**
     * 恰好等于上限时应读取成功
     */
    @Test
    fun acceptsExactLimit() {
        val payload = ByteArray(16) { (it + 1).toByte() }
        val bytes = BoundedRead.readBounded(ByteArrayInputStream(payload), 16)
        assertArrayEquals(payload, bytes)
    }

    /**
     * 超过上限时应抛出异常并带上限制值
     */
    @Test
    fun rejectsOversizedContent() {
        val stream: InputStream = ByteArrayInputStream(ByteArray(17))
        try {
            BoundedRead.readBounded(stream, 16)
            fail("超过上限应抛出 LimitExceededException")
        } catch (error: BoundedRead.LimitExceededException) {
            assertEquals(16L, error.limit)
            assertEquals("内容超过 16 字节上限", error.message)
        }
    }

    /**
     * 上限为零时只允许空内容
     */
    @Test
    fun zeroLimitAllowsOnlyEmptyContent() {
        assertArrayEquals(
            ByteArray(0),
            BoundedRead.readBounded(ByteArrayInputStream(ByteArray(0)), 0),
        )
        try {
            BoundedRead.readBounded(ByteArrayInputStream(byteArrayOf(1)), 0)
            fail("非空内容应被拒绝")
        } catch (error: BoundedRead.LimitExceededException) {
            assertEquals(0L, error.limit)
        }
    }
}
