package com.splayer.next.plugins

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 原生 HTTP 传输策略的单元测试
 *
 * 覆盖重定向校验的拒绝原因与本机/内网地址判定，不发起真实网络请求
 */
class HttpTransferPolicyTest {
    /**
     * 同域 HTTPS 跳转应放行
     */
    @Test
    fun allowsSameHostHttpsRedirect() {
        val reason = HttpTransferPolicy.rejectReason(
            url("https://music.163.com/a"),
            url("https://music.163.com/b?x=1"),
        )
        assertNull(reason)
    }

    /**
     * HTTPS 降级到 HTTP 必须拒绝
     */
    @Test
    fun rejectsHttpsDowngrade() {
        val reason = HttpTransferPolicy.rejectReason(
            url("https://example.com/a"),
            url("http://example.com/a"),
        )
        assertNotNull(reason)
        assertTrue(reason!!.contains("降级"))
    }

    /**
     * HTTP 升级到 HTTPS 属于安全方向，应放行
     */
    @Test
    fun allowsHttpUpgrade() {
        val reason = HttpTransferPolicy.rejectReason(
            url("http://example.com/a"),
            url("https://example.com/a"),
        )
        assertNull(reason)
    }

    /**
     * 公网域名之间互相跳转应放行
     */
    @Test
    fun allowsPublicCrossHostRedirect() {
        val reason = HttpTransferPolicy.rejectReason(
            url("https://example.com/a"),
            url("https://cdn.example.net/b"),
        )
        assertNull(reason)
    }

    /**
     * 从公网跳转到本机或内网地址必须拒绝
     */
    @Test
    fun rejectsCrossHostRedirectIntoPrivateNetwork() {
        val targets = listOf(
            "http://127.0.0.1/x",
            "http://localhost:8080/x",
            "http://10.0.0.8/x",
            "http://169.254.169.254/latest",
            "http://192.168.1.1/x",
            "https://[::1]/x",
        )
        targets.forEach { target ->
            val reason = HttpTransferPolicy.rejectReason(
                url("http://example.com/start"),
                url(target),
            )
            assertNotNull("应拒绝跳转到 $target", reason)
            assertTrue(reason!!.contains("内网"))
        }
    }

    /**
     * 初始地址本身就是内网时，同主机跳转仍允许
     */
    @Test
    fun allowsSamePrivateHostRedirect() {
        val reason = HttpTransferPolicy.rejectReason(
            url("http://10.0.2.2:8080/a"),
            url("http://10.0.2.2:8080/b"),
        )
        assertNull(reason)
    }

    /**
     * 携带用户信息的地址必须拒绝
     */
    @Test
    fun rejectsUserInfo() {
        val reason = HttpTransferPolicy.rejectReason(
            url("https://example.com/a"),
            url("https://user:secret@example.com/a"),
        )
        assertNotNull(reason)
        assertTrue(reason!!.contains("用户信息"))
    }

    /**
     * 本机与内网字面量识别应覆盖回环、私网段与 IPv6
     */
    @Test
    fun recognizesPrivateAndLocalHosts() {
        val privateHosts = listOf(
            "localhost",
            "music.localhost",
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.10",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.255",
            "0.0.0.0",
            "::1",
            "fe80::1",
            "fd00::1",
            "::ffff:127.0.0.1",
        )
        privateHosts.forEach { host ->
            assertTrue("应识别为内网：$host", HttpTransferPolicy.isPrivateOrLocalHost(host))
        }
        val publicHosts = listOf(
            "example.com",
            "8.8.8.8",
            "172.32.0.1",
            "100.128.0.1",
            "127.0.0.1.example.com",
            "::ffff:8.8.8.8",
            "2001:4860:4860::8888",
        )
        publicHosts.forEach { host ->
            assertFalse("不应识别为内网：$host", HttpTransferPolicy.isPrivateOrLocalHost(host))
        }
    }

    /**
     * 构造测试用地址
     * @param raw - 地址文本
     * @returns 解析后的地址
     */
    private fun url(raw: String): HttpUrl = raw.toHttpUrl()
}
