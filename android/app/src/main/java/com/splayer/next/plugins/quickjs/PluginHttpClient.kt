package com.splayer.next.plugins.quickjs

import com.splayer.next.plugins.BoundedRead
import okhttp3.Call
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * 插件沙箱发起的一次匿名 HTTP 请求描述
 */
internal data class PluginHttpRequest(
    val url: String,
    val method: String = "GET",
    val headers: Map<String, String> = emptyMap(),
    val body: String? = null,
    val timeoutMs: Long? = null,
    val responseType: String = "text",
)

/**
 * 插件沙箱收到的已净化 HTTP 响应
 * @property status - HTTP 状态码
 * @property headers - 已剥离 `Set-Cookie` / `Set-Cookie2` 的响应头
 * @property bodyText - 文本或 JSON 模式下的响应正文
 * @property bodyBytes - `arraybuffer` 模式下的真实字节
 * @property finalUrl - 重定向后的最终目标地址
 */
internal data class PluginHttpResponse(
    val status: Int,
    val headers: Map<String, String>,
    val bodyText: String = "",
    val bodyBytes: ByteArray = ByteArray(0),
    val finalUrl: String,
)

/**
 * 仅供原生插件沙箱使用的匿名 HTTP 客户端
 *
 * 安全不变量：
 * - 强制要求底层 `OkHttpClient` 使用 `CookieJar.NO_COOKIES`，严禁接入宿主持久 Cookie 客户端
 * - 强制关闭自动重定向，在有界循环内逐跳复核协议与公网地址，禁止 HTTPS 降级与跨域凭据头泄露
 * - 挂载防 DNS 重绑定的 [PluginSafeDns]，避免解析后连接至内网/回环地址
 * - 强制执行 8MB 响应体上限、4KB Range 探测上限、4KB 请求头/正文上限与 15s/60s 超时约束
 * - 剥离响应头 `Set-Cookie` / `Set-Cookie2`
 */
