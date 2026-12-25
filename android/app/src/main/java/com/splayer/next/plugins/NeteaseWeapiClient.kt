package com.splayer.next.plugins

import android.content.Context
import com.splayer.next.BuildConfig
import okhttp3.FormBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okio.Buffer
import org.json.JSONObject
import java.io.IOException
import java.math.BigInteger
import java.net.SocketTimeoutException
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/** 网易云网页端接口域名，与渲染层 config.ts DOMAIN 对齐 */
internal const val WEAPI_DOMAIN = "https://music.163.com"

/** 网易云网页端 weapi 请求的 User-Agent，与渲染层 config.ts UA_MAP.weapi.pc 对齐 */
internal const val WEAPI_USER_AGENT =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0"

/** 网易云请求超时（秒），与渲染层 REQUEST_TIMEOUT_MS = 20000 对齐 */
private const val WEAPI_TIMEOUT_SECONDS = 20L

/** weapi 加密固定分组长度 */
private const val AES_BLOCK_SIZE = 16

/** RSA 模数长度（1024 位公钥 = 128 字节） */
private const val RSA_MODULUS_BYTES = 128

/** weapi 随机 secretKey 长度，与渲染层 randomBase62(16) 对齐 */
private const val WEAPI_SECRET_KEY_LENGTH = 16

/** weapi 加密与随机 secretKey 结果 */
internal data class WeapiPayload(
    val params: String,
    val encSecKey: String,
)

/** 一次 weapi 请求的 URL、表单体与请求头 */
internal data class WeapiEncryptedRequest(
    val url: String,
    val body: String,
    val headers: Map<String, String>,
    val payloadJson: String,
    val secretKey: String,
)

/** 网易云 weapi 客户端严格响应分类 */
internal sealed interface NeteaseWeapiResult {
    /**
     * HTTP 与业务码均成功
     * @param body - 解析后的 JSON 响应体
     */
    data class Success(val body: JSONObject) : NeteaseWeapiResult

    /**
     * 未登录、登录态失效或被登录态拦截
     * @param code - 业务码或 HTTP 状态码
     * @param message - 服务端错误描述
     */
    data class NotLoggedIn(val code: Int, val message: String) : NeteaseWeapiResult

    /**
     * 服务端限流或风控拦截，可退避后重试
     * @param code - 业务码
     * @param httpStatus - HTTP 状态码，网络层未返回时为 null
     * @param message - 服务端错误描述
     */
    data class RateLimited(
        val code: Int,
        val httpStatus: Int? = null,
        val message: String = "",
    ) : NeteaseWeapiResult

    /**
     * 瞬时网络或服务端异常，可退避重试
     * @param message - 结构化错误标记或异常描述
     * @param httpStatus - HTTP 或业务状态码，未知时为 null
     */
    data class TransientError(
        val message: String,
        val httpStatus: Int? = null,
    ) : NeteaseWeapiResult

    /**
     * 响应不是合法的 JSON 业务对象（含 HTML 错误页、纯文本与非法 JSON），绝不当作成功
     * @param reason - 结构化原因标记
     * @param httpStatus - HTTP 状态码，未知时为 null
     */
    data class InvalidResponse(
        val reason: String,
        val httpStatus: Int? = null,
    ) : NeteaseWeapiResult
}

/**
 * 网易云 weapi 纯 JDK 加密原语
 *
 * 与渲染层 `src/platform/android/online/netease/crypto.ts`、`crypto/aes.ts`、`crypto/rsa.ts`
 * 逐字节对齐：AES-128-CBC 两层加密、随机 16 位 Base62 secretKey 与裸 RSA（无填充、密钥反转）
 */
internal object NeteaseWeapiCrypto {
    /** 第一层 AES 预设密钥与初始向量，由构建阶段从渲染层 config.ts 注入 */
    val PRESET_KEY: String = BuildConfig.NETEASE_WEAPI_PRESET_KEY
    val IV: String = BuildConfig.NETEASE_WEAPI_IV
    val BASE62: String = BuildConfig.NETEASE_WEAPI_BASE62

