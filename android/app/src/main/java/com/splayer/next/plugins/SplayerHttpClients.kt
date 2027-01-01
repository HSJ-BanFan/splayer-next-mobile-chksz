package com.splayer.next.plugins

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Interceptor
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.io.IOException

/** 网易云请求在桥接入口捕获的账号代次 */
internal data class NeteaseSessionGeneration(val value: Long, var musicU: String? = null)

/** 原生凭据快照，代次只用于当前进程的在途请求隔离 */
internal data class NeteaseSessionSnapshot(val generation: Long, val cookies: Map<String, String>)

/** Cookie 重建与加解密失败时的日志标签 */
private const val COOKIE_LOG_TAG = "SplayerCookie"

/**
 * Cookie 持久化编解码器
 *
 * 生产环境默认委托给 [CookieVaultCipher]（AndroidKeyStore AES-256-GCM），
 * JVM 单测可注入确定性测试实现以验证读写、迁移与过期清理逻辑
 */
internal interface CookieVaultCodec {
    /**
     * 判断存储值是否已加密
     * @param raw - SharedPreferences 中保存的原始字符串
     * @returns 已加密时为 true
     */
    fun isEncrypted(raw: String): Boolean

    /**
     * 加密明文 JSON
     * @param plain - 明文 JSON 串
     * @returns 加密后的存储串
     */
    fun encrypt(plain: String): String

    /**
     * 解密密文
     * @param stored - 加密后的存储串
     * @returns 解密后的明文 JSON 串
     */
    fun decrypt(stored: String): String
}

/** 默认生产编解码器，转发到 [CookieVaultCipher] */
private object KeystoreCookieVaultCodec : CookieVaultCodec {
    override fun isEncrypted(raw: String): Boolean = CookieVaultCipher.isEncrypted(raw)
    override fun encrypt(plain: String): String = CookieVaultCipher.encrypt(plain)
    override fun decrypt(stored: String): String = CookieVaultCipher.decrypt(stored)
}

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
        logCookieWarning("重建 Cookie 失败：$name@$domain ${error.message}")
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
 * 在 Android 运行时记录告警，JVM 单测环境未桩接 Log.w 时静默跳过
 * @param message - 日志正文
 */
private fun logCookieWarning(message: String) {
    runCatching { Log.w(COOKIE_LOG_TAG, message) }
}

/**
 * 基于 SharedPreferences 的持久化 CookieJar
 *
 * 媒体服务器与在线平台的登录态全部依赖 Cookie 或令牌，WebView 内的 fetch 无法携带跨域 Cookie，
 * 因此所有会话都由原生层统一保管，供 `SplayerHttpPlugin` 与 `SplayerPlaybackService` 共享；
 * 写入时按 name + domain + path 去重，过期条目在每次写回时清理
 */