internal class PluginHttpClient internal constructor(
    baseAnonymousClient: OkHttpClient,
    private val budget: PluginSandboxBudget = PluginSandboxBudget(),
    private val dns: Dns = PluginUrlPolicy.safeDns(Dns.SYSTEM),
    private val requestUrlValidator: (String) -> HttpUrl = { PluginUrlPolicy.validateRequestUrl(it) },
    private val redirectValidator: (HttpUrl, HttpUrl) -> Unit = { prev, next ->
        PluginUrlPolicy.validateRedirectTarget(prev, next)
    },
) {
    /** 追踪当前在途 OkHttp Call，便于取消/销毁时立刻中止 socket 读取 */
    private val activeCalls = ConcurrentHashMap<Long, MutableSet<Call>>()

    /** 记录由调用方显式取消的代次与 Call，避免把 OkHttp callTimeout 内部 cancel 误判为 CANCELLED */
    private val canceledCalls = ConcurrentHashMap.newKeySet<Call>()

    init {
        require(baseAnonymousClient.cookieJar === CookieJar.NO_COOKIES) {
            "插件 HTTP 客户端禁止复用携带 Cookie 的客户端，必须使用 anonymousClient (CookieJar.NO_COOKIES)"
        }
    }

    /** 派生只服务于插件的客户端视图，共享连接池但独立 DNS/超时/禁重定向 */
    private val client: OkHttpClient = baseAnonymousClient.newBuilder()
        .cookieJar(CookieJar.NO_COOKIES)
        .dns(dns)
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(budget.networkConnectTimeoutMs, TimeUnit.MILLISECONDS)
        .readTimeout(budget.networkReadTimeoutMs, TimeUnit.MILLISECONDS)
        .writeTimeout(budget.networkReadTimeoutMs, TimeUnit.MILLISECONDS)
        .build()

    /**
     * 发起一次受安全边界保护的匿名请求
     * @param req - 插件请求参数
     * @param epoch - 所属沙箱执行代次，用于定向取消
     * @returns 已净化且受体积限制的响应
     * @throws PluginSandboxException 失败时给出精确分类原因
     */
    fun execute(req: PluginHttpRequest, epoch: Long = 0L): PluginHttpResponse {
        val initialUrl = requestUrlValidator(req.url)
        val method = req.method.trim().uppercase().ifEmpty { "GET" }
        if (method !in ALLOWED_METHODS) {
            throw PluginSandboxException(
                PluginSandboxFailureReason.NETWORK_ERROR,
                "不支持的 HTTP 方法: $method",
            )
        }
        val cleanHeaders = validateAndSanitizeRequestHeaders(req.headers)
        val bodyBytes = req.body?.toByteArray(Charsets.UTF_8) ?: ByteArray(0)
        if (bodyBytes.size.toLong() > budget.maxRequestBodyBytes) {
            throw PluginSandboxException(
                PluginSandboxFailureReason.RESPONSE_TOO_LARGE,
                "请求正文超过 ${budget.maxRequestBodyBytes} 字节上限",
            )
        }

        val timeoutMs = (req.timeoutMs ?: budget.networkReadTimeoutMs)
            .coerceIn(MIN_TIMEOUT_MS, budget.networkMaxTimeoutMs)
        val hasRange = cleanHeaders.keys.any { it.equals("range", ignoreCase = true) }
        val maxBodyBytes = if (hasRange) budget.rangeProbeMaxBytes else budget.maxResponseBytes
        val binary = req.responseType.equals("arraybuffer", ignoreCase = true) ||
            req.responseType.equals("buffer", ignoreCase = true)

        val callClient = if (timeoutMs == budget.networkReadTimeoutMs) {
            client.newBuilder().callTimeout(timeoutMs, TimeUnit.MILLISECONDS).build()
        } else {
            client.newBuilder()
                .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                .build()
        }

        var currentUrl = initialUrl
        var currentMethod = method
        var currentHeaders = cleanHeaders
        var currentBodyBytes = bodyBytes
        var redirects = 0

        while (true) {
            val request = buildOkHttpRequest(currentUrl, currentMethod, currentHeaders, currentBodyBytes)
            val call = callClient.newCall(request)
            registerCall(epoch, call)
            try {
                call.execute().use { response ->
                    val status = response.code
                    if (status in REDIRECT_CODES) {
                        val location = response.header("Location")?.trim().orEmpty()
                        if (location.isNotEmpty()) {
                            if (redirects >= budget.maxRedirects) {
                                throw PluginSandboxException(
                                    PluginSandboxFailureReason.NETWORK_ERROR,
                                    "重定向次数超过 ${budget.maxRedirects} 次上限",
                                )
                            }
                            val nextUrl = currentUrl.resolve(location)
                                ?: throw PluginSandboxException(
                                    PluginSandboxFailureReason.URL_NOT_ALLOWED,
                                    "非法重定向地址: $location",
                                )
                            redirectValidator(currentUrl, nextUrl)
                            val crossOrigin = !isSameOrigin(currentUrl, nextUrl)
                            if (crossOrigin) {
                                currentHeaders = currentHeaders.filterKeys { key ->
                                    key.lowercase() !in SENSITIVE_REDIRECT_HEADERS
                                }
                            }
                            when (status) {
                                303 -> {
                                    currentMethod = "GET"
                                    currentBodyBytes = ByteArray(0)
                                }
                                301, 302 -> if (currentMethod == "POST") {
                                    currentMethod = "GET"
                                    currentBodyBytes = ByteArray(0)
                                }
                            }
                            currentUrl = nextUrl
                            redirects += 1
                            return@use
                        }
                    }

                    val headerMap = LinkedHashMap<String, String>()
                    for (index in 0 until response.headers.size) {
                        val name = response.headers.name(index)
                        val value = response.headers.value(index)
                        headerMap[name] = value
                    }
                    val sanitizedHeaders = PluginUrlPolicy.sanitizeResponseHeaders(headerMap)
                    val stream = response.body?.byteStream()
                    val payloadBytes = if (stream == null) {
                        ByteArray(0)
                    } else {
                        stream.use { BoundedRead.readBounded(it, maxBodyBytes) }
                    }

                    return PluginHttpResponse(
                        status = status,
                        headers = sanitizedHeaders,
                        bodyText = if (binary) "" else payloadBytes.toString(Charsets.UTF_8),
                        bodyBytes = if (binary) payloadBytes else ByteArray(0),
                        finalUrl = response.request.url.toString(),
                    )
                }
            } catch (error: PluginSandboxException) {
                throw error
            } catch (error: BoundedRead.LimitExceededException) {
                throw PluginSandboxException(
                    PluginSandboxFailureReason.RESPONSE_TOO_LARGE,
                    "响应体超过 ${error.limit} 字节上限",
                    error,
                )
            } catch (error: UnknownHostException) {
                val msg = error.message.orEmpty()
                val reason = if (msg.contains("URL_NOT_ALLOWED")) {
                    PluginSandboxFailureReason.URL_NOT_ALLOWED
                } else {
                    PluginSandboxFailureReason.NETWORK_ERROR
                }
                throw PluginSandboxException(reason, msg.ifEmpty { "DNS 解析失败" }, error)
            } catch (error: SocketTimeoutException) {
                throw PluginSandboxException(
                    PluginSandboxFailureReason.TIMEOUT,
                    "网络请求超时",
                    error,
                )
            } catch (error: InterruptedIOException) {
                if (canceledCalls.contains(call)) {
                    throw PluginSandboxException(
                        PluginSandboxFailureReason.CANCELLED,
                        "请求已取消",
                        error,
                    )
                }
                throw PluginSandboxException(
                    PluginSandboxFailureReason.TIMEOUT,
                    error.message ?: "网络读写超时",
                    error,
                )
            } catch (error: IOException) {
                if (canceledCalls.contains(call)) {
                    throw PluginSandboxException(
                        PluginSandboxFailureReason.CANCELLED,
                        "请求已取消",
                        error,
                    )
                }
                throw PluginSandboxException(
                    PluginSandboxFailureReason.NETWORK_ERROR,
                    error.message ?: "网络请求失败",
                    error,
                )
            } finally {
                canceledCalls.remove(call)
                unregisterCall(epoch, call)
            }
        }
    }

    /**
     * 取消指定代次的在途请求
     * @param epoch - 目标执行代次
     */
    fun cancelEpoch(epoch: Long) {
        val set = activeCalls.remove(epoch) ?: return
        val snapshot = synchronized(set) { set.toList() }
        snapshot.forEach { call ->
            canceledCalls.add(call)
            call.cancel()
        }
    }

    /** 取消全部在途请求 */
    fun cancelAll() {
        val epochs = activeCalls.keys.toList()
        epochs.forEach { cancelEpoch(it) }
    }

    private fun validateAndSanitizeRequestHeaders(raw: Map<String, String>): Map<String, String> {
        val cleaned = LinkedHashMap<String, String>()
        var totalBytes = 0L
        for ((key, value) in raw) {
            val trimmedKey = key.trim()
            if (trimmedKey.isEmpty()) continue
            if (trimmedKey.any { it == '\r' || it == '\n' } || value.any { it == '\r' || it == '\n' }) {
                throw PluginSandboxException(
                    PluginSandboxFailureReason.NETWORK_ERROR,
                    "请求头包含非法换行字符",
                )
            }
            val lower = trimmedKey.lowercase()
            if (lower == "host" || lower == "content-length") continue
            totalBytes += trimmedKey.toByteArray(Charsets.UTF_8).size +
                value.toByteArray(Charsets.UTF_8).size + 4L
            if (totalBytes > budget.maxRequestHeaderBytes) {
                throw PluginSandboxException(
                    PluginSandboxFailureReason.RESPONSE_TOO_LARGE,
                    "请求头总大小超过 ${budget.maxRequestHeaderBytes} 字节上限",
                )
            }
            cleaned[trimmedKey] = value
        }
        if (cleaned.keys.none { it.equals("user-agent", ignoreCase = true) }) {
            cleaned["User-Agent"] = DEFAULT_USER_AGENT
        }
        return cleaned
    }

    private fun buildOkHttpRequest(
        url: HttpUrl,
        method: String,
        headers: Map<String, String>,
        bodyBytes: ByteArray,
    ): Request {
        val builder = Request.Builder().url(url)
        for ((key, value) in headers) {
            builder.header(key, value)
        }
        val mediaType = headers.entries
            .firstOrNull { it.key.equals("content-type", ignoreCase = true) }
            ?.value
            ?.toMediaTypeOrNull()
            ?: DEFAULT_MEDIA_TYPE
        val requestBody = when (method) {
            "GET", "HEAD" -> null
            else -> bodyBytes.toRequestBody(mediaType)
        }
        return builder.method(method, requestBody).build()
    }

    private fun registerCall(epoch: Long, call: Call) {
        val set = activeCalls.getOrPut(epoch) { mutableSetOf() }
        synchronized(set) { set.add(call) }
    }

    private fun unregisterCall(epoch: Long, call: Call) {
        val set = activeCalls[epoch] ?: return
        val empty = synchronized(set) {
            set.remove(call)
            set.isEmpty()
        }
        if (empty) {
            activeCalls.remove(epoch, set)
        }
    }

    private fun isSameOrigin(a: HttpUrl, b: HttpUrl): Boolean =
        a.scheme == b.scheme && a.host.equals(b.host, ignoreCase = true) && a.port == b.port

    companion object {
        const val MIN_TIMEOUT_MS = 1_000L
        private const val DEFAULT_USER_AGENT =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        private val DEFAULT_MEDIA_TYPE = "application/json; charset=utf-8".toMediaTypeOrNull()
        private val ALLOWED_METHODS = setOf("GET", "POST", "HEAD")
        private val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)
        private val SENSITIVE_REDIRECT_HEADERS = setOf("cookie", "authorization", "proxy-authorization")
    }
}
