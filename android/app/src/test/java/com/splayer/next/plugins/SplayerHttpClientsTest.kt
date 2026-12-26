package com.splayer.next.plugins

import android.content.SharedPreferences
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Base64
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * 进程级共享 HTTP 客户端与持久化 CookieJar 的单元测试
 *
 * 覆盖单例共享、SharedPreferences 持久化与重建、旧明文/旧域迁移、
 * `MUSIC_U` / `MUSIC_A` / `__csrf` 查询以及 `anonymousClient` 的 `NO_COOKIES` 隔离
 */
class SplayerHttpClientsTest {
    private var nowMs = 1_700_000_000_000L

    /** 确定性测试编解码器，模拟加密前缀与加解密往返 */
    private val testCodec = object : CookieVaultCodec {
        private val prefix = "test-v1:"
        override fun isEncrypted(raw: String): Boolean = raw.startsWith(prefix)
        override fun encrypt(plain: String): String =
            prefix + Base64.getEncoder().encodeToString(plain.toByteArray(Charsets.UTF_8))

        override fun decrypt(stored: String): String =
            String(Base64.getDecoder().decode(stored.removePrefix(prefix)), Charsets.UTF_8)
    }

    @Before
    fun setUp() {
        SplayerHttpClients.resetForTest()
        nowMs = 1_700_000_000_000L
    }

    @After
    fun tearDown() {
        SplayerHttpClients.resetForTest()
    }

    @Test
    fun keepsOriginalPrefsNameForZeroDisruptionMigration() {
        assertEquals("splayer_http", SplayerHttpClients.PREFS_NAME)
        assertEquals("cookies", PersistentCookieJar.KEY_COOKIES)
    }

