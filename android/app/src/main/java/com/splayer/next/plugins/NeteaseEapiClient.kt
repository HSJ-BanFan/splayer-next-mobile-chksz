package com.splayer.next.plugins

import android.content.Context
import com.splayer.next.BuildConfig
import okhttp3.Call
import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.IOException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream
import javax.crypto.Cipher
import javax.crypto.spec.SecretKeySpec

/** 网易云 eapi 默认客户端伪装与取址参数，与渲染层 config.ts 对齐 */
internal const val DEFAULT_NETEASE_LEVEL = "exhigh"
internal const val DEFAULT_NETEASE_ENCODE_TYPE = "flac"
internal const val DEFAULT_NETEASE_OS = "android"
internal const val DEFAULT_NETEASE_OSVER = "14"
internal const val DEFAULT_NETEASE_APPVER = "8.20.20.231215173437"
internal const val DEFAULT_NETEASE_CHANNEL = "xiaomi"

/**
 * 渲染层同步到原生的后台取址配置快照
 * @param enabled - 运行时总开关，关闭时原生后台 JIT 不触发网络取址
 * @param deviceId - 网易云 32 位设备标识
 * @param nuid - 网易云匿名用户标识
 * @param level - 网易云音质档位（standard / higher / exhigh / lossless / hires / sky / vivid）
 * @param encodeType - 期望编码格式（flac / mp3）
 * @param osver - 客户端伪装系统版本
 * @param appver - 客户端伪装应用版本
 * @param channel - 客户端伪装渠道标识
 */
internal data class NativeResolveConfig(
    val enabled: Boolean = true,
    val deviceId: String = "",
    val nuid: String = "",
    val level: String = DEFAULT_NETEASE_LEVEL,
    val encodeType: String = DEFAULT_NETEASE_ENCODE_TYPE,
    val osver: String = DEFAULT_NETEASE_OSVER,
    val appver: String = DEFAULT_NETEASE_APPVER,
    val channel: String = DEFAULT_NETEASE_CHANNEL,
) {
    companion object {
        /**
         * 从桥接 JSON 参数解析配置，缺省字段回落到默认伪装值
         * @param raw - 渲染层传入的参数对象
         * @returns 归一化后的原生取址配置
         */
        fun fromJson(raw: JSONObject?): NativeResolveConfig {
            if (raw == null) return NativeResolveConfig()
            val enabled = when {
                raw.has("nativeBackgroundResolverEnabled") ->
                    raw.optBoolean("nativeBackgroundResolverEnabled", true)

                raw.has("enabled") -> raw.optBoolean("enabled", true)
                else -> true
            }
            return NativeResolveConfig(
                enabled = enabled,
                deviceId = raw.optString("deviceId", "").trim(),
                nuid = raw.optString("nuid", "").trim(),
                level = raw.optString("level", "").trim().ifEmpty { DEFAULT_NETEASE_LEVEL },
                encodeType = raw.optString("encodeType", "").trim()
                    .ifEmpty { DEFAULT_NETEASE_ENCODE_TYPE },
                osver = raw.optString("osver", "").trim().ifEmpty { DEFAULT_NETEASE_OSVER },
                appver = raw.optString("appver", "").trim().ifEmpty { DEFAULT_NETEASE_APPVER },
                channel = raw.optString("channel", "").trim().ifEmpty { DEFAULT_NETEASE_CHANNEL },
            )
        }
    }
}

/** 网易云原生取址的严格分类结果 */
internal sealed interface NeteaseResolveResult {
    /**
     * 拿到完整可播地址
     * @param url - 已归一化为 HTTPS 的可播音频地址
     * @param expireAtMs - 预计过期时间戳（毫秒），未知为 null
     * @param level - 服务端实际返回的音质档位
     * @param encodeType - 服务端实际返回的编码格式
     */
    data class Playable(
        val url: String,
        val expireAtMs: Long? = null,
        val level: String? = null,
        val encodeType: String? = null,
    ) : NeteaseResolveResult

    /**
     * 不可由官方接口直接播放（试听片段、无版权、会员受限或非直链），需要交给插件兜底或跳过
     * @param reason - 结构化原因标记，便于日志排查与单测断言
     */
    data class NeedPluginFallback(val reason: String) : NeteaseResolveResult

