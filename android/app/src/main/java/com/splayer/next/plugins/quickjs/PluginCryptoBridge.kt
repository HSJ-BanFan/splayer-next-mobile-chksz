package com.splayer.next.plugins.quickjs

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import java.util.zip.Deflater
import java.util.zip.DeflaterOutputStream
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import java.util.zip.Inflater
import java.util.zip.InflaterInputStream
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * 原生插件沙箱加解密、压缩与编码桥接（纯 JDK 实现）
 *
 * 为 QuickJS 内的 `splayer.utils` 与 `lx.utils` 提供高性能实现，
 * 避免在受限内存的 JS 引擎里携带大体积纯 JS 加密垫片
 */
internal object PluginCryptoBridge {
    private val secureRandom = SecureRandom()
    private val lowerHex = "0123456789abcdef".toCharArray()

    /**
     * 计算消息摘要并返回小写十六进制字符串
     * @param algorithm - `MD5` / `SHA-1` / `SHA-256`
     * @param inputBase64 - 原始字节的 Base64 编码
     */
    fun digestHex(algorithm: String, inputBase64: String): String {
        val bytes = decodeBase64(inputBase64)
        val normalized = when (algorithm.lowercase()) {
            "md5" -> "MD5"
            "sha1", "sha-1" -> "SHA-1"
            "sha256", "sha-256" -> "SHA-256"
            else -> throw IllegalArgumentException("不支持的摘要算法: $algorithm")
        }
        return toHex(MessageDigest.getInstance(normalized).digest(bytes))
    }

    /**
     * 计算 HMAC 并返回小写十六进制字符串
     * @param algorithm - `md5` / `sha1` / `sha256`
     * @param keyBase64 - 密钥字节 Base64
     * @param inputBase64 - 待签数据 Base64
     */
    fun hmacHex(algorithm: String, keyBase64: String, inputBase64: String): String {
        val jca = when (algorithm.lowercase()) {
            "md5" -> "HmacMD5"
            "sha1", "sha-1" -> "HmacSHA1"
            "sha256", "sha-256" -> "HmacSHA256"
            else -> throw IllegalArgumentException("不支持的 HMAC 算法: $algorithm")
        }
        val keyBytes = decodeBase64(keyBase64)
        val dataBytes = decodeBase64(inputBase64)
        val mac = Mac.getInstance(jca)
        mac.init(SecretKeySpec(keyBytes, jca))
        return toHex(mac.doFinal(dataBytes))
    }

    /**
     * 生成随机字节并返回 Base64
     * @param size - 字节数（上限 64KB，防止恶意分配）
     */
    fun randomBytesBase64(size: Int): String {
        require(size in 0..65_536) { "randomBytes 长度超出允许范围: $size" }
        val out = ByteArray(size)
        secureRandom.nextBytes(out)
        return encodeBase64(out)
    }

    /**
     * AES 加解密（支持 `aes-128/192/256-(cbc|ecb)`，PKCS5/PKCS7 填充）
     * @param encrypt - true 加密，false 解密
     * @param dataBase64 - 输入数据 Base64
     * @param keyBase64 - 密钥 Base64
     * @param mode - 模式字符串
     * @param ivBase64 - 可选 IV Base64（CBC 模式必填）
     * @returns 输出数据 Base64
     */
    fun aesTransformBase64(
        encrypt: Boolean,
        dataBase64: String,
        keyBase64: String,
        mode: String,
        ivBase64: String?,
    ): String {
        val normalized = mode.trim().lowercase()
        val match = Regex("^aes-(128|192|256)-(cbc|ecb)$").matchEntire(normalized)
            ?: throw IllegalArgumentException("不支持的 AES 模式: $mode")
        val expectedKeyBytes = match.groupValues[1].toInt() / 8
        val blockMode = match.groupValues[2].uppercase()

        val keyBytes = decodeBase64(keyBase64)
        require(keyBytes.size == expectedKeyBytes) {
            "AES 密钥长度不匹配: 期望 $expectedKeyBytes 字节，实际 ${keyBytes.size}"
        }
        val cipher = Cipher.getInstance("AES/$blockMode/PKCS5Padding")
        val keySpec = SecretKeySpec(keyBytes, "AES")
        val opMode = if (encrypt) Cipher.ENCRYPT_MODE else Cipher.DECRYPT_MODE
        if (blockMode == "CBC") {
            val ivBytes = if (ivBase64.isNullOrEmpty()) ByteArray(16) else decodeBase64(ivBase64)
            require(ivBytes.size == 16) { "AES-CBC IV 必须为 16 字节" }
            cipher.init(opMode, keySpec, IvParameterSpec(ivBytes))
        } else {
            cipher.init(opMode, keySpec)
        }
        return encodeBase64(cipher.doFinal(decodeBase64(dataBase64)))
    }