    /** weapi RSA 公钥（SubjectPublicKeyInfo DER 的 Base64 主体） */
    val PUBLIC_KEY_BASE64: String = BuildConfig.NETEASE_WEAPI_PUBLIC_KEY_BASE64

    private val secureRandom = SecureRandom()
    private val publicKeyParts: Pair<BigInteger, BigInteger> by lazy {
        parseRsaPublicKey(PUBLIC_KEY_BASE64)
    }

    /**
     * 使用 AES-128-CBC 加密并输出 Base64 密文
     * @param text - 待加密明文
     * @param key - 16 字节 UTF-8 密钥
     * @param iv - 16 字节 UTF-8 初始向量
     * @returns Base64 编码的 PKCS7 填充密文
     */
    fun aesCbcEncryptBase64(text: String, key: String, iv: String): String {
        val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
        cipher.init(
            Cipher.ENCRYPT_MODE,
            SecretKeySpec(key.toByteArray(Charsets.UTF_8), "AES"),
            IvParameterSpec(iv.toByteArray(Charsets.UTF_8)),
        )
        val encrypted = cipher.doFinal(text.toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(encrypted)
    }

    /**
     * 使用指定 secretKey 执行 weapi 两层 AES-CBC 与裸 RSA 加密
     * @param payloadJson - 已序列化的请求 JSON 文本
     * @param secretKey - 16 位 Base62 随机密钥
     * @returns params 与 encSecKey
     */
    fun encryptWeapi(payloadJson: String, secretKey: String): WeapiPayload {
        val first = aesCbcEncryptBase64(payloadJson, PRESET_KEY, IV)
        val params = aesCbcEncryptBase64(first, secretKey, IV)
        val encSecKey = rsaEncryptRaw(secretKey.reversed(), PUBLIC_KEY_BASE64)
        return WeapiPayload(params = params, encSecKey = encSecKey)
    }

    /**
     * 生成 16 位 Base62 随机 secretKey
     * @returns 随机密钥
     */
    fun randomSecretKey(): String {
        val out = CharArray(WEAPI_SECRET_KEY_LENGTH)
        for (index in out.indices) {
            out[index] = BASE62[secureRandom.nextInt(BASE62.length)]
        }
        return String(out)
    }

    /**
     * 生成指定长度的随机小写字母串，用于 WNMCID
     * @param length - 字符数
     * @returns 随机小写字母串
     */
    fun randomLetters(length: Int): String {
        val out = CharArray(length)
        for (index in out.indices) {
            out[index] = ('a'.code + secureRandom.nextInt(26)).toChar()
        }
        return String(out)
    }

    /**
     * 生成指定长度的小写十六进制随机串
     * @param length - 字符数
     * @returns 小写十六进制串
     */
    fun randomHex(length: Int): String {
        val bytes = ByteArray((length + 1) / 2)
        secureRandom.nextBytes(bytes)
        return bytesToHex(bytes, lowercase = true).take(length)
    }

    /**
     * 裸 RSA 加密（无填充）：明文左补零到 128 字节后做模幂并输出 256 位小写十六进制
     * @param text - 待加密明文
     * @param publicKeyBase64 - SubjectPublicKeyInfo DER 的 Base64 主体
     * @returns 128 字节密文的十六进制表示
     */
    fun rsaEncryptRaw(text: String, publicKeyBase64: String = PUBLIC_KEY_BASE64): String {
        val plain = text.toByteArray(Charsets.UTF_8)
        require(plain.size <= RSA_MODULUS_BYTES) { "RSA 明文长度超过 128 字节" }
        val block = ByteArray(RSA_MODULUS_BYTES)
        plain.copyInto(block, destinationOffset = RSA_MODULUS_BYTES - plain.size)
        val (modulus, exponent) = if (publicKeyBase64 == PUBLIC_KEY_BASE64) {
            publicKeyParts
        } else {
            parseRsaPublicKey(publicKeyBase64)
        }
        val cipher = BigInteger(1, block).modPow(exponent, modulus)
        return cipher.toString(16).padStart(RSA_MODULUS_BYTES * 2, '0')
    }

    /**
     * 从 SubjectPublicKeyInfo DER Base64 解析 RSA 模数与公开指数
     * @param publicKeyBase64 - 公钥 DER Base64
     * @returns 模数与公开指数
     */
    internal fun parseRsaPublicKey(publicKeyBase64: String): Pair<BigInteger, BigInteger> {
        val der = Base64.getDecoder().decode(publicKeyBase64)
        val top = readAsn1Node(der, 0)
        require(top.tag == 0x30) { "RSA 公钥缺少顶层序列" }
        val algorithm = readAsn1Node(der, top.start)
        val bitString = readAsn1Node(der, algorithm.next)
        require(bitString.tag == 0x03) { "RSA 公钥缺少 BIT STRING" }
        val rsaSequence = readAsn1Node(der, bitString.start + 1)
        require(rsaSequence.tag == 0x30) { "RSA 公钥缺少 RSAPublicKey 序列" }
        val modulusNode = readAsn1Node(der, rsaSequence.start)
        val exponentNode = readAsn1Node(der, modulusNode.next)
        require(modulusNode.tag == 0x02 && exponentNode.tag == 0x02) { "RSA 公钥缺少模数或指数" }
        val modulus = BigInteger(1, der.copyOfRange(modulusNode.start, modulusNode.end))
        val exponent = BigInteger(1, der.copyOfRange(exponentNode.start, exponentNode.end))
        return modulus to exponent
    }

    private data class Asn1Node(
        val tag: Int,
        val start: Int,
        val end: Int,
        val next: Int,
    )

    private fun readAsn1Node(bytes: ByteArray, offset: Int): Asn1Node {
        require(offset + 1 < bytes.size) { "ASN.1 节点越界" }
        val tag = bytes[offset].toInt() and 0xFF
        var cursor = offset + 1
        var length = bytes[cursor].toInt() and 0xFF
        cursor += 1
        if (length and 0x80 != 0) {
            val lengthBytes = length and 0x7F
            require(lengthBytes in 1..4 && cursor + lengthBytes <= bytes.size) { "ASN.1 长度非法" }
            length = 0
            for (index in 0 until lengthBytes) {
                length = (length shl 8) or (bytes[cursor + index].toInt() and 0xFF)
            }
            cursor += lengthBytes
        }
        require(cursor + length <= bytes.size) { "ASN.1 内容越界" }
        return Asn1Node(tag = tag, start = cursor, end = cursor + length, next = cursor + length)
    }

    private fun bytesToHex(bytes: ByteArray, lowercase: Boolean): String {
        val alphabet = if (lowercase) "0123456789abcdef" else "0123456789ABCDEF"
        val out = CharArray(bytes.size * 2)
        for (index in bytes.indices) {
            val value = bytes[index].toInt() and 0xFF
            out[index * 2] = alphabet[value ushr 4]
            out[index * 2 + 1] = alphabet[value and 0x0F]
        }
        return String(out)
    }
}

/**
 * 网易云原生 weapi 客户端
 *
 * 复用 `SplayerHttpClients.cookieClient` 的持久 CookieJar，按渲染层 transport.ts 语义注入
 * Cookie 默认伪装字段、`__csrf` 与 `e_r=false`，并对响应做严格分类
 */
internal class NeteaseWeapiClient(
    private val client: OkHttpClient,
    private val cookiesProvider: () -> Map<String, String>,
    private val deviceIdProvider: () -> String = { NeteaseWeapiCrypto.randomHex(32) },
    private val nuidProvider: () -> String = { NeteaseWeapiCrypto.randomHex(32) },
    private val weapiDomain: String = WEAPI_DOMAIN,
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val secretKeyProvider: () -> String = { NeteaseWeapiCrypto.randomSecretKey() },
    private val randomLettersProvider: (Int) -> String = { NeteaseWeapiCrypto.randomLetters(it) },
) {
    /**
     * 组装请求侧 Cookie 参数，与渲染层 transport.ts buildCookieObject 对齐
     * @param nowMs - 当前墙钟时间戳（毫秒）
     * @returns Cookie 名值对
     */
    internal fun buildCookieObject(nowMs: Long = clock()): Map<String, String> {
        val cookies = LinkedHashMap<String, String>()
        for ((name, value) in cookiesProvider()) {
            if (name.isNotBlank() && value.isNotBlank()) cookies[name] = value
        }
        cookies.putIfAbsent("__remember_me", "true")
        cookies.putIfAbsent("ntes_kaola_ad", "1")
        if (cookies["_ntes_nuid"].isNullOrBlank()) {
            cookies["_ntes_nuid"] = nuidProvider()
        }
        if (cookies["_ntes_nnid"].isNullOrBlank()) {
            cookies["_ntes_nnid"] = "${cookies["_ntes_nuid"]},$nowMs"
        }
        if (cookies["WNMCID"].isNullOrBlank()) {
            cookies["WNMCID"] = "${randomLettersProvider(6)}.$nowMs.01.0"
        }
        if (cookies["WEVNSM"].isNullOrBlank()) {
            cookies["WEVNSM"] = "1.0.0"
        }
        if (cookies["osver"].isNullOrBlank()) {
            cookies["osver"] = DEFAULT_NETEASE_OSVER
        }
        if (cookies["deviceId"].isNullOrBlank()) {
            cookies["deviceId"] = deviceIdProvider()
        }
        if (cookies["os"].isNullOrBlank()) {
            cookies["os"] = DEFAULT_NETEASE_OS
        }
        if (cookies["channel"].isNullOrBlank()) {
            cookies["channel"] = DEFAULT_NETEASE_CHANNEL
        }
        if (cookies["appver"].isNullOrBlank()) {
            cookies["appver"] = DEFAULT_NETEASE_APPVER
        }
        if (cookies["NMTID"].isNullOrBlank()) {
            cookies["NMTID"] = "00O${NeteaseWeapiCrypto.randomHex(38)}"
        }
        return cookies
    }

    /**
     * 构造一次加密后的 weapi 请求，供发送与单测验证
     * @param uri - 接口路径，形如 `/api/homepage/more/rcmd/song`
     * @param data - 原始业务参数
     * @param nowMs - 当前墙钟时间戳（毫秒）
     * @param secretKey - 指定的 secretKey，单测用于复现确定密文
     * @returns 加密后的 URL、表单体、请求头与中间明文
     */
    internal fun buildEncryptedRequest(
        uri: String,
        data: JSONObject,
        nowMs: Long = clock(),
        secretKey: String = secretKeyProvider(),
    ): WeapiEncryptedRequest {
        val cookie = buildCookieObject(nowMs)
        val payload = JSONObject()
        val keys = data.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            payload.put(key, data.opt(key) ?: JSONObject.NULL)
        }
        payload.put("e_r", false)
        payload.put("csrf_token", cookie["__csrf"].orEmpty())
        val payloadJson = payload.toString()
        val encrypted = NeteaseWeapiCrypto.encryptWeapi(payloadJson, secretKey)
        val formBody = FormBody.Builder()
            .add("params", encrypted.params)
            .add("encSecKey", encrypted.encSecKey)
            .build()
        val buffer = Buffer()
        formBody.writeTo(buffer)
        val path = uri.removePrefix("/api/").removePrefix("/weapi/").removePrefix("/")
        val url = "${weapiDomain.trimEnd('/')}/weapi/$path"
        return WeapiEncryptedRequest(
            url = url,
            body = buffer.readUtf8(),
            headers = mapOf(
                "Content-Type" to "application/x-www-form-urlencoded",
                "Referer" to weapiDomain,
                "User-Agent" to WEAPI_USER_AGENT,
            ),
            payloadJson = payloadJson,
            secretKey = secretKey,
        )
    }