    /**
     * 瞬时网络或服务端异常，后续可重试
     * @param message - 错误描述
     * @param httpStatus - 对应 HTTP 或业务异常码
     */
    data class TransientError(val message: String, val httpStatus: Int? = null) : NeteaseResolveResult
}

/** 网易云原生歌词接口的严格分类结果 */
internal sealed interface NeteaseLyricResult {
    /**
     * 拿到可解析的歌词载荷
     * @param payload - 主歌词与译文原文
     */
    data class Success(val payload: NativeLyricPayload) : NeteaseLyricResult

    /**
     * 当前接口不可用，需要转交插件 musicLyric 兜底
     * @param reason - 结构化原因
     */
    data class NeedPluginFallback(val reason: String) : NeteaseLyricResult

    /**
     * 瞬时网络或服务端异常
     * @param message - 错误描述
     * @param httpStatus - HTTP 或业务状态码
     */
    data class TransientError(val message: String, val httpStatus: Int? = null) : NeteaseLyricResult

    /**
     * 请求已取消或代次过期
     * @param reason - 取消原因
     */
    data class Cancelled(val reason: String) : NeteaseLyricResult
}

/**
 * 网易云 eapi 纯 JDK 加密与解密原语
 *
 * 与渲染层 `src/platform/android/online/netease/crypto.ts` 及 `normalize.ts` 逐字节对齐
 */
internal object NeteaseEapiCrypto {
    /** eapi 固定 AES-128-ECB 密钥，由构建阶段从渲染层协议常量注入 */
    val EAPI_KEY = BuildConfig.NETEASE_EAPI_KEY

    /** eapi 签名与明文拼接分隔符 */
    private const val EAPI_SEPARATOR = "-36cd479b6b5-"

    /** 需要升级为 HTTPS 的网易云媒体域名后缀 */
    private val MEDIA_HOST_SUFFIXES = listOf(".music.126.net", ".126.net", ".127.net")

    /** Hex 字符串校验 */
    private val HEX_PATTERN = Regex("^[0-9a-fA-F]+$")

    private val UPPER_HEX = "0123456789ABCDEF".toCharArray()
    private val LOWER_HEX = "0123456789abcdef".toCharArray()
    private val keySpec = SecretKeySpec(EAPI_KEY.toByteArray(Charsets.UTF_8), "AES")

    /**
     * 计算 UTF-8 字符串的 32 位小写十六进制 MD5 摘要
     * @param text - 待摘要文本
     * @returns 小写 MD5 摘要
     */
    fun md5Hex(text: String): String {
        val digest = MessageDigest.getInstance("MD5").digest(text.toByteArray(Charsets.UTF_8))
        return bytesToHex(digest, uppercase = false)
    }

    /**
     * 按网易云 eapi 规则对请求 JSON 进行签名并执行 AES-128-ECB 加密
     * @param uri - 原始接口路径，形如 `/api/song/enhance/player/url/v1`
     * @param payloadJson - 已序列化的请求 JSON 字符串
     * @returns 大写十六进制密文
     */
    fun encryptEapi(uri: String, payloadJson: String): String {
        val digest = md5Hex("nobody${uri}use${payloadJson}md5forencrypt")
        val plain = "$uri$EAPI_SEPARATOR$payloadJson$EAPI_SEPARATOR$digest"
        val cipher = Cipher.getInstance("AES/ECB/PKCS5Padding")
        cipher.init(Cipher.ENCRYPT_MODE, keySpec)
        val encrypted = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        return bytesToHex(encrypted, uppercase = true)
    }

    /**
     * 解密 eapi 十六进制密文响应，并在 `aeapiGzip` 为真时执行 GZIP 解压
     * @param encryptedHex - 十六进制密文（大小写不敏感）
     * @param aeapiGzip - 响应头 `x-aeapi-gzip` 为真时设为 true
     * @returns 解析后的 JSONObject，失败时返回 null
     */
    fun decryptEapiResponse(encryptedHex: String, aeapiGzip: Boolean = false): JSONObject? {
        val trimmed = encryptedHex.trim()
        if (trimmed.isEmpty() || trimmed.length % 2 != 0 || !HEX_PATTERN.matches(trimmed)) {
            return null
        }
        return runCatching {
            val cipherBytes = hexToBytes(trimmed)
            val cipher = Cipher.getInstance("AES/ECB/PKCS5Padding")
            cipher.init(Cipher.DECRYPT_MODE, keySpec)
            val decrypted = cipher.doFinal(cipherBytes)
            val plainBytes = if (aeapiGzip) gunzip(decrypted) else decrypted
            JSONObject(String(plainBytes, Charsets.UTF_8))
        }.getOrNull()
    }

