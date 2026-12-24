package com.splayer.next.plugins

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.util.Base64
import android.util.Log
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.splayer.next.NeteaseLoginActivity
import okhttp3.Call
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.TimeUnit

/** Cookie 重建失败时的日志标签 */
private const val COOKIE_LOG_TAG = "SplayerCookie"

/**
 * 持久化的 Cookie 数据
 *
 * OkHttp 的 `Cookie` 不保留 hostOnly 信息，因此单独记录，
 * 以便重启后仍能区分 `Set-Cookie` 带域和不带域两种情况
 */
internal data class StoredCookie(
    /** Cookie 名 */
    val name: String,
    /** Cookie 值 */
    val value: String,
    /** 作用域域名，OkHttp 解析 `Set-Cookie` 时已去掉前导点 */
    val domain: String,
    /** 作用路径 */
    val path: String,
    /** 过期时间戳，会话 Cookie 为 Long.MAX_VALUE */
    val expiresAt: Long,
    /** 是否仅 HTTPS 发送 */
    val secure: Boolean,
    /** 是否禁止脚本读取 */
    val httpOnly: Boolean,
    /** 是否为 host-only Cookie */
    val hostOnly: Boolean,
) {
    /**
     * 还原为 OkHttp Cookie
     *
     * 域名必须不带前导点：`Cookie.Builder.domain()` 遇到 `.example.com` 会抛
     * IllegalArgumentException，重建失败会让该条 Cookie 永远送不出去
     * @returns Cookie，字段非法时为 null
     */
    fun toCookie(): Cookie? = try {
        val host = domain.removePrefix(".")
        val builder = Cookie.Builder().name(name).value(value).path(path)
        if (hostOnly) builder.hostOnlyDomain(host) else builder.domain(host)
        if (secure) builder.secure()
        if (httpOnly) builder.httpOnly()
        builder.expiresAt(expiresAt).build()
    } catch (error: IllegalArgumentException) {
        Log.w(COOKIE_LOG_TAG, "重建 Cookie 失败：$name@$domain ${error.message}")
        null
    }

    /**
     * 序列化为偏好存储中的 JSON
     * @returns JSON 对象
     */
    fun toJson(): JSONObject = JSONObject()
        .put("name", name)
        .put("value", value)
        .put("domain", domain)
        .put("path", path)
        .put("expiresAt", expiresAt)
        .put("secure", secure)
        .put("httpOnly", httpOnly)
        .put("hostOnly", hostOnly)

    companion object {
        /**
         * 从偏好存储还原
         * @param json - 序列化的 Cookie
         * @returns Cookie 数据，字段缺失时为 null
         */
        fun fromJson(json: JSONObject): StoredCookie? {
            val name = json.optString("name")
            val domain = json.optString("domain")
            val path = json.optString("path", "/")
            if (name.isEmpty() || domain.isEmpty()) return null
            return StoredCookie(
                name = name,
                value = json.optString("value"),
                domain = domain,
                path = path,
                expiresAt = json.optLong("expiresAt", Long.MAX_VALUE),
                secure = json.optBoolean("secure", false),
                httpOnly = json.optBoolean("httpOnly", false),
                hostOnly = json.optBoolean("hostOnly", false),
            )
        }

        /**
         * 由 OkHttp Cookie 转换
         * @param cookie - 服务端下发的 Cookie
         * @returns 可持久化的数据
         */
        fun fromCookie(cookie: Cookie): StoredCookie = StoredCookie(
            name = cookie.name,
            value = cookie.value,
            domain = cookie.domain,
            path = cookie.path,
            expiresAt = cookie.expiresAt,
            secure = cookie.secure,
            httpOnly = cookie.httpOnly,
            hostOnly = cookie.hostOnly,
        )
    }
}

/**
 * 基于 SharedPreferences 的持久化 CookieJar
 *
 * 媒体服务器的登录态全部依赖 Cookie 或令牌，WebView 内的 fetch 无法携带跨域 Cookie，
 * 因此所有会话都由原生层保管；写入时按 name + domain + path 去重，过期条目在每次写回时清理
 */
