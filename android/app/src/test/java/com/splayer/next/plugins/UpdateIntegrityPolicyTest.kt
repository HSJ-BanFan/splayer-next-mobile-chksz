package com.splayer.next.plugins

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/**
 * 更新完整性策略的 JVM 单测，不依赖 Android 运行时
 */
class UpdateIntegrityPolicyTest {
    private val files = mutableListOf<File>()

    @After
    fun cleanup() {
        files.forEach { it.delete() }
    }

    /**
     * 写入测试文件并登记回收
     * @param bytes - 文件内容
     * @returns 临时文件
     */
    private fun fixture(bytes: ByteArray): File =
        Files.createTempFile("splayer-update-", ".apk").toFile().also {
            it.writeBytes(bytes)
            files += it
        }

    /** 小写、大写摘要均规范成小写；空值、带前缀、空白或非十六进制都要拒绝 */
    @Test
    fun normalizeSha256AcceptsOnlyRawHexDigest() {
        val upper = "ABCDEF".repeat(10) + "0123"
        assertEquals(upper.lowercase(), UpdateIntegrityPolicy.normalizeSha256(upper))
        assertEquals(
            "0123456789abcdef".repeat(4),
            UpdateIntegrityPolicy.normalizeSha256("0123456789abcdef".repeat(4)),
        )
        assertNull(UpdateIntegrityPolicy.normalizeSha256(null))
        assertNull(UpdateIntegrityPolicy.normalizeSha256(""))
        assertNull(UpdateIntegrityPolicy.normalizeSha256("abc"))
        assertNull(UpdateIntegrityPolicy.normalizeSha256("a".repeat(63)))
        assertNull(UpdateIntegrityPolicy.normalizeSha256("a".repeat(65)))
        assertNull(UpdateIntegrityPolicy.normalizeSha256("g".repeat(64)))
        assertNull(UpdateIntegrityPolicy.normalizeSha256("a".repeat(64) + " "))
        assertNull(UpdateIntegrityPolicy.normalizeSha256("sha256:" + "a".repeat(64)))
    }

    /** 只接受有主机、无凭据和片段的 HTTPS 地址，HTTP 与其它协议一律拒绝 */
    @Test
    fun onlyHttpsUrlsAreAllowed() {
        assertTrue(UpdateIntegrityPolicy.isHttpsUrl("https://github.com/a/b/releases/download/v1/app.apk"))
        assertTrue(UpdateIntegrityPolicy.isHttpsUrl("HTTPS://github.com:443/app.apk?sig=abc"))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl("http://github.com/a/app.apk"))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl("ftp://github.com/a/app.apk"))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl("javascript:alert(1)"))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl("//github.com/a/app.apk"))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl(""))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl(null))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl("https://user:pass@github.com/a/app.apk"))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl("https://github.com/a/app.apk#fragment"))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl("https://github.com/a\n/app.apk"))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl("https://github.com/a\\b/app.apk"))
        assertFalse(UpdateIntegrityPolicy.isHttpsUrl("https:///app.apk"))
    }

    /** 摘要与大小都匹配时返回实际校验字节数，跨读缓冲区仍正确 */
    @Test
    fun matchingDigestAndSizePassWithStreaming() {
        val bytes = ByteArray(150_000) { index -> (index % 251).toByte() }
        val file = fixture(bytes)
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it) }
        val verified = UpdateIntegrityPolicy.verifyFile(file, bytes.size.toLong(), digest.uppercase())
        assertEquals(bytes.size.toLong(), verified)
    }

    /** Atom 源大小未知（expectedSize == 0）时允许非空文件，仍严格校验 SHA-256 */
    @Test
    fun unknownSizePassesWhenNonEmptyAndDigestMatches() {
        val bytes = "atom-apk-content".toByteArray()
        val file = fixture(bytes)
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it) }
        assertEquals(bytes.size.toLong(), UpdateIntegrityPolicy.verifyFile(file, 0L, digest))

        val tamperedError = assertThrows(UpdateIntegrityException::class.java) {
            UpdateIntegrityPolicy.verifyFile(file, 0L, "b".repeat(64))
        }
        assertTrue(tamperedError.message.orEmpty().contains("SHA-256"))

        val emptyFile = fixture(ByteArray(0))
        val emptyDigest = java.security.MessageDigest.getInstance("SHA-256").digest(ByteArray(0))
            .joinToString("") { "%02x".format(it) }
        val emptyError = assertThrows(UpdateIntegrityException::class.java) {
            UpdateIntegrityPolicy.verifyFile(emptyFile, 0L, emptyDigest)
        }
        assertTrue(emptyError.message.orEmpty().contains("空"))
    }

    /** 文件内容被替换时摘要不匹配，必须明确失败并提及 SHA-256 */
    @Test
    fun digestMismatchFailsExplicitly() {
        val file = fixture("tampered-apk".toByteArray())
        val expected = "a".repeat(64)
        val error = assertThrows(UpdateIntegrityException::class.java) {
            UpdateIntegrityPolicy.verifyFile(file, file.length(), expected)
        }
        assertTrue(error.message.orEmpty().contains("SHA-256"))
        assertTrue(error.message.orEmpty().contains("不匹配"))
    }

    /** 文件偏短或偏长都属于大小不匹配，不进入安装链 */
    @Test
    fun sizeMismatchFailsForShorterAndLongerFiles() {
        val bytes = "x".repeat(70_000).toByteArray()
        val file = fixture(bytes)
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it) }
        for (wrongSize in listOf(bytes.size.toLong() - 1, bytes.size.toLong() + 1)) {
            val error = assertThrows(UpdateIntegrityException::class.java) {
                UpdateIntegrityPolicy.verifyFile(file, wrongSize, digest)
            }
            assertTrue(error.message.orEmpty().contains("大小"))
            assertTrue(error.message.orEmpty().contains("不一致"))
        }
    }

    /** 缺失或非法摘要、负大小在读取文件前就拒绝 */
    @Test
    fun missingDigestOrNegativeSizeFailsExplicitly() {
        val file = fixture("apk".toByteArray())
        for (raw in listOf(null, "", "sha256:" + "a".repeat(64), "not-a-digest")) {
            val error = assertThrows(UpdateIntegrityException::class.java) {
                UpdateIntegrityPolicy.verifyFile(file, file.length(), raw ?: "")
            }
            assertTrue(error.message.orEmpty().contains("SHA-256"))
        }
        val error = assertThrows(UpdateIntegrityException::class.java) {
            UpdateIntegrityPolicy.verifyFile(file, -1L, "a".repeat(64))
        }
        assertTrue(error.message.orEmpty().contains("大小"))
    }
}