    /**
     * 解析 eapi 响应正文：支持明文 JSON 与十六进制密文（含可选 gzip 压缩）
     * @param rawBody - HTTP 响应正文
     * @param gzipHeader - `x-aeapi-gzip` 响应头取值
     * @returns JSONObject，解析失败时为 null
     */
    fun parseEapiResponseBody(rawBody: String, gzipHeader: String?): JSONObject? {
        val trimmed = rawBody.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.startsWith("{")) {
            return runCatching { JSONObject(trimmed) }.getOrNull()
        }
        val aeapi = gzipHeader?.trim()?.equals("true", ignoreCase = true) == true
        return decryptEapiResponse(trimmed, aeapiGzip = aeapi)
    }

    /**
     * 将网易云 CDN 的明文 HTTP 音频地址升级为 HTTPS，其余地址保持原样
     * @param rawUrl - 原始地址
     * @returns 归一化后的地址
     */
    fun upgradeNeteaseMediaUrl(rawUrl: String): String {
        if (!rawUrl.startsWith("http://", ignoreCase = true)) return rawUrl
        val host = rawUrl.toHttpUrlOrNull()?.host?.lowercase() ?: return rawUrl
        val matched = MEDIA_HOST_SUFFIXES.any { suffix ->
            host == suffix.removePrefix(".") || host.endsWith(suffix)
        }
        return if (matched) "https://${rawUrl.substring("http://".length)}" else rawUrl
    }

    private fun gunzip(compressed: ByteArray): ByteArray =
        GZIPInputStream(ByteArrayInputStream(compressed)).use { it.readBytes() }

    private fun bytesToHex(bytes: ByteArray, uppercase: Boolean): String {
        val alphabet = if (uppercase) UPPER_HEX else LOWER_HEX
        val out = CharArray(bytes.size * 2)
        for (index in bytes.indices) {
            val value = bytes[index].toInt() and 0xFF
            out[index * 2] = alphabet[value ushr 4]
            out[index * 2 + 1] = alphabet[value and 0x0F]
        }
        return String(out)
    }

    private fun hexToBytes(hex: String): ByteArray {
        val out = ByteArray(hex.length / 2)
        for (index in out.indices) {
            val hi = Character.digit(hex[index * 2], 16)
            val lo = Character.digit(hex[index * 2 + 1], 16)
            if (hi < 0 || lo < 0) throw IllegalArgumentException("非法十六进制字符")
            out[index] = ((hi shl 4) or lo).toByte()
        }
        return out
    }
}

/**
 * 网易云原生 eapi 播放地址客户端
 *
 * 供 `SplayerPlaybackService` 在后台无 WebView 时按需解析下一首可播地址，
 * 复用进程级 `SplayerHttpClients` 的持久化 `cookieClient` 与登录态 Cookie
 */