private class PersistentCookieJar(private val prefs: SharedPreferences) : CookieJar {
    companion object {
        /** 偏好存储中的 Cookie 列表键 */
        private const val KEY_COOKIES = "cookies"

        /** 旧平台基础域到当前基础域的迁移映射 */
        private val LEGACY_DOMAIN_MAPPINGS = mapOf("163.com" to "music.163.com")
    }

    /**
     * 读取全部持久化 Cookie，并把旧平台基础域的条目迁移到当前域
     * @returns 可用的 Cookie 列表
     */
    private fun loadAll(): MutableList<StoredCookie> {
        val raw = prefs.getString(KEY_COOKIES, null) ?: return mutableListOf()
        val legacyPlaintext = !CookieVaultCipher.isEncrypted(raw)
        val plain = if (legacyPlaintext) {
            raw
        } else {
            try {
                CookieVaultCipher.decrypt(raw)
            } catch (error: Exception) {
                Log.w(COOKIE_LOG_TAG, "Cookie 密文无法解密，已跳过加载：${error.javaClass.simpleName}")
                return mutableListOf()
            }
        }
        val array = try {
            JSONArray(plain)
        } catch (error: Exception) {
            return mutableListOf()
        }
        val cookies = mutableListOf<StoredCookie>()
        for (index in 0 until array.length()) {
            val json = array.optJSONObject(index) ?: continue
            StoredCookie.fromJson(json)?.copy(secure = true, httpOnly = true)?.let { cookies.add(it) }
        }
        val migration = CookieScopeMigration.migrate(cookies, LEGACY_DOMAIN_MAPPINGS)
        // 历史明文数据首次读取后立即迁移为加密存储，旧平台域 cookie 收窄到当前基础域后写回
        if (legacyPlaintext || migration.changed) saveAll(migration.cookies)
        return migration.cookies.toMutableList()
    }

    /** 写回全部 Cookie，同时清理已过期条目 */
    private fun saveAll(cookies: List<StoredCookie>) {
        val now = System.currentTimeMillis()
        val array = JSONArray()
        for (cookie in cookies) {
            if (cookie.expiresAt <= now) continue
            array.put(cookie.toJson())
        }
        val encrypted = try {
            CookieVaultCipher.encrypt(array.toString())
        } catch (error: Exception) {
            Log.w(COOKIE_LOG_TAG, "Cookie 加密失败，已跳过本次持久化：${error.javaClass.simpleName}")
            return
        }
        prefs.edit().putString(KEY_COOKIES, encrypted).apply()
    }

    /**
     * 记录响应下发的 Cookie
     * @param url - 请求地址
     * @param cookies - 服务端下发的 Cookie
     */
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        if (!url.isHttps) {
            Log.w(COOKIE_LOG_TAG, "忽略明文响应下发的 Cookie：${url.host}")
            return
        }
        synchronized(this) {
            val stored = loadAll().toMutableList()
            for (cookie in cookies) {
                val replacement = StoredCookie.fromCookie(cookie).copy(secure = true, httpOnly = true)
                stored.removeAll { existing ->
                    existing.name == replacement.name &&
                        existing.domain == replacement.domain &&
                        existing.path == replacement.path
                }
                if (replacement.expiresAt > System.currentTimeMillis()) stored.add(replacement)
            }
            saveAll(stored)
        }
    }

    /**
     * 取出本次请求应携带的 Cookie
     * @param url - 请求地址
     * @returns 匹配域名、路径、安全策略且未过期的 Cookie
     */
    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        synchronized(this) {
            val now = System.currentTimeMillis()
            val stored = loadAll()
            val usable = mutableListOf<Cookie>()
            val kept = mutableListOf<StoredCookie>()
            for (cookie in stored) {
                if (cookie.expiresAt <= now) continue
                kept.add(cookie)
                if (cookie.secure && !url.isHttps) continue
                val host = cookie.domain.removePrefix(".")
                if (cookie.hostOnly) {
                    if (!url.host.equals(host, ignoreCase = true)) continue
                } else if (!url.host.equals(host, ignoreCase = true) &&
                    !url.host.endsWith(".$host", ignoreCase = true)
                ) {
                    continue
                }
                val parsed = cookie.toCookie() ?: continue
                if (!parsed.matches(url)) continue
                usable.add(parsed)
            }
            if (kept.size != stored.size) saveAll(kept)
            return usable
        }
    }

    /**
     * 清除全部或指定域名的 Cookie
     * @param domain - 目标域名，为 null 时清空全部
     */
    fun clear(domain: String?) {
        synchronized(this) {
            if (domain.isNullOrBlank()) {
                prefs.edit().remove(KEY_COOKIES).apply()
                return
            }
            val kept = loadAll().filter { cookie ->
                val host = cookie.domain.removePrefix(".")
                !host.equals(domain, ignoreCase = true) &&
                    !host.endsWith(".$domain", ignoreCase = true)
            }
            saveAll(kept)
        }
    }
}