    @Test
    fun sharesProcessWideSingletonSafelyAcrossThreads() {
        val prefs = InMemorySharedPreferences()
        val invocations = AtomicInteger(0)
        val pool = Executors.newFixedThreadPool(4)
        try {
            val tasks = (1..8).map {
                Callable {
                    SplayerHttpClients.getOrCreate {
                        invocations.incrementAndGet()
                        SplayerHttpClients.create(prefs, testCodec) { nowMs }
                    }
                }
            }
            val results = pool.invokeAll(tasks).map { it.get() }
            assertEquals(1, invocations.get())
            val first = results.first()
            results.forEach { current ->
                assertSame(first, current)
                assertSame(first.cookieJar, current.cookieJar)
                assertSame(first.cookieClient, current.cookieClient)
                assertSame(first.anonymousClient, current.anonymousClient)
            }
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun persistsAndReloadsNeteaseCookiesAcrossClientInstances() {
        val prefs = InMemorySharedPreferences()
        val first = SplayerHttpClients.create(prefs, testCodec) { nowMs }
        val url = "https://music.163.com/eapi/song/enhance/player/url/v1".toHttpUrl()
        val cookies = NativeCookiePolicy.parseScopedCookies(
            url,
            "MUSIC_U=u-secret-token; MUSIC_A=a-anon-token; __csrf=csrf-123",
        )
        first.cookieJar.saveFromResponse(url, cookies)

        val storedRaw = prefs.getString(PersistentCookieJar.KEY_COOKIES, null)
        assertNotNull(storedRaw)
        assertTrue(testCodec.isEncrypted(storedRaw!!))

        // 模拟进程重启或后台服务独立读取同一 SharedPreferences
        val reloaded = SplayerHttpClients.create(prefs, testCodec) { nowMs }
        assertEquals("u-secret-token", reloaded.neteaseCookieValue("MUSIC_U"))
        assertEquals("a-anon-token", reloaded.neteaseCookieValue("MUSIC_A"))
        assertEquals("csrf-123", reloaded.neteaseCookieValue("__csrf"))
        assertEquals(
            mapOf(
                "MUSIC_U" to "u-secret-token",
                "MUSIC_A" to "a-anon-token",
                "__csrf" to "csrf-123",
            ),
            reloaded.neteaseCookies(),
        )
        assertEquals(
            setOf("MUSIC_U", "MUSIC_A", "__csrf"),
            reloaded.cookieClient.cookieJar.loadForRequest(url).map { it.name }.toSet(),
        )
    }

    @Test
    fun migratesLegacyPlaintextAndOld163DomainOnFirstRead() {
        val prefs = InMemorySharedPreferences()
        val legacyJson = JSONArray().put(
            JSONObject()
                .put("name", "MUSIC_U")
                .put("value", "legacy-u")
                .put("domain", "163.com")
                .put("path", "/")
                .put("expiresAt", nowMs + 60_000L)
                .put("secure", false)
                .put("httpOnly", false)
                .put("hostOnly", false),
        ).toString()
        prefs.edit().putString(PersistentCookieJar.KEY_COOKIES, legacyJson).apply()

        val clients = SplayerHttpClients.create(prefs, testCodec) { nowMs }
        assertEquals("legacy-u", clients.neteaseCookieValue("MUSIC_U"))

        val migratedRaw = prefs.getString(PersistentCookieJar.KEY_COOKIES, null)!!
        assertTrue(testCodec.isEncrypted(migratedRaw))
        val migratedArray = JSONArray(testCodec.decrypt(migratedRaw))
        assertEquals(1, migratedArray.length())
        assertEquals("music.163.com", migratedArray.getJSONObject(0).getString("domain"))
        assertTrue(migratedArray.getJSONObject(0).getBoolean("secure"))
        assertTrue(migratedArray.getJSONObject(0).getBoolean("httpOnly"))
    }

    @Test
    fun enforcesHttpsDropsExpiredCookiesAndSupportsDomainClear() {
        val prefs = InMemorySharedPreferences()
        val clients = SplayerHttpClients.create(prefs, testCodec) { nowMs }
        val httpUrl = "http://music.163.com/".toHttpUrl()
        val httpsNetease = "https://music.163.com/".toHttpUrl()
        val httpsOther = "https://jellyfin.example.com/".toHttpUrl()

        // 明文响应下发的 Cookie 必须忽略
        clients.cookieJar.saveFromResponse(
            httpUrl,
            listOf(
                Cookie.Builder()
                    .name("MUSIC_U")
                    .value("cleartext")
                    .domain("music.163.com")
                    .path("/")
                    .build(),
            ),
        )
        assertNull(clients.neteaseCookieValue("MUSIC_U"))

        // 写入即将过期的网易云 Cookie 与另一域名的长期 Cookie
        clients.cookieJar.saveFromResponse(
            httpsNetease,
            listOf(
                Cookie.Builder()
                    .name("MUSIC_U")
                    .value("short-lived")
                    .domain("music.163.com")
                    .path("/")
                    .expiresAt(nowMs + 5_000L)
                    .secure()
                    .httpOnly()
                    .build(),
                Cookie.Builder()
                    .name("__csrf")
                    .value("long-lived")
                    .domain("music.163.com")
                    .path("/")
                    .expiresAt(nowMs + 60_000L)
                    .secure()
                    .httpOnly()
                    .build(),
            ),
        )
        clients.cookieJar.saveFromResponse(
            httpsOther,
            listOf(
                Cookie.Builder()
                    .name("sid")
                    .value("jf-1")
                    .domain("jellyfin.example.com")
                    .path("/")
                    .expiresAt(nowMs + 60_000L)
                    .secure()
                    .httpOnly()
                    .build(),
            ),
        )

        nowMs += 10_000L
        assertNull(clients.neteaseCookieValue("MUSIC_U"))
        assertEquals("long-lived", clients.neteaseCookieValue("__csrf"))

        // 按域名清除只清目标域，保留其他媒体服务器会话
        clients.cookieJar.clear("music.163.com")
        assertNull(clients.neteaseCookieValue("__csrf"))
        assertEquals("jf-1", clients.cookieValue(httpsOther, "sid"))

        // 清空全部
        clients.cookieJar.clear(null)
        assertNull(clients.cookieValue(httpsOther, "sid"))
    }

    @Test
    fun prefersMoreSpecificPathWhenLookingUpCookieMap() {
        val prefs = InMemorySharedPreferences()
        val clients = SplayerHttpClients.create(prefs, testCodec) { nowMs }
        val apiUrl = "https://music.163.com/eapi/song/enhance/player/url/v1".toHttpUrl()

        clients.cookieJar.saveFromResponse(
            apiUrl,
            listOf(
                Cookie.Builder()
                    .name("__csrf")
                    .value("root-csrf")
                    .domain("music.163.com")
                    .path("/")
                    .secure()
                    .httpOnly()
                    .build(),
                Cookie.Builder()
                    .name("__csrf")
                    .value("eapi-csrf")
                    .domain("music.163.com")
                    .path("/eapi")
                    .secure()
                    .httpOnly()
                    .build(),
            ),
        )

        assertEquals("eapi-csrf", clients.cookieValue(apiUrl, "__csrf"))
        assertEquals("root-csrf", clients.neteaseCookieValue("__csrf"))
    }

    @Test
    fun isolatesAnonymousClientWithNoCookiesWhileSharingConnectionPool() {
        val prefs = InMemorySharedPreferences()
        val clients = SplayerHttpClients.create(prefs, testCodec) { nowMs }
        val neteaseUrl = "https://music.163.com/".toHttpUrl()

        clients.cookieJar.saveFromResponse(
            neteaseUrl,
            NativeCookiePolicy.parseScopedCookies(neteaseUrl, "MUSIC_U=secret-user"),
        )

        assertSame(clients.cookieJar, clients.cookieClient.cookieJar)
        assertSame(CookieJar.NO_COOKIES, clients.anonymousClient.cookieJar)
        assertSame(clients.cookieClient.connectionPool, clients.anonymousClient.connectionPool)
        assertTrue(clients.anonymousClient.cookieJar.loadForRequest(neteaseUrl).isEmpty())

        // 匿名客户端收到的 Set-Cookie 绝不能污染共享持久化 Cookie 仓库
        clients.anonymousClient.cookieJar.saveFromResponse(
            neteaseUrl,
            NativeCookiePolicy.parseScopedCookies(neteaseUrl, "MUSIC_U=polluted; EVIL=1"),
        )
        assertEquals("secret-user", clients.neteaseCookieValue("MUSIC_U"))
        assertNull(clients.neteaseCookieValue("EVIL"))
    }
}

/** 仅用于 JVM 单元测试的内存版 SharedPreferences 实现 */
internal class InMemorySharedPreferences : SharedPreferences {
    private val data = LinkedHashMap<String, Any?>()

    override fun getAll(): MutableMap<String, *> = LinkedHashMap(data)
    override fun getString(key: String?, defValue: String?): String? =
        (data[key] as? String) ?: defValue

    @Suppress("UNCHECKED_CAST")
    override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
        (data[key] as? MutableSet<String>) ?: defValues

    override fun getInt(key: String?, defValue: Int): Int = (data[key] as? Int) ?: defValue
    override fun getLong(key: String?, defValue: Long): Long = (data[key] as? Long) ?: defValue
    override fun getFloat(key: String?, defValue: Float): Float = (data[key] as? Float) ?: defValue
    override fun getBoolean(key: String?, defValue: Boolean): Boolean =
        (data[key] as? Boolean) ?: defValue

    override fun contains(key: String?): Boolean = data.containsKey(key)

    override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
        private val pending = LinkedHashMap<String, Any?>()
        private val removed = HashSet<String>()
        private var clearAll = false

        override fun putString(key: String?, value: String?): SharedPreferences.Editor {
            if (key != null) {
                pending[key] = value
                removed.remove(key)
            }
            return this
        }

        override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor {
            if (key != null) {
                pending[key] = values?.let { HashSet(it) }
                removed.remove(key)
            }
            return this
        }

        override fun putInt(key: String?, value: Int): SharedPreferences.Editor {
            if (key != null) pending[key] = value
            return this
        }

        override fun putLong(key: String?, value: Long): SharedPreferences.Editor {
            if (key != null) pending[key] = value
            return this
        }

        override fun putFloat(key: String?, value: Float): SharedPreferences.Editor {
            if (key != null) pending[key] = value
            return this
        }

        override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor {
            if (key != null) pending[key] = value
            return this
        }

        override fun remove(key: String?): SharedPreferences.Editor {
            if (key != null) {
                removed.add(key)
                pending.remove(key)
            }
            return this
        }

        override fun clear(): SharedPreferences.Editor {
            clearAll = true
            pending.clear()
            removed.clear()
            return this
        }

        override fun commit(): Boolean {
            apply()
            return true
        }

        override fun apply() {
            synchronized(data) {
                if (clearAll) data.clear()
                removed.forEach { data.remove(it) }
                pending.forEach { (k, v) ->
                    if (v == null) data.remove(k) else data[k] = v
                }
            }
        }
    }

    override fun registerOnSharedPreferenceChangeListener(
        listener: SharedPreferences.OnSharedPreferenceChangeListener?,
    ) = Unit

    override fun unregisterOnSharedPreferenceChangeListener(
        listener: SharedPreferences.OnSharedPreferenceChangeListener?,
    ) = Unit
}