    /**
     * 发送一次 weapi POST 请求并严格分类响应
     * @param uri - 接口路径，形如 `/api/homepage/more/rcmd/song`
     * @param data - 原始业务参数
     * @returns 严格分类后的结果
     */
    fun postWeapi(uri: String, data: JSONObject): NeteaseWeapiResult {
        val encrypted = try {
            buildEncryptedRequest(uri, data)
        } catch (error: Exception) {
            return NeteaseWeapiResult.InvalidResponse("encrypt_failed:${error.message.orEmpty()}")
        }
        val request = Request.Builder()
            .url(encrypted.url)
            .post(encrypted.body.toRequestBody("application/x-www-form-urlencoded".toMediaType()))
            .apply {
                for ((name, value) in encrypted.headers) header(name, value)
            }
            .build()
        return try {
            client.newCall(request).execute().use { response ->
                classifyResponse(response.code, response.body?.string().orEmpty())
            }
        } catch (error: SocketTimeoutException) {
            NeteaseWeapiResult.TransientError("network_timeout")
        } catch (error: IOException) {
            NeteaseWeapiResult.TransientError(error.message ?: "network_io_error")
        } catch (error: Exception) {
            NeteaseWeapiResult.TransientError(error.message ?: "unexpected_error")
        }
    }

