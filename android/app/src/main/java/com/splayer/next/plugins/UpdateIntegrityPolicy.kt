package com.splayer.next.plugins

import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.net.URI
import java.security.MessageDigest
import java.util.Locale

/** 更新包不满足 HTTPS、大小或摘要约束时抛出的明确失败 */
internal class UpdateIntegrityException(message: String) : IOException(message)

/**
 * 应用更新的纯逻辑完整性策略：限制 HTTPS 传输，并按发布元数据流式校验安装包
 */
internal object UpdateIntegrityPolicy {
    private const val COPY_BUFFER_BYTES = 64 * 1024
    private val SHA256_PATTERN = Regex("[0-9a-fA-F]{64}")

    private const val MISSING_HASH = "缺少有效的 SHA-256 摘要，无法校验安装包"
    private const val INVALID_SIZE = "缺少有效的安装包大小，无法校验安装包"
    private const val EMPTY_FILE = "安装包文件为空，已拒绝安装包"
    private const val SIZE_MISMATCH = "安装包大小与发布信息不一致，已拒绝安装包"
    private const val HASH_MISMATCH = "安装包 SHA-256 校验不匹配，已拒绝安装包"

    /**
     * 严格校验外部传入的 SHA-256 十六进制摘要
     * @param raw - 64 位十六进制字符串，允许大小写
     * @returns 小写摘要，空值、带前缀或长度非法时为 null
     */
    fun normalizeSha256(raw: String?): String? {
        if (raw == null || !SHA256_PATTERN.matches(raw)) return null
        return raw.lowercase(Locale.ROOT)
    }

    /**
     * 校验更新请求地址只能是无凭据、无片段的 HTTPS 地址
     * @param raw - 候选下载地址
     * @returns 地址可安全用于 HTTPS 下载时为 true
     */
    fun isHttpsUrl(raw: String?): Boolean {
        if (raw.isNullOrEmpty()) return false
        if (raw.any { it <= ' ' || it == '\u007f' || it.isWhitespace() || it == '\\' }) return false
        val uri = try {
            URI(raw)
        } catch (_: Exception) {
            return false
        }
        if (!"https".equals(uri.scheme, ignoreCase = true) || uri.isOpaque) return false
        if (uri.rawUserInfo != null || uri.rawFragment != null) return false
        if (uri.host.isNullOrBlank() || uri.rawAuthority.isNullOrBlank()) return false
        return uri.port == -1 || uri.port in 1..65535
    }

    /**
     * 流式读取文件并核对发布信息中的字节数与 SHA-256，不把整个安装包读进内存
     *
     * 当 `expectedSize > 0` 时严格核对字节数；当 `expectedSize == 0`（如 Atom 源未提供大小）时
     * 要求文件非空并严格核对 64 位 SHA-256 摘要
     * @param file - 待校验的临时或待安装文件
     * @param expectedSize - 发布元数据给出的预期字节数，0 表示大小未知
     * @param expectedSha256 - 发布元数据给出的 64 位十六进制摘要
     * @returns 校验通过的实际字节数
     */
    @Throws(IOException::class)
    fun verifyFile(file: File, expectedSize: Long, expectedSha256: String): Long {
        val expectedHash = normalizeSha256(expectedSha256)
            ?: throw UpdateIntegrityException(MISSING_HASH)
        if (expectedSize < 0L) throw UpdateIntegrityException(INVALID_SIZE)
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(COPY_BUFFER_BYTES)
        var total = 0L
        FileInputStream(file).use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (read == 0) continue
                total += read
                if (expectedSize > 0L && total > expectedSize) {
                    throw UpdateIntegrityException(SIZE_MISMATCH)
                }
                digest.update(buffer, 0, read)
            }
        }
        if (expectedSize > 0L) {
            if (total != expectedSize) throw UpdateIntegrityException(SIZE_MISMATCH)
        } else if (total <= 0L) {
            throw UpdateIntegrityException(EMPTY_FILE)
        }
        val actual = digest.digest().joinToString("") { byte ->
            String.format(Locale.ROOT, "%02x", byte)
        }
        if (actual != expectedHash) throw UpdateIntegrityException(HASH_MISMATCH)
        return total
    }
}