/**
 * 原生 HTTP 插件
 *
 * WebView 直连媒体服务器会被 CORS 拦下，渲染层的所有服务器请求（Subsonic / Jellyfin / Emby）
 * 都经由本插件转发：OkHttp 负责连接复用、重定向跟随、gzip 解压与超时，
 * Cookie 由 SharedPreferences 持久化，媒体封面与原始文件可通过 `saveTo` 直接落盘，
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
        /** 偏好存储文件名 */
        private const val PREFS_NAME = "splayer_http"

        /** 默认整体调用超时，毫秒 */
        private const val DEFAULT_TIMEOUT_MS = 15_000L

        /** 连接超时，秒 */
        private const val CONNECT_TIMEOUT_SECONDS = 15L

        /** 读写超时，秒 */
        private const val READ_TIMEOUT_SECONDS = 30L

        /** 落盘文件默认后缀 */
        private const val DEFAULT_SUFFIX = "bin"

        /** 未指定 Content-Type 时的请求体类型 */
        private const val DEFAULT_MEDIA_TYPE = "application/json; charset=utf-8"

        /** 单次响应的最大体积，避免误将大文件读入内存 */
        private const val MAX_INLINE_BYTES = 8L * 1024L * 1024L

        /** 落盘时的拷贝缓冲区大小，字节 */
        private const val COPY_BUFFER_BYTES = 64 * 1024
    }

    /** 偏好存储，保存 Cookie */
    private val prefs by lazy { context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE) }

    /** Cookie 仓库，跨请求保持登录态 */
    private val cookieJar by lazy { PersistentCookieJar(prefs) }

    /** 缓存根目录，`saveTo` 的相对路径以此为准 */
    private val cacheRoot: File by lazy {
        val dir = context.cacheDir
        if (!dir.exists()) dir.mkdirs()
        dir
    }

    /** 单例客户端，复用连接池与线程池 */
    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .cookieJar(cookieJar)
            .followRedirects(true)
            .followSslRedirects(true)
            .retryOnConnectionFailure(true)
            .connectTimeout(CONNECT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .writeTimeout(READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
    }

    /** 不携带 Cookie 的客户端，`useCookies` 为 false 时使用，复用同一连接池 */
    private val anonymousClient: OkHttpClient by lazy {
        client.newBuilder().cookieJar(CookieJar.NO_COOKIES).build()
    }

    /**
     * 发起一次请求
     *
     * 参数：`url`、`method`、`headers`、`body`、`timeoutMs`、`useCookies`、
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
                else -> (bodyText ?: "").toRequestBody(mediaType)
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
            cookieJar.saveFromResponse(httpUrl, cookies)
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
            setCookiesFromHeader(httpUrl, cookie)
        }
        call.resolve(JSObject().put("cookie", cookie))
    }

    /**
     * 把 Set-Cookie 形式的分号串解析为 Cookie 并写入罐
     * @param httpUrl - cookie 作用域
     * @param cookie - 分号分隔的键值串
     */
    private fun setCookiesFromHeader(httpUrl: HttpUrl, cookie: String) {
        val cookies = NativeCookiePolicy.parseScopedCookies(httpUrl, cookie)
        cookieJar.saveFromResponse(httpUrl, cookies)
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
