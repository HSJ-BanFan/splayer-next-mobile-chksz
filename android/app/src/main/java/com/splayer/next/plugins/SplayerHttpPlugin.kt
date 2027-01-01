package com.splayer.next.plugins

import android.app.Activity
import android.content.Intent
import android.util.Base64
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.splayer.next.NeteaseLoginActivity
import okhttp3.Call
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.TimeUnit

/**
 * 原生 HTTP 插件
 *
 * WebView 直连媒体服务器会被 CORS 拦下，渲染层的所有服务器请求（Subsonic / Jellyfin / Emby）
 * 都经由本插件转发：OkHttp 负责连接复用、重定向跟随、gzip 解压与超时，
 * Cookie 由共享的 [SplayerHttpClients] 持久化，媒体封面与原始文件可通过 `saveTo` 直接落盘，
 * 避免二进制内容经 JSON 桥传输
 */
@CapacitorPlugin(name = "SplayerHttp")
class SplayerHttpPlugin : Plugin() {
    /** 已落盘文件及其真实字节数 */
    private data class SavedFile(
        /** 落盘后的绝对路径 */
        val path: String,
        /** 实际写入的字节数 */
        val bytes: Long,
    )

    companion object {
        /** 默认整体调用超时，毫秒 */
        private const val DEFAULT_TIMEOUT_MS = 15_000L

        /** 落盘文件默认后缀 */
        private const val DEFAULT_SUFFIX = "bin"

        /** 未指定 Content-Type 时的请求体类型 */
        private const val DEFAULT_MEDIA_TYPE = "application/json; charset=utf-8"

        /** 单次响应的最大体积，避免误将大文件读入内存 */
        private const val MAX_INLINE_BYTES = 8L * 1024L * 1024L

        /** 落盘时的拷贝缓冲区大小，字节 */
        private const val COPY_BUFFER_BYTES = 64 * 1024
    }

    /** 进程级共享客户端集合，与后台播放服务共用同一份持久 Cookie 仓库与连接池 */
    private val clients: SplayerHttpClientSet by lazy { SplayerHttpClients.get(context) }

    /** Cookie 仓库，跨请求保持登录态 */
    private val cookieJar: PersistentCookieJar
        get() = clients.cookieJar

    /** 缓存根目录，`saveTo` 的相对路径以此为准 */
    private val cacheRoot: File by lazy {
        val dir = context.cacheDir
        if (!dir.exists()) dir.mkdirs()
        dir
    }

    /** 携带持久化 Cookie 的客户端 */
    private val client: OkHttpClient
        get() = clients.cookieClient

    /** 不携带 Cookie 的客户端，`useCookies` 为 false 时使用，复用同一连接池 */
    private val anonymousClient: OkHttpClient
        get() = clients.anonymousClient

    /**
     * 发起一次请求
     *
     * 参数：`url`、`method`、`headers`、`body`、`timeoutMs`、`useCookies`、`singleSubmission`、
     * `saveTo`（`{ filename, suffix }`，相对路径落在缓存目录，绝对路径必须是缓存目录之内）。
     * 返回 `{ status, headers, body, savedPath, finalUrl }`，`saveTo` 存在时不再返回响应体
     * @param call - Capacitor 调用
     */
    @PluginMethod
    fun request(call: PluginCall) {
        val url = call.getString("url")
        if (url.isNullOrBlank()) {
            call.reject("缺少 url 参数")
            return
        }
        val request: Request
        val saveTarget: File?
        val timeoutMs: Long
        val useCookies: Boolean
        val responseBodyEncoding: String
        val maxBodyBytes: Long
        try {
            val method = (call.getString("method") ?: "GET").uppercase()
            val requestBuilder = Request.Builder().url(url)

            val headerObject = call.getObject("headers")
            headerObject?.let { headers ->
                val keys = headers.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    val value = headers.optString(key, "")
                    if (value.isNotEmpty()) requestBuilder.header(key, value)
                }
            }

            val bodyText = call.getString("body")
            val mediaType = (headerValue(headerObject, "Content-Type") ?: DEFAULT_MEDIA_TYPE)
                .toMediaTypeOrNull()
            val requestBody = when (method) {
                "GET", "HEAD" -> null
                else -> {
                    val body = (bodyText ?: "").toRequestBody(mediaType)
                    if (call.getBoolean("singleSubmission") == true) {
                        SingleSubmissionBody(body)
                    } else {
                        body
                    }
                }
            }
            val parsedUrl = url.toHttpUrlOrNull()
            if (parsedUrl != null && isNeteaseHost(parsedUrl.host)) {
                val snapshot = cookieJar.neteaseSnapshot()
                val generation = call.getLong("neteaseGeneration") ?: snapshot.generation
                cookieJar.requireNeteaseGeneration(generation)
                requestBuilder.tag(NeteaseSessionGeneration::class.java, NeteaseSessionGeneration(generation, snapshot.cookies["MUSIC_U"] ?: ""))
            }
            request = requestBuilder.method(method, requestBody).build()
            saveTarget = resolveSaveTarget(call.getObject("saveTo"))
            timeoutMs = call.getLong("timeoutMs") ?: DEFAULT_TIMEOUT_MS
            require(timeoutMs in 0..Int.MAX_VALUE.toLong()) { "timeoutMs 超出允许范围" }
            useCookies = call.getBoolean("useCookies") ?: true
            responseBodyEncoding = call.getString("responseBodyEncoding") ?: "text"
            val requestedMaxBytes = call.getLong("maxBodyBytes") ?: MAX_INLINE_BYTES
            maxBodyBytes = requestedMaxBytes.coerceIn(1L, MAX_INLINE_BYTES)
        } catch (error: IllegalArgumentException) {
            call.reject("非法的请求参数：${error.message}")
            return
        } catch (error: IOException) {
            call.reject(error.message ?: "网易云会话已切换", error)
            return
        }