internal class NeteaseEapiClient(
    private val client: OkHttpClient,
    private val cookiesProvider: () -> Map<String, String>,
    private val eapiDomain: String = EAPI_DOMAIN,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    /**
     * 解析单首网易云曲目的完整播放地址
     * @param trackId - 网易云歌曲数字 ID
     * @param config - 渲染层同步的设备与音质配置
     * @param expectedDurationMs - 已知的曲目完整时长（毫秒），用于识别无 freeTrialInfo 的试听截断
     * @returns 严格分类后的取址结果
     */
    fun resolveSongUrl(
        trackId: String,
        config: NativeResolveConfig,
        expectedDurationMs: Long = 0L,
    ): NeteaseResolveResult {
        val cleanId = trackId.trim()
        if (cleanId.isEmpty() || !cleanId.all { it.isDigit() }) {
            return NeteaseResolveResult.NeedPluginFallback("invalid_track_id")
        }
        val nowMs = clock()
        val cookies = cookiesProvider()
        val payloadJson = buildSongUrlPayloadJson(
            trackId = cleanId,
            config = config,
            cookies = cookies,
            nowMs = nowMs,
        )
        val encryptedParams = NeteaseEapiCrypto.encryptEapi(SONG_URL_V1_URI, payloadJson)
        val requestUrl = "${eapiDomain.trimEnd('/')}/eapi/${SONG_URL_V1_URI.removePrefix("/api/")}"
        val formBody = FormBody.Builder()
            .add("params", encryptedParams)
            .build()
        val request = Request.Builder()
            .url(requestUrl)
            .post(formBody)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("User-Agent", EAPI_USER_AGENT)
            .build()

        return try {
            client.newCall(request).execute().use { response ->
                val httpStatus = response.code
                val rawBody = response.body?.string().orEmpty()
                val gzipHeader = response.header("x-aeapi-gzip")
                if (httpStatus >= 500 || httpStatus == 408 || httpStatus == 429) {
                    return NeteaseResolveResult.TransientError("http_$httpStatus", httpStatus)
                }
                val parsed = NeteaseEapiCrypto.parseEapiResponseBody(rawBody, gzipHeader)
                    ?: return if (httpStatus >= 400) {
                        NeteaseResolveResult.NeedPluginFallback("http_$httpStatus")
                    } else {
                        NeteaseResolveResult.TransientError("invalid_response", httpStatus)
                    }
                classifySongUrlResponse(
                    body = parsed,
                    trackId = cleanId,
                    expectedDurationMs = expectedDurationMs,
                    nowMs = nowMs,
                )
            }
        } catch (error: IOException) {
            NeteaseResolveResult.TransientError(error.message ?: "network_io_error")
        } catch (error: Exception) {
            NeteaseResolveResult.TransientError(error.message ?: "unexpected_error")
        }
    }

    /**
     * 构造 `/api/song/enhance/player/url/v1` 的 eapi 明文请求 JSON
     * @param trackId - 曲目 ID
     * @param config - 原生取址配置
     * @param cookies - 来自 `SplayerHttpClients.neteaseCookies()` 的当前 Cookie
     * @param nowMs - 当前墙钟时间戳（毫秒）
     * @param requestIdSuffix - 可选的 requestId 尾部两字符，供单测固定输出
     * @param fallbackNmtid - 缺失 NMTID Cookie 时的替代值，供单测固定输出
     * @returns 可直接送入 `encryptEapi` 的 JSON 字符串
     */
    internal fun buildSongUrlPayloadJson(
        trackId: String,
        config: NativeResolveConfig,
        cookies: Map<String, String>,
        nowMs: Long = clock(),
        requestIdSuffix: String? = null,
        fallbackNmtid: String? = null,
    ): String {
        val level = config.level.ifBlank { DEFAULT_NETEASE_LEVEL }
        val encodeType = if (level == "vivid") {
            "mp3"
        } else {
            config.encodeType.ifBlank { DEFAULT_NETEASE_ENCODE_TYPE }
        }
        val header = buildEapiHeaderJson(
            config = config,
            cookies = cookies,
            nowMs = nowMs,
            requestIdSuffix = requestIdSuffix,
            fallbackNmtid = fallbackNmtid,
        )

        val payload = JSONObject().apply {
            put("ids", "[$trackId]")
            put("level", level)
            put("encodeType", encodeType)
            if (level == "sky") {
                put("immerseType", "c51")
            }
            put("e_r", false)
            put("header", header)
        }
        return payload.toString()
    }

    /**
     * 构造 `/api/song/lyric/v1` 的 eapi 明文请求 JSON
     *
     * 业务字段与渲染层 `endpoints/song.ts` 的 `lyricNew` 对齐，并补齐 eapi header 与 `e_r=false`
     * @param trackId - 网易云歌曲数字 ID
     * @param config - 原生配置
     * @param cookies - 当前 Cookie
     * @param nowMs - 当前墙钟时间戳（毫秒）
     * @param requestIdSuffix - 可选的 requestId 尾部
     * @param fallbackNmtid - 缺失 NMTID 时的替代值
     * @returns 可直接送入 `encryptEapi` 的 JSON 字符串
     */
    internal fun buildLyricPayloadJson(
        trackId: String,
        config: NativeResolveConfig,
        cookies: Map<String, String>,
        nowMs: Long = clock(),
        requestIdSuffix: String? = null,
        fallbackNmtid: String? = null,
    ): String {
        val header = buildEapiHeaderJson(
            config = config,
            cookies = cookies,
            nowMs = nowMs,
            requestIdSuffix = requestIdSuffix,
            fallbackNmtid = fallbackNmtid,
        )
        val payload = JSONObject().apply {
            put("id", trackId)
            put("cp", false)
            put("tv", 0)
            put("lv", 0)
            put("rv", 0)
            put("kv", 0)
            put("yv", 0)
            put("ytv", 0)
            put("yrv", 0)
            put("e_r", false)
            put("header", header)
        }
        return payload.toString()
    }

    /**
     * 构造 eapi 请求 header 对象
     * @param config - 原生配置
     * @param cookies - 当前 Cookie
     * @param nowMs - 当前时间戳（毫秒）
     * @param requestIdSuffix - 可选 requestId 尾部
     * @param fallbackNmtid - 可选 NMTID 兜底值
     * @returns header JSON 对象
     */
    internal fun buildEapiHeaderJson(
        config: NativeResolveConfig,
        cookies: Map<String, String>,
        nowMs: Long,
        requestIdSuffix: String? = null,
        fallbackNmtid: String? = null,
    ): JSONObject {
        val deviceId = config.deviceId.ifBlank { cookies["deviceId"].orEmpty().ifBlank { randomHex(32) } }
        val osver = config.osver.ifBlank { DEFAULT_NETEASE_OSVER }
        val appver = config.appver.ifBlank { DEFAULT_NETEASE_APPVER }
        val channel = config.channel.ifBlank { DEFAULT_NETEASE_CHANNEL }
        val nmtid = cookies["NMTID"]?.takeIf { it.isNotBlank() }
            ?: fallbackNmtid
            ?: "00O${randomHex(38)}"
        val suffix = requestIdSuffix ?: randomHex(2)
        return JSONObject().apply {
            put("osver", osver)
            put("deviceId", deviceId)
            put("os", DEFAULT_NETEASE_OS)
            put("appver", appver)
            put("versioncode", "140")
            put("mobilename", "")
            put("buildver", (nowMs / 1_000L).toString())
            put("resolution", "1920x1080")
            put("__csrf", cookies["__csrf"].orEmpty())
            put("channel", channel)
            put("requestId", "${nowMs}_$suffix")
            cookies["MUSIC_U"]?.takeIf { it.isNotBlank() }?.let { put("MUSIC_U", it) }
            cookies["MUSIC_A"]?.takeIf { it.isNotBlank() }?.let { put("MUSIC_A", it) }
            if (nmtid.isNotBlank()) put("NMTID", nmtid)
        }
    }

    /**
     * 通过 eapi 获取单首网易云歌词
     *
     * 响应体按有界流读取并支持取消；HTTP/业务失败严格分类，空歌词或新版 JSON 歌词转插件兜底
     * @param trackId - 网易云歌曲数字 ID
     * @param config - 原生配置
     * @param isCancelled - 取消状态检查
     * @param onCall - 发起请求前的 OkHttp Call 回调，供取消在途连接
     * @returns 严格分类后的歌词结果
     */
    fun resolveLyric(
        trackId: String,
        config: NativeResolveConfig,
        isCancelled: () -> Boolean = { false },
        onCall: (Call) -> Unit = {},
    ): NeteaseLyricResult {
        if (isCancelled()) return NeteaseLyricResult.Cancelled("before_request")
        val cleanId = trackId.trim()
        if (cleanId.isEmpty() || !cleanId.all { it.isDigit() }) {
            return NeteaseLyricResult.NeedPluginFallback("invalid_track_id")
        }
        if (!config.enabled) return NeteaseLyricResult.NeedPluginFallback("config_disabled")

        val nowMs = clock()
        val payloadJson = buildLyricPayloadJson(
            trackId = cleanId,
            config = config,
            cookies = cookiesProvider(),
            nowMs = nowMs,
        )
        val encryptedParams = NeteaseEapiCrypto.encryptEapi(SONG_LYRIC_V1_URI, payloadJson)
        val requestUrl = "${eapiDomain.trimEnd('/')}/eapi/${SONG_LYRIC_V1_URI.removePrefix("/api/")}"
        val request = Request.Builder()
            .url(requestUrl)
            .post(FormBody.Builder().add("params", encryptedParams).build())
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("User-Agent", EAPI_USER_AGENT)
            .build()
        val call = client.newCall(request)
        onCall(call)

        return try {
            if (isCancelled()) {
                call.cancel()
                return NeteaseLyricResult.Cancelled("before_execute")
            }
            call.execute().use { response ->
                if (isCancelled()) return NeteaseLyricResult.Cancelled("after_response")
                val httpStatus = response.code
                if (httpStatus >= 500 || httpStatus == 408 || httpStatus == 429) {
                    return NeteaseLyricResult.TransientError("http_$httpStatus", httpStatus)
                }
                val body = response.body
                    ?: return NeteaseLyricResult.TransientError("empty_body", httpStatus)
                val bodyBytes = try {
                    body.byteStream().use { stream ->
                        BoundedRead.readBounded(stream, MAX_LYRIC_RESPONSE_BYTES)
                    }
                } catch (_: BoundedRead.LimitExceededException) {
                    return NeteaseLyricResult.NeedPluginFallback("response_too_large")
                }
                if (bodyBytes.isEmpty()) {
                    return NeteaseLyricResult.TransientError("empty_body", httpStatus)
                }
                val rawBody = String(bodyBytes, Charsets.UTF_8)
                val parsed = NeteaseEapiCrypto.parseEapiResponseBody(
                    rawBody,
                    response.header("x-aeapi-gzip"),
                ) ?: return if (httpStatus >= 400) {
                    NeteaseLyricResult.NeedPluginFallback("http_$httpStatus")
                } else {
                    NeteaseLyricResult.TransientError("invalid_response", httpStatus)
                }
                if (httpStatus >= 400 && parsed.optInt("code", 0) !in 200..299) {
                    return NeteaseLyricResult.NeedPluginFallback("http_$httpStatus")
                }
                classifyLyricResponse(parsed)
            }
        } catch (error: IOException) {
            if (isCancelled() || call.isCanceled()) {
                NeteaseLyricResult.Cancelled("network_cancelled")
            } else {
                NeteaseLyricResult.TransientError(error.message ?: "network_io_error")
            }
        } catch (error: Exception) {
            if (isCancelled()) {
                NeteaseLyricResult.Cancelled("cancelled")
            } else {
                NeteaseLyricResult.TransientError(error.message ?: "unexpected_error")
            }
        }
    }

    /**
     * 严格分类 `/api/song/lyric/v1` 响应
     *
     * 优先返回含可解析时间轴的逐字 YRC 并附带 LRC 回退，其次返回 LRC；
     * 保留混合在原文中的 JSON 元数据，空歌词、无可解析时间轴内容与业务拒绝转插件兜底
     * @param body - 解密或明文解析后的响应 JSON
     * @returns 分类结果
     */
    internal fun classifyLyricResponse(body: JSONObject): NeteaseLyricResult {
        val code = body.optInt("code", 200)
        if (code != 200) {
            return if (code in 500..599 || code == 408 || code == 429 ||
                code == -460 || code == -462
            ) {
                NeteaseLyricResult.TransientError("api_code_$code", code)
            } else {
                NeteaseLyricResult.NeedPluginFallback("api_code_$code")
            }
        }
        val lrc = readLyricPart(body.optJSONObject("lrc"))
        val yrc = readLyricPart(body.optJSONObject("yrc"))
        val tlyric = readLyricPart(body.optJSONObject("tlyric"))
        val ytlrc = readLyricPart(body.optJSONObject("ytlrc"))
        val lrcValid = lrc != null && hasLyricTimeline(lrc, yrc = false)
        val yrcValid = yrc != null && hasLyricTimeline(yrc, yrc = true)
        if (yrcValid) {
            return NeteaseLyricResult.Success(
                NativeLyricPayload(
                    content = yrc,
                    format = "yrc",
                    translation = ytlrc ?: tlyric,
                    fallbackContent = if (lrcValid) lrc else null,
                    fallbackTranslation = tlyric,
                ),
            )
        }
        if (lrcValid) {
            return NeteaseLyricResult.Success(
                NativeLyricPayload(
                    content = lrc,
                    format = "lrc",
                    translation = tlyric,
                ),
            )
        }
        if (lrc != null || yrc != null) {
            return NeteaseLyricResult.NeedPluginFallback("rich_lyric_unsupported")
        }
        return NeteaseLyricResult.NeedPluginFallback("empty_lyrics")
    }

    /**
     * 判断歌词原文是否包含可解析的时间轴行
     * @param text - 歌词原文
     * @param yrc - 是否按 YRC 逐字时间轴校验
     * @returns 至少存在一条对应格式的时间轴行时为 true
     */
    private fun hasLyricTimeline(text: String, yrc: Boolean): Boolean =
        text.lineSequence().any { rawLine ->
            val line = rawLine.trim()
            if (line.isEmpty() || line.startsWith("{")) {
                false
            } else if (yrc) {
                YRC_TIMELINE_HEADER_RE.containsMatchIn(line) &&
                    YRC_TIMELINE_WORD_RE.containsMatchIn(line)
            } else {
                LRC_TIMELINE_LINE_RE.containsMatchIn(line)
            }
        }

    /**
     * 读取歌词响应里的单段文本
     * @param part - `lrc` / `yrc` / `tlyric` / `ytlrc` 对象
     * @returns 非空文本，缺失时为 null
     */
    private fun readLyricPart(part: JSONObject?): String? {
        val text = part?.optString("lyric", "")?.trim().orEmpty()
        return text.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
    }

    /**
     * 严格分类 `/api/song/enhance/player/url/v1` 返回的 JSON 响应
     * @param body - 解密/解析后的响应 JSON
     * @param trackId - 目标曲目 ID
     * @param expectedDurationMs - 已知完整曲目时长（毫秒），用于捕获无标记的 30s 试听
     * @param nowMs - 请求时间戳（毫秒）
     * @returns 分类结果
     */
    internal fun classifySongUrlResponse(
        body: JSONObject,
        trackId: String,
        expectedDurationMs: Long = 0L,
        nowMs: Long = clock(),
    ): NeteaseResolveResult {
        val topCode = body.optInt("code", 200)
        if (topCode != 200) {
            return if (topCode in 500..599 || topCode == -460 || topCode == -462) {
                NeteaseResolveResult.TransientError("api_code_$topCode", topCode)
            } else {
                NeteaseResolveResult.NeedPluginFallback("api_code_$topCode")
            }
        }
        val data = body.optJSONArray("data")
            ?: return NeteaseResolveResult.NeedPluginFallback("empty_data")
        if (data.length() == 0) {
            return NeteaseResolveResult.NeedPluginFallback("empty_data")
        }
        var target: JSONObject? = null
        for (index in 0 until data.length()) {
            val candidate = data.optJSONObject(index) ?: continue
            if (candidate.opt("id")?.toString() == trackId) {
                target = candidate
                break
            }
        }
        val item = target ?: data.optJSONObject(0)
            ?: return NeteaseResolveResult.NeedPluginFallback("empty_data")

        // 绝不把 30 秒试听片段放进原生队列：命中 freeTrialInfo 一律转插件兜底/跳过
        if (!item.isNull("freeTrialInfo")) {
            return NeteaseResolveResult.NeedPluginFallback("trial_clip")
        }

        val itemCode = item.optInt("code", 200)
        if (itemCode != 200) {
            return if (itemCode in 500..599) {
                NeteaseResolveResult.TransientError("item_code_$itemCode", itemCode)
            } else {
                NeteaseResolveResult.NeedPluginFallback("item_code_$itemCode")
            }
        }

        val fee = item.optInt("fee", 0)
        val rawUrl = item.optString("url", "").trim()
        if (rawUrl.isEmpty() || rawUrl.equals("null", ignoreCase = true)) {
            val reason = if (fee == 1 || fee == 4) "vip_required" else "empty_url"
            return NeteaseResolveResult.NeedPluginFallback(reason)
        }
        val isHttpUrl = rawUrl.startsWith("https://", ignoreCase = true) ||
            rawUrl.startsWith("http://", ignoreCase = true)
        if (!isHttpUrl || rawUrl.toHttpUrlOrNull() == null) {
            return NeteaseResolveResult.NeedPluginFallback("invalid_url")
        }

        // 部分收费曲目会省略 freeTrialInfo 但只下发 <=45s 的试听音频，按已知完整时长二次拦截
        val returnedTimeMs = item.optLong("time", 0L)
        if ((fee == 1 || fee == 4) &&
            expectedDurationMs >= FEE_TRIAL_EXPECTED_MIN_MS &&
            returnedTimeMs in 1L..FEE_TRIAL_MAX_RETURNED_MS
        ) {
            return NeteaseResolveResult.NeedPluginFallback("fee_trial_duration_mismatch")
        }

        val upgradedUrl = NeteaseEapiCrypto.upgradeNeteaseMediaUrl(rawUrl)
        val expiSec = item.optLong("expi", 0L)
        val expireAtMs = if (expiSec > 0L) nowMs + expiSec * 1_000L else null
        return NeteaseResolveResult.Playable(
            url = upgradedUrl,
            expireAtMs = expireAtMs,
            level = item.optString("level", "").takeIf { it.isNotBlank() },
            encodeType = item.optString("encodeType", "").takeIf { it.isNotBlank() },
        )
    }

    companion object {
        /** 客户端 eapi 加密接口专用域名 */
        const val EAPI_DOMAIN = "https://interfacepc.music.163.com"

        /** 网易云播放地址 v1 接口路径 */
        const val SONG_URL_V1_URI = "/api/song/enhance/player/url/v1"

        /** 网易云新版歌词接口路径 */
        const val SONG_LYRIC_V1_URI = "/api/song/lyric/v1"

        /** 与渲染层 transport.ts eapi 请求一致的 User-Agent */
        const val EAPI_USER_AGENT = "NeteaseMusic 9.0.90/5038 (iPhone; iOS 16.2; zh_CN)"

        /** 歌词响应体上限，防止异常响应撑爆后台线程内存 */
        private const val MAX_LYRIC_RESPONSE_BYTES = 1024L * 1024L

        /** 网易云请求超时（秒），对齐渲染层 REQUEST_TIMEOUT_MS = 20000 */
        private const val REQUEST_TIMEOUT_SECONDS = 20L

        /** 可解析的 LRC 行首时间轴 */
        private val LRC_TIMELINE_LINE_RE = Regex("^\\[\\d+:\\d+(?:[.:]\\d{1,3})?]")

        /** 可解析的 YRC 行首时间轴 */
        private val YRC_TIMELINE_HEADER_RE = Regex("^\\[\\d+,\\d+]")

        /** 可解析的 YRC 逐字时间标记 */
        private val YRC_TIMELINE_WORD_RE = Regex("\\(\\d+,\\d+,\\d+\\)")

        /** 收费曲目时长截断判定阈值：原曲至少 60s 而返回 <=45s 视为试听 */
        private const val FEE_TRIAL_EXPECTED_MIN_MS = 60_000L
        private const val FEE_TRIAL_MAX_RETURNED_MS = 45_000L

        private val secureRandom = SecureRandom()
        private val HEX_CHARS = "0123456789abcdef".toCharArray()

        /**
         * 基于进程级共享 `SplayerHttpClients` 创建网易云 eapi 客户端
         * @param context - 任意 Android Context
         * @returns 复用共享连接池与持久化 CookieJar 的客户端实例
         */
        fun forContext(context: Context): NeteaseEapiClient {
            val shared = SplayerHttpClients.get(context)
            val eapiOkHttp = shared.cookieClient.newBuilder()
                .readTimeout(REQUEST_TIMEOUT_SECONDS, TimeUnit.SECONDS)
                .build()
            return NeteaseEapiClient(
                client = eapiOkHttp,
                cookiesProvider = { shared.neteaseCookies() },
            )
        }

        private fun randomHex(length: Int): String {
            val bytes = ByteArray((length + 1) / 2)
            secureRandom.nextBytes(bytes)
            val out = CharArray(length)
            for (index in 0 until length) {
                val byte = bytes[index / 2].toInt() and 0xFF
                val nibble = if (index % 2 == 0) byte ushr 4 else byte and 0x0F
                out[index] = HEX_CHARS[nibble]
            }
            return String(out)
        }
    }
}
