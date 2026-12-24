package com.splayer.next.plugins

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Cookie 持久化加密工具
 *
 * 使用 AndroidKeyStore 中不可导出的 AES 密钥做 AES-256-GCM 加密，
 * 密钥材料由系统密钥库保管，备份被禁用后也无法随应用数据迁移
 */
object CookieVaultCipher {
    /** 系统密钥库名称 */
    private const val KEYSTORE = "AndroidKeyStore"

    /** Cookie 加密密钥别名 */
    private const val KEY_ALIAS = "splayer_http_cookie_vault"

    /** 变换算法 */
    private const val TRANSFORMATION = "AES/GCM/NoPadding"

    /** 密文前缀，用于区分历史明文数据 */
    private const val PREFIX = "v1:"

    /** GCM 推荐 IV 长度，字节 */
    private const val IV_BYTES = 12

    /** GCM 认证标签长度，位 */
    private const val TAG_BITS = 128

    /**
     * 判断存储值是否已加密
     * @param raw - SharedPreferences 中保存的原始字符串
     * @returns 带加密前缀时为 true
     */
    fun isEncrypted(raw: String): Boolean = raw.startsWith(PREFIX)

    /**
     * 加密明文
     * @param plain - 待加密文本
     * @returns 带版本前缀的 Base64 密文
     */
    fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        val encrypted = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        return PREFIX + Base64.encodeToString(cipher.iv + encrypted, Base64.NO_WRAP)
    }

    /**
     * 解密已加密文本
     * @param stored - 带版本前缀的 Base64 密文
     * @returns 解密后的明文
     */
    fun decrypt(stored: String): String {
        val payload = Base64.decode(stored.removePrefix(PREFIX), Base64.NO_WRAP)
        require(payload.size > IV_BYTES) { "密文长度不合法" }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(
            Cipher.DECRYPT_MODE,
            secretKey(),
            GCMParameterSpec(TAG_BITS, payload, 0, IV_BYTES),
        )
        return String(
            cipher.doFinal(payload, IV_BYTES, payload.size - IV_BYTES),
            Charsets.UTF_8,
        )
    }

    /**
     * 获取或创建不可导出的 AES-256 密钥
     * @returns 系统密钥库中的密钥
     */
    @Synchronized
    private fun secretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build(),
        )
        return generator.generateKey()
    }
}