    /**
     * 按 HTTP 状态与业务码严格分类 weapi 响应，绝不把 HTML 或错误文本当成成功
     * @param httpStatus - HTTP 状态码
     * @param rawBody - 响应正文字符串
     * @returns 严格分类结果
     */
    internal fun classifyResponse(httpStatus: Int, rawBody: String): NeteaseWeapiResult {
        if (httpStatus == 401 || httpStatus == 403) {
            return NeteaseWeapiResult.NotLoggedIn(httpStatus, "http_$httpStatus")
        }
        if (httpStatus == 429 || httpStatus == 509) {
            return NeteaseWeapiResult.RateLimited(httpStatus, httpStatus, "http_$httpStatus")
        }
        if (httpStatus == 408 || httpStatus >= 500) {
            return NeteaseWeapiResult.TransientError("http_$httpStatus", httpStatus)
        }
        if (httpStatus !in 200..299) {
            return NeteaseWeapiResult.InvalidResponse("http_$httpStatus", httpStatus)
        }
        val trimmed = rawBody.trim()
        if (trimmed.isEmpty()) {
            return NeteaseWeapiResult.InvalidResponse("empty_body", httpStatus)
        }
        if (!trimmed.startsWith("{")) {
            return NeteaseWeapiResult.InvalidResponse("non_json_body", httpStatus)
        }
        val body = runCatching { JSONObject(trimmed) }.getOrNull()
            ?: return NeteaseWeapiResult.InvalidResponse("invalid_json", httpStatus)
        val code = when (val rawCode = body.opt("code")) {
            null, JSONObject.NULL -> httpStatus
            is Number -> rawCode.toInt()
            is String -> rawCode.trim().toIntOrNull() ?: httpStatus
            else -> httpStatus
        }
        val message = body.optString("msg", "").ifBlank { body.optString("message", "") }
        return when {
            code in 200..299 -> NeteaseWeapiResult.Success(body)
            code == 301 || code == 302 || code == 401 || code == 403 ->
                NeteaseWeapiResult.NotLoggedIn(code, message)
            code == 429 || code == 509 || code == -460 || code == -462 ->
                NeteaseWeapiResult.RateLimited(code, httpStatus, message)
            code == 408 || code in 500..599 ->
                NeteaseWeapiResult.TransientError("api_code_$code", code)
            else -> NeteaseWeapiResult.InvalidResponse("api_code_$code", code)
        }
    }

    companion object {
        /**
         * 基于进程级共享 `SplayerHttpClients` 创建 weapi 客户端，复用持久 CookieJar
         * @param context - 任意 Android Context
         * @returns 共享连接池与持久 Cookie 的客户端实例
         */
        fun forContext(context: Context): NeteaseWeapiClient {
            val shared = SplayerHttpClients.get(context)
            val weapiOkHttp = shared.cookieClient.newBuilder()
                .readTimeout(WEAPI_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .connectTimeout(WEAPI_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .writeTimeout(WEAPI_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .build()
            return NeteaseWeapiClient(
                client = weapiOkHttp,
                cookiesProvider = { shared.neteaseCookies() },
            )
        }
    }
}
