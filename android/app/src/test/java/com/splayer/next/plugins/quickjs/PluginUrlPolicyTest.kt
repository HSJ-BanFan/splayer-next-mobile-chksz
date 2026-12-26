package com.splayer.next.plugins.quickjs

import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.UnknownHostException

/**
 * [PluginUrlPolicy] 与 [PluginSafeDns] 安全边界单元测试
 *
 * 直接消费与 TS `urlPolicy.spec.ts` 共享的 `urlPolicyVectors.json`，确保跨语言判定完全一致
 */
class PluginUrlPolicyTest {

    private fun loadVectors(): JSONObject {
        val relPath = "src/platform/android/online/urlPolicyVectors.json"
        val repoRoot = System.getProperty("splayer.repoRoot")
        val file = if (!repoRoot.isNullOrBlank()) {
            File(repoRoot, relPath)
        } else {
            listOf(File("."), File(".."), File("../.."))
                .map { File(it, relPath) }
                .firstOrNull { it.isFile }
                ?: File(relPath)
        }
        assertTrue("未找到共享 golden vectors: ${file.absolutePath}", file.isFile)
        return JSONObject(file.readText(Charsets.UTF_8))
    }

    @Test
    fun matchesSharedGoldenMediaUrlVectors() {
        val vectors = loadVectors()
        val cases = vectors.getJSONArray("mediaUrlCases")
        for (i in 0 until cases.length()) {
            val item = cases.getJSONObject(i)
            val label = item.getString("label")
            val input = item.getString("input")
            val allowHttpUpgrade = item.getBoolean("allowHttpUpgrade")
            val expected = if (item.isNull("expected")) null else item.getString("expected")
            val actual = PluginUrlPolicy.normalizePluginMediaUrl(input, allowHttpUpgrade = allowHttpUpgrade)
            assertEquals("向量不一致: $label ($input)", expected, actual)
        }
    }

    @Test
    fun rejectsBlockedIpv4AndIpv6AndAllowsPublicHosts() {
        val vectors = loadVectors()
        val ipv4 = vectors.getJSONArray("blockedIpv4Hosts")
        for (i in 0 until ipv4.length()) {
            val host = ipv4.getString(i)
            assertNull("应拒绝 IPv4: $host", PluginUrlPolicy.normalizePluginMediaUrl("https://$host/a.mp3"))
            assertFalse("request 应拒绝 IPv4: $host", PluginUrlPolicy.isPublicHostname(host))
        }
        val ipv6 = vectors.getJSONArray("blockedIpv6Hosts")
        for (i in 0 until ipv6.length()) {
            val host = ipv6.getString(i)
            assertNull("应拒绝 IPv6: $host", PluginUrlPolicy.normalizePluginMediaUrl("https://$host/a.mp3"))
            assertFalse("request 应拒绝 IPv6: $host", PluginUrlPolicy.isPublicHostname(host))
        }
        val pub = vectors.getJSONArray("publicHosts")
        for (i in 0 until pub.length()) {
            val host = pub.getString(i)
            assertNotNull("应放行公网主机: $host", PluginUrlPolicy.normalizePluginMediaUrl("https://$host/a.mp3"))
            assertTrue("request 应放行公网主机: $host", PluginUrlPolicy.isPublicHostname(host))
        }
    }

    @Test
    fun rejectsShorthandOctalHexIpv4AndOverlongUrls() {
        for (host in listOf("0x7f000001", "0177.0.0.1", "2130706433", "10.1", "192.168.257")) {
            assertFalse("应拒绝变形 IPv4: $host", PluginUrlPolicy.isPublicHostname(host))
            assertUrlRejected { PluginUrlPolicy.validateRequestUrl("https://$host/api") }
        }
        assertNull(PluginUrlPolicy.normalizePluginMediaUrl("https://example.com/${"a".repeat(5000)}"))
        assertUrlRejected { PluginUrlPolicy.validateRequestUrl("https://example.com/${"a".repeat(5000)}") }
    }