        val initialUrl = request.url
        val executor = if (useCookies) client else anonymousClient

        executor
            .newBuilder()
            .addNetworkInterceptor(HttpTransferPolicy.interceptor(initialUrl))
            .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .build()
            .newCall(request)
            .enqueue(object : okhttp3.Callback {
                override fun onFailure(httpCall: Call, error: IOException) {
                    call.reject(error.message ?: "网络请求失败", error)
                }

                override fun onResponse(httpCall: Call, response: Response) {
                    response.use { result ->
                        try {
                            val savedFile = if (
                                result.isSuccessful &&
                                !shouldRejectSaveContentType(result.header("Content-Type"))
                            ) {
                                saveTarget?.let { target ->
                                    val stream = result.body?.byteStream()
                                    if (stream == null) null else stream.use { writeStream(target, it) }
                                }
                            } else {
                                null
                            }
                            val savedPath = savedFile?.path
                            val payload = JSObject()
                            payload.put("status", result.code)
                            payload.put("headers", toJSObject(result.headers))
                            val responseBody = if (savedPath != null) {
                                ""
                            } else if (responseBodyEncoding == "base64") {
                                val bytes = readBytesLimited(
                                    result.body?.byteStream(),
                                    maxBodyBytes,
                                )
                                Base64.encodeToString(bytes, Base64.NO_WRAP)
                            } else {
                                val stream = result.body?.byteStream()
                                if (stream == null) {
                                    ""
                                } else {
                                    stream.use {
                                        BoundedRead.readBounded(it, MAX_INLINE_BYTES)
                                            .toString(Charsets.UTF_8)
                                    }
                                }
                            }
                            payload.put("body", responseBody)
                            payload.put("savedPath", savedPath ?: JSONObject.NULL)
                            payload.put("savedBytes", savedFile?.bytes ?: 0L)
                            payload.put("finalUrl", result.request.url.toString())
                            request.tag(NeteaseSessionGeneration::class.java)?.let {
                                cookieJar.requireNeteaseOwner(it)
                            }
                            call.resolve(payload)
                        } catch (error: BoundedRead.LimitExceededException) {
                            call.reject(
                                "响应体超过 ${error.limit} 字节的内联上限，请改用 saveTo 落盘",
                                error,
                            )
                        } catch (error: IOException) {
                            call.reject(error.message ?: "写入文件失败", error)
                        } catch (error: RuntimeException) {
                            call.reject("处理响应失败：${error.message}")
                        }
                    }
                }
            })
    }

    /**
     * 清除持久化 Cookie
     *
     * 可选参数 `domain`，缺省时清空全部，用于断开服务器或切换账号
     * @param call - Capacitor 调用
     */
    @PluginMethod
    fun clearCookies(call: PluginCall) {
        val domain = call.getString("domain")
        try {
            cookieJar.clear(domain)
            call.resolve()
        } catch (error: Exception) {
            call.reject(error.message ?: "清除 Cookie 失败", error)
        }
    }

    /**
     * 获取网易云原生凭据与当前账号代次
     * @param call - Capacitor 调用
     */
    @PluginMethod
    fun getNeteaseSession(call: PluginCall) {
        try {
            call.resolve(sessionPayload(cookieJar.neteaseSnapshot()))
        } catch (error: IOException) {
            call.reject(error.message ?: "网易云会话读取失败", error)
        }
    }

    /**
     * 仅切换网易云会话并返回原子快照
     * @param call - keepGuest 为 true 时保留合法 MUSIC_A 与 deviceId
     */
    @PluginMethod
    fun switchNeteaseSession(call: PluginCall) {
        try {
            call.resolve(sessionPayload(cookieJar.switchNeteaseSession(call.getBoolean("keepGuest") == true)))
        } catch (error: IOException) {
            call.reject(error.message ?: "网易云会话切换失败", error)
        }
    }

    /**
     * 将原生会话快照转换为桥接数据
     * @param snapshot - 当前代次与凭据
     * @returns JS 会话快照
     */
    private fun sessionPayload(snapshot: NeteaseSessionSnapshot): JSObject = JSObject()
        .put("generation", snapshot.generation)
        .put("cookies", JSONObject(snapshot.cookies))

    /**
     * 把渲染层拿到的 cookie 串写入持久 cookie 罐
     *
     * 参数：`url`（作用域地址）、`cookie`（`a=1; b=2` 形式，可带 `expires` 之外的必要键值）。
     * 网页登录拿到的 MUSIC_U 通过这里进入 OkHttp，后续请求自动携带
     * @param call - Capacitor 调用
     */
    @PluginMethod
    fun setCookies(call: PluginCall) {
        val url = call.getString("url")
        val cookie = call.getString("cookie")
        if (url == null || cookie == null) {
            call.reject("缺少 url 或 cookie")
            return
        }
        val httpUrl = url.toHttpUrlOrNull()
        if (httpUrl == null) {
            call.reject("url 不合法：$url")
            return
        }
        val cookies = try {
            NativeCookiePolicy.parseScopedCookies(httpUrl, cookie)
        } catch (error: IllegalArgumentException) {
            call.reject(error.message ?: "非法的 Cookie", error)
            return
        }
        try {
            if (isNeteaseHost(httpUrl.host)) {
                val generation = call.getLong("neteaseGeneration") ?: cookieJar.neteaseSnapshot().generation
                cookieJar.saveNeteaseCookies(generation, cookies)
            } else {
                cookieJar.saveFromResponse(httpUrl, cookies)
            }
            call.resolve()
        } catch (error: Exception) {
            call.reject(error.message ?: "写入 Cookie 失败", error)
        }
    }

    /**
     * 打开网易云网页登录页
     *
     * 登录成功后原生把 cookie 写入 cookie 罐并回传 `{ cookie }`，用户返回则回传 `{ canceled: true }`
     * @param call - Capacitor 调用
     */
    @PluginMethod
    fun openNeteaseLogin(call: PluginCall) {
        try {
            val generation = call.getLong("neteaseGeneration")
                ?: cookieJar.switchNeteaseSession(false).generation
            call.data.put("neteaseGeneration", generation)
            cookieJar.requireNeteaseGeneration(generation)
        } catch (error: IOException) {
            call.reject(error.message ?: "网易云会话已切换", error)
            return
        }
        startActivityForResult(
            call,
            Intent(context, NeteaseLoginActivity::class.java),
            "handleNeteaseLoginResult",
        )
    }

    /**
     * 处理网页登录结果
     * @param call - 原始调用
     * @param result - 活动结果
     */
    @ActivityCallback
    private fun handleNeteaseLoginResult(call: PluginCall, result: ActivityResult) {
        val generation = call.getLong("neteaseGeneration") ?: return
        try {
            cookieJar.requireNeteaseGeneration(generation)
        } catch (error: IOException) {
            call.reject(error.message ?: "网易云会话已切换", error)
            return
        }
        if (result.resultCode != Activity.RESULT_OK) {
            call.resolve(JSObject().put("canceled", true))
            return
        }
        val cookie = result.data?.getStringExtra(NeteaseLoginActivity.EXTRA_RESULT_COOKIE)
        if (cookie.isNullOrBlank()) {
            call.reject("登录未完成")
            return
        }
        val httpUrl = NeteaseLoginActivity.COOKIE_URL.toHttpUrlOrNull()
        if (httpUrl != null) {
            val cookies = NativeCookiePolicy.parseScopedCookies(httpUrl, cookie)
            try {
                cookieJar.saveNeteaseCookies(generation, cookies)
            } catch (error: IOException) {
                call.reject(error.message ?: "网易云会话已切换", error)
                return
            }
        }
        call.resolve(JSObject().put("cookie", cookie))
    }

    /**
     * 解析落盘目标文件
     *
     * 相对文件名拼在缓存目录下，绝对路径必须位于缓存目录内，
     * 防止渲染层借 `saveTo` 写入任意路径。
     * `suffix` 允许写成 `jpg` 或 `.jpg`，为空时不追加扩展名；`filename` 已带同名扩展名时不再重复追加
     * @param saveTo - `{ filename, suffix }`
     * @returns 目标文件，未请求落盘时为 null
     */
    private fun resolveSaveTarget(saveTo: JSObject?): File? {
        if (saveTo == null) return null
        val filename = saveTo.getString("filename")
        if (filename.isNullOrBlank()) throw IllegalArgumentException("saveTo 缺少 filename")
        val suffix = (saveTo.getString("suffix") ?: DEFAULT_SUFFIX).trim().trimStart('.')
        val target = if (filename.startsWith("/")) {
            File(filename)
        } else {
            File(cacheRoot, withSuffix(filename, suffix))
        }
        val canonical = AppFilePolicy.resolveInside(target.absolutePath, listOf(cacheRoot))
        if (canonical == null || canonical == cacheRoot.canonicalFile) {
            throw IllegalArgumentException("saveTo 目标必须位于缓存目录内")
        }
        return canonical
    }

    /**
     * 按需追加扩展名
     * @param filename - 文件名，可能已带扩展名
     * @param suffix - 去掉前导点后的扩展名，空串表示不追加
     * @returns 最终文件名
     */
    private fun withSuffix(filename: String, suffix: String): String {
        if (suffix.isEmpty()) return filename
        if (filename.endsWith(".$suffix", ignoreCase = true)) return filename
        return "$filename.$suffix"
    }

    /**
     * 把响应流写入文件，必要时创建父目录
     *
     * 直接拷贝字节流，大文件不会进入内存
     * @param target - 目标文件
     * @param stream - 响应体字节流
     * @returns 落盘路径与实际写入字节数
     */
    private fun writeStream(target: File, stream: InputStream): SavedFile {
        target.parentFile?.let { parent ->
            if (!parent.exists() && !parent.mkdirs()) throw IOException("无法创建目录：${parent.path}")
        }
        val bytes = target.outputStream().use { sink -> stream.copyTo(sink, COPY_BUFFER_BYTES) }
        return SavedFile(target.absolutePath, bytes)
    }

    /**
     * 最多读取指定字节数的响应流
     *
     * 避免 CDN 忽略 Range 或大文件把整个响应读进内存；超出部分直接丢弃并关闭连接
     * @param stream - 响应字节流，可为 null
     * @param maxBytes - 最多读取的字节数
     * @returns 实际读取的字节
     */
    private fun readBytesLimited(stream: InputStream?, maxBytes: Long): ByteArray {
        if (stream == null) return ByteArray(0)
        stream.use { input ->
            val limit = maxBytes.coerceAtLeast(1L)
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(COPY_BUFFER_BYTES)
            var total = 0L
            while (total < limit) {
                val want = minOf(buffer.size.toLong(), limit - total).toInt()
                val read = input.read(buffer, 0, want)
                if (read < 0) break
                output.write(buffer, 0, read)
                total += read
            }
            return output.toByteArray()
        }
    }

    /**
     * 从请求头对象中按名称取值，忽略大小写
     * @param headers - 请求头对象
     * @param name - 头名称
     * @returns 命中时的头值，未命中为 null
     */
    private fun headerValue(headers: JSObject?, name: String): String? {
        if (headers == null) return null
        val keys = headers.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (!key.equals(name, ignoreCase = true)) continue
            val value = headers.optString(key, "")
            if (value.isNotEmpty()) return value
        }
        return null
    }

    /**
     * 把 OkHttp 响应头转换为小写键的 JS 对象
     * @param headers - 响应头
     * @returns 键统一小写、同名多值以逗号连接的对象
     */
    private fun toJSObject(headers: Headers): JSObject {
        val payload = JSObject()
        for (name in headers.names()) {
            payload.put(name.lowercase(), headers.values(name).joinToString(", "))
        }
        return payload
    }
}