    /**
     * RSA 公钥加密
     * @param dataBase64 - 明文 Base64
     * @param publicKeyPem - PEM 或纯 Base64 公钥
     * @param noPaddingBlockSize - 大于 0 时左补零到定长并使用 `NoPadding`（LX 兼容）
     * @returns 密文 Base64
     */
    fun rsaEncryptBase64(
        dataBase64: String,
        publicKeyPem: String,
        noPaddingBlockSize: Int = 0,
    ): String {
        val cleaned = publicKeyPem
            .replace("-----BEGIN PUBLIC KEY-----", "")
            .replace("-----END PUBLIC KEY-----", "")
            .replace("-----BEGIN RSA PUBLIC KEY-----", "")
            .replace("-----END RSA PUBLIC KEY-----", "")
            .replace(Regex("\\s+"), "")
        val keyBytes = Base64.getDecoder().decode(cleaned)
        val publicKey = KeyFactory.getInstance("RSA").generatePublic(X509EncodedKeySpec(keyBytes))
        val input = decodeBase64(dataBase64)
        val cipher = if (noPaddingBlockSize > 0) {
            val padded = ByteArray(noPaddingBlockSize)
            val copyLen = minOf(input.size, noPaddingBlockSize)
            System.arraycopy(input, 0, padded, noPaddingBlockSize - copyLen, copyLen)
            Cipher.getInstance("RSA/ECB/NoPadding").also { it.init(Cipher.ENCRYPT_MODE, publicKey) }
                .doFinal(padded)
        } else {
            Cipher.getInstance("RSA/ECB/PKCS1Padding").also { it.init(Cipher.ENCRYPT_MODE, publicKey) }
                .doFinal(input)
        }
        return encodeBase64(cipher)
    }

    /**
     * 执行 zlib / gzip 压缩或解压（限制输出不超过 8MB，防止压缩炸弹）
     * @param op - `inflate` / `deflate` / `gunzip` / `gzip`
     * @param inputBase64 - 输入字节 Base64
     */
    fun zlibTransformBase64(op: String, inputBase64: String): String {
        val input = decodeBase64(inputBase64)
        val output = when (op.lowercase()) {
            "inflate" -> InflaterInputStream(ByteArrayInputStream(input), Inflater()).use {
                readLimited(it)
            }
            "gunzip" -> GZIPInputStream(ByteArrayInputStream(input)).use {
                readLimited(it)
            }
            "deflate" -> {
                val out = ByteArrayOutputStream()
                DeflaterOutputStream(out, Deflater()).use { it.write(input) }
                out.toByteArray()
            }
            "gzip" -> {
                val out = ByteArrayOutputStream()
                GZIPOutputStream(out).use { it.write(input) }
                out.toByteArray()
            }
            else -> throw IllegalArgumentException("不支持的 zlib 操作: $op")
        }
        return encodeBase64(output)
    }

    /**
     * 将 Base64 字符串解码为原始字节
     * @param value - Base64 文本（自动忽略空白）
     */
    fun decodeBase64(value: String): ByteArray {
        if (value.isEmpty()) return ByteArray(0)
        return Base64.getDecoder().decode(value.replace(Regex("\\s+"), ""))
    }

    /**
     * 将字节编码为无换行 Base64
     * @param bytes - 原始字节
     */
    fun encodeBase64(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)

    /** 防止压缩炸弹撑爆原生堆 */
    private fun readLimited(stream: java.io.InputStream): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0L
        while (true) {
            val read = stream.read(buf)
            if (read < 0) break
            total += read
            if (total > PluginSandboxBudget.DEFAULT_MAX_RESPONSE_BYTES) {
                throw PluginSandboxException(
                    PluginSandboxFailureReason.RESPONSE_TOO_LARGE,
                    "解压数据超过 8MB 上限",
                )
            }
            out.write(buf, 0, read)
        }
        return out.toByteArray()
    }

    private fun toHex(bytes: ByteArray): String {
        val out = CharArray(bytes.size * 2)
        for (i in bytes.indices) {
            val v = bytes[i].toInt() and 0xFF
            out[i * 2] = lowerHex[v ushr 4]
            out[i * 2 + 1] = lowerHex[v and 0x0F]
        }
        return String(out)
    }
}