    @Test
    fun validatesRequestUrlAndRedirectTargets() {
        assertEquals("http://cdn.example.com/api", PluginUrlPolicy.validateRequestUrl("http://cdn.example.com/api").toString())
        assertEquals("https://cdn.example.com/api", PluginUrlPolicy.validateRequestUrl("https://cdn.example.com/api").toString())

        assertUrlRejected { PluginUrlPolicy.validateRequestUrl("file:///etc/passwd") }
        assertUrlRejected { PluginUrlPolicy.validateRequestUrl("content://provider/item") }
        assertUrlRejected { PluginUrlPolicy.validateRequestUrl("https://user:pass@cdn.example.com/api") }
        assertUrlRejected { PluginUrlPolicy.validateRequestUrl("https://127.0.0.1/api") }
        assertUrlRejected { PluginUrlPolicy.validateRequestUrl("https://[::ffff:10.0.0.1]/api") }
        assertUrlRejected { PluginUrlPolicy.validateRequestUrl("https://[2001:db8::1]/api") }
        assertUrlRejected { PluginUrlPolicy.validateRequestUrl("https://[2001:0:4136::1]/api") }
        assertUrlRejected { PluginUrlPolicy.validateRequestUrl("https://[2002:7f00:1::]/api") }

        // HTTPS -> HTTP 降级拒绝
        assertUrlRejected {
            PluginUrlPolicy.validateRedirectTarget(
                "https://cdn.example.com/start".toHttpUrl(),
                "http://cdn.example.com/next".toHttpUrl(),
            )
        }
        // 重定向到内网拒绝
        assertUrlRejected {
            PluginUrlPolicy.validateRedirectTarget(
                "https://cdn.example.com/start".toHttpUrl(),
                "https://169.254.169.254/latest/meta-data".toHttpUrl(),
            )
        }
        // 公网 HTTPS -> 公网 HTTPS 放行
        PluginUrlPolicy.validateRedirectTarget(
            "https://cdn1.example.com/start".toHttpUrl(),
            "https://cdn2.example.com/next".toHttpUrl(),
        )
    }

    @Test
    fun safeDnsBlocksDnsRebindingToPrivateOrSpecialIps() {
        val mixedDns = Dns { listOf(InetAddress.getByName("8.8.8.8"), InetAddress.getByName("10.0.0.5")) }
        try {
            PluginSafeDns(mixedDns).lookup("rebind.example.com")
            fail("包含私网 IP 的 DNS 解析结果必须被拒绝")
        } catch (expected: UnknownHostException) {
            assertTrue(expected.message.orEmpty().contains("URL_NOT_ALLOWED"))
        }

        val teredoDns = Dns { listOf(InetAddress.getByName("2001:0:4136:e378:8000:63bf:3fff:fdd2")) }
        try {
            PluginSafeDns(teredoDns).lookup("teredo.example.com")
            fail("解析到 Teredo 地址必须被拒绝")
        } catch (_: UnknownHostException) {
        }

        val publicDns = Dns { listOf(InetAddress.getByName("8.8.8.8"), InetAddress.getByName("2001:4860:4860::8888")) }
        val result = PluginSafeDns(publicDns).lookup("public.example.com")
        assertEquals(2, result.size)
    }

    @Test
    fun stripsSetCookieResponseHeadersCaseInsensitively() {
        val sanitized = PluginUrlPolicy.sanitizeResponseHeaders(
            mapOf(
                "Content-Type" to "application/json",
                "Set-Cookie" to "MUSIC_U=secret; HttpOnly",
                "set-cookie2" to "SID=xyz",
                "X-Ok" to "1",
            ),
        )
        assertEquals(mapOf("Content-Type" to "application/json", "X-Ok" to "1"), sanitized)
    }

    @Test
    fun scriptFetchUrlDefaultsToHttpsOnly() {
        assertEquals(
            "https://raw.githubusercontent.com/a/b.js",
            PluginUrlPolicy.validateScriptFetchUrl("https://raw.githubusercontent.com/a/b.js").toString(),
        )
        assertUrlRejected { PluginUrlPolicy.validateScriptFetchUrl("http://cdn.example.com/a.js") }
        assertUrlRejected { PluginUrlPolicy.validateScriptFetchUrl("http://localhost:8080/a.js", allowLocalHttp = false) }
        assertEquals(
            "http://localhost:8080/a.js",
            PluginUrlPolicy.validateScriptFetchUrl("http://localhost:8080/a.js", allowLocalHttp = true).toString(),
        )
    }

    private fun assertUrlRejected(block: () -> Unit) {
        try {
            block()
            fail("预期应抛出 URL_NOT_ALLOWED")
        } catch (error: PluginSandboxException) {
            assertEquals(PluginSandboxFailureReason.URL_NOT_ALLOWED, error.reason)
        }
    }
}