internal class PersistentCookieJar(
    private val prefs: SharedPreferences,
    private val codec: CookieVaultCodec = KeystoreCookieVaultCodec,
    private val clock: () -> Long = { System.currentTimeMillis() },
) : CookieJar {
    private var neteaseGeneration = 0L
    private val requestGeneration = ThreadLocal<Long>()
    private val requestMusicU = ThreadLocal<String>()
    private val staleCookieResponse = ThreadLocal<Boolean>()
    private val requestOwner = ThreadLocal<NeteaseSessionGeneration>()

    /**
     * 捕获网易云请求归属，阻止旧账号响应进入持久化 Cookie 仓库
     * @returns 共享客户端使用的应用拦截器
     */
    fun sessionInterceptor(): Interceptor = Interceptor { chain ->
        val request = chain.request()
        if (!isNeteaseHost(request.url.host)) {
            return@Interceptor chain.proceed(request)
        }
        val snapshot = neteaseSnapshot()
        val owner = request.tag(NeteaseSessionGeneration::class.java)
            ?: NeteaseSessionGeneration(snapshot.generation)
        if (owner.musicU == null) owner.musicU = snapshot.cookies["MUSIC_U"] ?: ""
        requireNeteaseOwner(owner)
        requestGeneration.set(owner.value)
        requestMusicU.set(owner.musicU)
        requestOwner.set(owner)
        staleCookieResponse.set(false)
        try {
            val response = chain.proceed(request)
            try {
                requireNeteaseOwner(owner)
                if (staleCookieResponse.get() == true) throw IOException("网易云账号凭据已更新")
            } catch (error: IOException) {
                response.close()
                throw error
            }
            response
        } finally {
            requestGeneration.remove()
            requestMusicU.remove()
            staleCookieResponse.remove()
            requestOwner.remove()
        }
    }

    /**
     * 校验请求是否仍属于当前网易云账号
     * @param generation - 请求开始时的代次
     */
    fun requireNeteaseGeneration(generation: Long) {
        synchronized(this) {
            if (generation != neteaseGeneration) throw IOException("网易云会话已切换")
        }
    }

    /**
     * 在返回响应或读取正文后校验账号归属，允许本请求自身成功续期凭据
     * @param owner - 请求归属与已接受的账号凭据
     */
    fun requireNeteaseOwner(owner: NeteaseSessionGeneration) = synchronized(this) {
        requireNeteaseGeneration(owner.value)
        if (owner.musicU != currentNeteaseMusicU()) {
            throw IOException("网易云账号凭据已更新")
        }
    }

    /**
     * 在仓库锁内读取账号身份，避免 Cookie 装载门禁递归调用自身
     * @returns 有效根域 MUSIC_U，游客态为空串
     */
    private fun currentNeteaseMusicU(): String {
        val now = clock()
        return loadAll().filter {
            it.name == "MUSIC_U" && it.expiresAt > now &&
                it.toCookie()?.matches(SplayerHttpClientSet.NETEASE_COOKIE_URL) == true
        }.maxByOrNull { it.path.length }?.value ?: ""
    }

    /**
     * 读取原生网易云会话，供渲染层恢复只读镜像
     * @returns 当前代次和有效根域 Cookie
     */
    fun neteaseSnapshot(): NeteaseSessionSnapshot = synchronized(this) {
        NeteaseSessionSnapshot(neteaseGeneration, cookieMapFor(SplayerHttpClientSet.NETEASE_COOKIE_URL))
    }

    /**
     * 切换网易云账号，常规登出只保留合法游客凭据与设备标识
     * @param keepGuest - 是否保留 MUSIC_A 和 deviceId
     * @returns 切换后的原生会话快照
     */
    fun switchNeteaseSession(keepGuest: Boolean): NeteaseSessionSnapshot = synchronized(this) {
        val guestNames = if (keepGuest) setOf("MUSIC_A", "deviceId") else emptySet()
        neteaseGeneration++
        saveAll(loadAll().filter { cookie ->
            !isNeteaseHost(cookie.domain) || cookie.name in guestNames
        })
        neteaseSnapshot()
    }

    /**
     * 原子写入当前代次的游客或登录凭据
     * @param generation - 凭据归属代次
     * @param cookies - 已按网易云根域解析的 Cookie
     */
    fun saveNeteaseCookies(generation: Long, cookies: List<Cookie>) = synchronized(this) {
        requireNeteaseGeneration(generation)
        if (cookies.any { it.name == "MUSIC_A" } && cookies.none { it.name == "MUSIC_U" } &&
            neteaseSnapshot().cookies["MUSIC_U"].isNullOrEmpty().not()) {
            throw IOException("网易云账号凭据已建立，游客凭据已取消")
        }
        saveFromResponse(SplayerHttpClientSet.NETEASE_COOKIE_URL, cookies)
    }

    companion object {
        /** 偏好存储中的 Cookie 列表键，必须保持不变以无缝兼容已有登录态 */
        internal const val KEY_COOKIES = "cookies"

        /** 旧平台基础域到当前基础域的迁移映射 */
        private val LEGACY_DOMAIN_MAPPINGS = mapOf("163.com" to "music.163.com")
    }

    /**
     * 读取全部持久化 Cookie，并把旧平台基础域的条目迁移到当前域
     * @returns 可用的 Cookie 列表
     */
    private fun loadAll(): MutableList<StoredCookie> {
        val raw = prefs.getString(KEY_COOKIES, null) ?: return mutableListOf()
        val legacyPlaintext = !codec.isEncrypted(raw)
        val plain = if (legacyPlaintext) {
            raw
        } else {
            try {
                codec.decrypt(raw)
            } catch (error: Exception) {
                throw IOException("Cookie 密文无法解密，原存储已保留", error)
            }
        }
        val array = try {
            JSONArray(plain)
        } catch (error: Exception) {
            throw IOException("Cookie 存储格式无法读取，原存储已保留", error)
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

    /**
     * 写回有效 Cookie，持久化加密失败时向调用方保留错误
     * @param cookies - 待保存的 Cookie 列表
     */
    private fun saveAll(cookies: List<StoredCookie>) {
        val now = clock()
        val array = JSONArray()
        for (cookie in cookies) {
            if (cookie.expiresAt <= now) continue
            array.put(cookie.toJson())
        }
        val encrypted = try {
            codec.encrypt(array.toString())
        } catch (error: Exception) {
            throw IOException("Cookie 加密持久化失败", error)
        }
        if (!prefs.edit().putString(KEY_COOKIES, encrypted).commit()) {
            throw IOException("Cookie 持久化提交失败")
        }
    }

    /**
     * 记录响应下发的 Cookie
     * @param url - 请求地址
     * @param cookies - 服务端下发的 Cookie
     */
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        if (!url.isHttps) {
            logCookieWarning("忽略明文响应下发的 Cookie：${url.host}")
            return
        }
        synchronized(this) {
            if (isNeteaseHost(url.host) && requestGeneration.get()?.let { it != neteaseGeneration } == true) {
                return
            }
            val now = clock()
            val stored = loadAll().toMutableList()
            if (isNeteaseHost(url.host) && requestGeneration.get() != null) {
                val musicU = currentNeteaseMusicU()
                if (musicU != requestMusicU.get()) {
                    staleCookieResponse.set(true)
                    return
                }
            }
            for (cookie in cookies) {
                val replacement = StoredCookie.fromCookie(cookie).copy(secure = true, httpOnly = true)
                stored.removeAll { existing ->
                    existing.name == replacement.name &&
                        existing.domain == replacement.domain &&
                        existing.path == replacement.path
                }
                if (replacement.expiresAt > now) stored.add(replacement)
            }
            saveAll(stored)
            if (isNeteaseHost(url.host)) requestOwner.get()?.let { owner ->
                owner.musicU = currentNeteaseMusicU()
                requestMusicU.set(owner.musicU)
            }
        }
    }

    /**
     * 取出本次请求应携带的 Cookie
     * @param url - 请求地址
     * @returns 匹配域名、路径、安全策略且未过期的 Cookie
     */
    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        synchronized(this) {
            if (isNeteaseHost(url.host)) requestOwner.get()?.let { requireNeteaseOwner(it) }
            val now = clock()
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
     * 按目标请求地址读取匹配的 Cookie 名值对快照
     *
     * 供原生 eapi / weapi 客户端构造加密 header 与 `__csrf` 参数使用；
     * 同名 Cookie 按路径更具体者优先，避免根路径旧值覆盖子路径新值
     * @param url - 目标 HTTPS 地址
     * @returns Cookie 名到值的映射
     */
    fun cookieMapFor(url: HttpUrl): Map<String, String> {
        val matched = loadForRequest(url)
        if (matched.isEmpty()) return emptyMap()
        val ordered = matched.sortedBy { it.path.length }
        val result = LinkedHashMap<String, String>(ordered.size)
        for (cookie in ordered) {
            result[cookie.name] = cookie.value
        }
        return result
    }

    /**
     * 按目标请求地址读取单条 Cookie 值
     * @param url - 目标 HTTPS 地址
     * @param name - Cookie 名（如 `MUSIC_U`、`MUSIC_A`、`__csrf`）
     * @returns 命中时的 Cookie 值，不存在或已过期时为 null
     */
    fun getCookieValue(url: HttpUrl, name: String): String? = cookieMapFor(url)[name]

    /**
     * 清除全部或指定域名的 Cookie
     * @param domain - 目标域名，为 null 时清空全部
     */
    fun clear(domain: String?) {
        synchronized(this) {
            if (domain.isNullOrBlank() || domain == "163.com" || isNeteaseHost(domain)) {
                neteaseGeneration++
            }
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
 * 进程级共享 HTTP 客户端与持久 Cookie 仓库
 *
 * `SplayerHttpPlugin`（WebView 桥）与 `SplayerPlaybackService`（原生后台取址与插件沙箱）
 * 必须在同一进程内共用同一个 [PersistentCookieJar] 与连接池：
 * - [cookieClient] 挂载共享 [cookieJar]，供官方接口与需要会话的请求使用；
 * - [anonymousClient] 使用 [CookieJar.NO_COOKIES] 并复用同一连接池，供不携带凭据的请求与插件沙箱使用
 */
internal class SplayerHttpClientSet internal constructor(
    /** 共享持久化 Cookie 仓库 */
    val cookieJar: PersistentCookieJar,
    /** 携带持久化 Cookie 的客户端 */
    val cookieClient: OkHttpClient,
    /** 严格禁用 Cookie 的匿名客户端，与 [cookieClient] 复用连接池 */
    val anonymousClient: OkHttpClient,
) {
    /**
     * 读取指定地址下可用的 Cookie 名值对快照
     * @param url - 目标 HTTPS 地址
     * @returns 匹配且未过期的 Cookie 名值对
     */
    fun cookiesFor(url: HttpUrl): Map<String, String> = cookieJar.cookieMapFor(url)

    /**
     * 读取指定地址下某条 Cookie 的值
     * @param url - 目标 HTTPS 地址
     * @param name - Cookie 名
     * @returns 命中时的值，不存在或已过期时为 null
     */
    fun cookieValue(url: HttpUrl, name: String): String? = cookieJar.getCookieValue(url, name)

    /**
     * 读取网易云官方基础域（`https://music.163.com/`）下某条 Cookie 的值
     * @param name - Cookie 名，如 `MUSIC_U`、`MUSIC_A`、`__csrf`
     * @returns 命中时的值，不存在或已过期时为 null
     */
    fun neteaseCookieValue(name: String): String? = cookieJar.getCookieValue(NETEASE_COOKIE_URL, name)

    /**
     * 读取网易云官方基础域下的全部可用 Cookie 名值对
     * @returns 匹配 `https://music.163.com/` 且未过期的 Cookie 名值对
     */
    fun neteaseCookies(): Map<String, String> = cookieJar.cookieMapFor(NETEASE_COOKIE_URL)

    companion object {
        /** 网易云官方 Cookie 作用域基准地址 */
        internal val NETEASE_COOKIE_URL: HttpUrl = "https://music.163.com/".toHttpUrl()
    }
}

/**
 * 进程级共享 HTTP 客户端入口
 *
 * 延迟初始化并缓存单一 [SplayerHttpClientSet]，确保插件与后台服务始终看到同一份实时 Cookie 态与连接池
 */
internal object SplayerHttpClients {
    /** 偏好存储文件名，必须与原 `SplayerHttpPlugin.PREFS_NAME` 保持完全一致以保留用户登录态 */
    internal const val PREFS_NAME = "splayer_http"

    /** 连接超时，秒 */
    internal const val CONNECT_TIMEOUT_SECONDS = 15L

    /** 读写超时，秒 */
    internal const val READ_TIMEOUT_SECONDS = 30L

    @Volatile
    private var instance: SplayerHttpClientSet? = null

    /**
     * 获取进程级共享 HTTP 客户端集合
     * @param context - 任意 Android Context，内部统一取 applicationContext 避免泄漏 Activity
     * @returns 共享的 [SplayerHttpClientSet] 单例
     */
    fun get(context: Context): SplayerHttpClientSet = getOrCreate {
        val appContext = context.applicationContext ?: context
        create(prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE))
    }

    /**
     * 获取或惰性创建进程级单例，供生产入口与单测复用同一双重检查锁路径
     * @param factory - 首次初始化时的客户端工厂
     * @returns 进程级共享 [SplayerHttpClientSet]
     */
    internal fun getOrCreate(factory: () -> SplayerHttpClientSet): SplayerHttpClientSet {
        instance?.let { return it }
        return synchronized(this) {
            instance ?: factory().also { instance = it }
        }
    }

    /**
     * 基于给定的偏好存储构造一组客户端（供单测与单例初始化使用）
     * @param prefs - Cookie 持久化偏好存储
     * @param codec - Cookie 加解密实现
     * @param clock - 当前时间戳提供函数
     * @returns 共享同一连接池的 [SplayerHttpClientSet]
     */
    internal fun create(
        prefs: SharedPreferences,
        codec: CookieVaultCodec = KeystoreCookieVaultCodec,
        clock: () -> Long = { System.currentTimeMillis() },
    ): SplayerHttpClientSet {
        val jar = PersistentCookieJar(prefs = prefs, codec = codec, clock = clock)
        val cookieClient = OkHttpClient.Builder()
            .cookieJar(jar)
            .addInterceptor(jar.sessionInterceptor())
            .followRedirects(true)
            .followSslRedirects(true)
            .retryOnConnectionFailure(true)
            .connectTimeout(CONNECT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .writeTimeout(READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
        val anonymousClient = cookieClient.newBuilder()
            .cookieJar(CookieJar.NO_COOKIES)
            .build()
        return SplayerHttpClientSet(
            cookieJar = jar,
            cookieClient = cookieClient,
            anonymousClient = anonymousClient,
        )
    }

    /** 仅用于单测重置进程级单例缓存 */
    internal fun resetForTest() {
        synchronized(this) {
            instance = null
        }
    }
}
