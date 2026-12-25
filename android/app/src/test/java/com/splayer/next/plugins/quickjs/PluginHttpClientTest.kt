package com.splayer.next.plugins.quickjs

import com.sun.net.httpserver.HttpServer
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicReference

/**
 * [PluginHttpClient] 匿名隔离、体积上限、重定向再校验与 DNS 防重绑定测试
 */
class PluginHttpClientTest {
    private lateinit var server: HttpServer
    private var port: Int = 0
    private val lastReceivedCookie = AtomicReference<String?>(null)
    private val lastReceivedAuth = AtomicReference<String?>(null)

    @Before
    fun setUp() {
        lastReceivedCookie.set(null)
        lastReceivedAuth.set(null)
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        port = server.address.port

        server.createContext("/ok") { exchange ->
            lastReceivedCookie.set(exchange.requestHeaders.getFirst("Cookie"))
            lastReceivedAuth.set(exchange.requestHeaders.getFirst("Authorization"))
            val body = """{"ok":true}""".toByteArray(Charsets.UTF_8)
            exchange.responseHeaders.add("Content-Type", "application/json")
            exchange.responseHeaders.add("Set-Cookie", "MUSIC_U=host_leak; HttpOnly")
            exchange.responseHeaders.add("Set-Cookie2", "SID=secret")
            exchange.sendResponseHeaders(200, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        server.createContext("/big-probe") { exchange ->
            val body = ByteArray(8192) { 0x41 }
            exchange.sendResponseHeaders(200, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        server.createContext("/redirect-ok") { exchange ->
            exchange.responseHeaders.add("Location", "http://127.0.0.1:$port/ok")
            exchange.sendResponseHeaders(302, -1)
            exchange.close()
        }
        server.createContext("/redirect-private") { exchange ->
            exchange.responseHeaders.add("Location", "http://10.0.0.1/secret")
            exchange.sendResponseHeaders(302, -1)
            exchange.close()
        }
        server.createContext("/slow") { exchange ->
            try {
                Thread.sleep(2_000L)
                val body = "late".toByteArray()
                exchange.sendResponseHeaders(200, body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            } catch (_: Exception) {
                exchange.close()
            }
        }
        server.start()
    }

    @After
    fun tearDown() {
        server.stop(0)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsCookieEnabledOkHttpClient() {
        val cookieJar = object : CookieJar {
            override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = Unit
            override fun loadForRequest(url: HttpUrl): List<Cookie> = emptyList()
        }
        val badClient = OkHttpClient.Builder().cookieJar(cookieJar).build()
        PluginHttpClient(baseAnonymousClient = badClient)
    }

    @Test
    fun stripsSetCookieAndNeverSendsOrPersistsCookies() {
        val base = OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES).build()
        val http = PluginHttpClient(
            baseAnonymousClient = base,
            dns = Dns.SYSTEM,
            requestUrlValidator = { it.toHttpUrl() },
            redirectValidator = { _, _ -> },
        )

        val first = http.execute(PluginHttpRequest(url = "http://127.0.0.1:$port/ok"))
        assertEquals(200, first.status)
        assertEquals("""{"ok":true}""", first.bodyText)
        assertNull("响应头必须剥离 Set-Cookie", first.headers["Set-Cookie"])
        assertNull("响应头必须剥离 Set-Cookie2", first.headers["Set-Cookie2"])
        assertEquals("application/json", first.headers["Content-type"] ?: first.headers["Content-Type"])
        assertNull(lastReceivedCookie.get())

        // 第二次请求仍不得携带上次 Set-Cookie
        http.execute(PluginHttpRequest(url = "http://127.0.0.1:$port/ok"))
        assertNull("anonymousClient 不得持久化 Cookie", lastReceivedCookie.get())
    }

    @Test
    fun enforces4KbRangeProbeHeaderAndBodyLimitsAnd8MbResponseLimit() {
        val base = OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES).build()
        val http = PluginHttpClient(
            baseAnonymousClient = base,
            budget = PluginSandboxBudget(
                maxResponseBytes = 8L * 1024L * 1024L,
                rangeProbeMaxBytes = 4096L,
                maxRequestHeaderBytes = 4096L,
                maxRequestBodyBytes = 4096L,
            ),
            dns = Dns.SYSTEM,
            requestUrlValidator = { it.toHttpUrl() },
            redirectValidator = { _, _ -> },
        )

        // Range 探测响应 8KB > 4KB 上限 -> RESPONSE_TOO_LARGE
        expectFailure(PluginSandboxFailureReason.RESPONSE_TOO_LARGE) {
            http.execute(
                PluginHttpRequest(
                    url = "http://127.0.0.1:$port/big-probe",
                    headers = mapOf("Range" to "bytes=0-3"),
                    responseType = "arraybuffer",
                ),
            )
        }

        // 请求头 > 4KB -> RESPONSE_TOO_LARGE
        expectFailure(PluginSandboxFailureReason.RESPONSE_TOO_LARGE) {
            http.execute(
                PluginHttpRequest(
                    url = "http://127.0.0.1:$port/ok",
                    headers = mapOf("X-Big" to "a".repeat(4200)),
                ),
            )
        }

        // 请求正文 > 4KB -> RESPONSE_TOO_LARGE
        expectFailure(PluginSandboxFailureReason.RESPONSE_TOO_LARGE) {
            http.execute(
                PluginHttpRequest(
                    url = "http://127.0.0.1:$port/ok",
                    method = "POST",
                    body = "b".repeat(4200),
                ),
            )
        }

        // 普通请求（无 Range）8KB <= 8MB -> 成功
        val ok = http.execute(
            PluginHttpRequest(
                url = "http://127.0.0.1:$port/big-probe",
                responseType = "arraybuffer",
            ),
        )
        assertEquals(8192, ok.bodyBytes.size)
    }

    @Test
    fun revalidatesRedirectTargetsAndBlocksPrivateDestination() {
        val base = OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES).build()
        val http = PluginHttpClient(
            baseAnonymousClient = base,
            dns = Dns.SYSTEM,
            requestUrlValidator = { it.toHttpUrl() },
            redirectValidator = { prev, next ->
                // 仅允许跳转到测试回环地址，私网 10.0.0.1 必须被阻断
                if (next.host != "127.0.0.1") {
                    PluginUrlPolicy.validateRedirectTarget(prev, next)
                }
            },
        )

        val ok = http.execute(PluginHttpRequest(url = "http://127.0.0.1:$port/redirect-ok"))
        assertEquals(200, ok.status)
        assertTrue(ok.finalUrl.endsWith("/ok"))

        expectFailure(PluginSandboxFailureReason.URL_NOT_ALLOWED) {
            http.execute(PluginHttpRequest(url = "http://127.0.0.1:$port/redirect-private"))
        }
    }

    @Test
    fun defaultStrictPolicyBlocksLoopbackAndDnsRebinding() {
        val base = OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES).build()
        val rebindDns = PluginSafeDns(
            Dns { listOf(InetAddress.getByName("127.0.0.1")) },
        )
        val strictHttp = PluginHttpClient(baseAnonymousClient = base, dns = rebindDns)

        expectFailure(PluginSandboxFailureReason.URL_NOT_ALLOWED) {
            strictHttp.execute(PluginHttpRequest(url = "http://127.0.0.1:$port/ok"))
        }
        expectFailure(PluginSandboxFailureReason.URL_NOT_ALLOWED) {
            strictHttp.execute(PluginHttpRequest(url = "https://rebind.example.com/api"))
        }
    }

    @Test
    fun clampsRequestTimeoutAndMapsSlowResponseToTimeout() {
        val base = OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES).build()
        val http = PluginHttpClient(
            baseAnonymousClient = base,
            dns = Dns.SYSTEM,
            requestUrlValidator = { it.toHttpUrl() },
            redirectValidator = { _, _ -> },
        )

        expectFailure(PluginSandboxFailureReason.TIMEOUT) {
            http.execute(
                PluginHttpRequest(
                    url = "http://127.0.0.1:$port/slow",
                    timeoutMs = 1_000L,
                ),
            )
        }
    }

    private fun expectFailure(expected: PluginSandboxFailureReason, block: () -> Unit) {
        try {
            block()
            fail("预期应失败: $expected")
        } catch (error: PluginSandboxException) {
            assertEquals(expected, error.reason)
        }
    }
}
