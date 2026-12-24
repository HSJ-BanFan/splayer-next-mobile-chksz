package com.splayer.next.plugins

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 原生 Cookie 解析策略的单元测试
 *
 * 覆盖 Secure/HttpOnly 强制、非法项过滤、作用域规整与 HTTPS 限制
 */
class NativeCookiePolicyTest {
    /**
     * 解析出的 Cookie 必须强制 Secure、HttpOnly 并绑定到统一作用域
     */
    @Test
    fun forcesSecureFlagsAndScope() {
        val url = "https://music.163.com/".toHttpUrl()
        val cookies = NativeCookiePolicy.parseScopedCookies(
            url,
            "MUSIC_U=token-1; __csrf=abc=def",
        )
        assertEquals(2, cookies.size)
        val music = cookies[0]
        assertEquals("MUSIC_U", music.name)
        assertEquals("token-1", music.value)
        assertEquals("music.163.com", music.domain)
        assertEquals("/", music.path)
        assertTrue(music.secure)
        assertTrue(music.httpOnly)
        val csrf = cookies[1]
        assertEquals("__csrf", csrf.name)
        assertEquals("abc=def", csrf.value)
        assertTrue(csrf.secure)
        assertTrue(csrf.httpOnly)
    }

    /**
     * 空项、缺等号、空名与空值都应跳过
     */
    @Test
    fun skipsMalformedItems() {
        val url = "https://music.163.com/".toHttpUrl()
        val cookies = NativeCookiePolicy.parseScopedCookies(url, "; =v; noeq; a=; valid=1 ; ;")
        assertEquals(listOf("valid"), cookies.map { it.name })
        assertEquals(listOf("1"), cookies.map { it.value })
    }

    /**
     * 明文地址不允许写入 Cookie
     */
    @Test
    fun rejectsCleartextScope() {
        val url = "http://music.163.com/".toHttpUrl()
        assertThrows(IllegalArgumentException::class.java) {
            NativeCookiePolicy.parseScopedCookies(url, "MUSIC_U=token")
        }
    }

    /**
     * 作用域域名应去掉前导点并小写化
     */
    @Test
    fun normalizesDomainScope() {
        val url = "https://music.163.com/".toHttpUrl()
        val cookies = NativeCookiePolicy.parseScopedCookies(url, "MUSIC_U=token", ".Music.163.COM")
        assertEquals(1, cookies.size)
        assertEquals("music.163.com", cookies[0].domain)
        assertFalse(cookies[0].domain.startsWith("."))
    }

    /**
     * 非法作用域域名应直接拒绝
     */
    @Test
    fun rejectsInvalidDomainScope() {
        val url = "https://music.163.com/".toHttpUrl()
        listOf("", "  ", "bad/domain", "bad:domain", ".", "bad domain").forEach { domain ->
            assertThrows(IllegalArgumentException::class.java) {
                NativeCookiePolicy.parseScopedCookies(url, "MUSIC_U=token", domain)
            }
        }
    }
}
