package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 旧平台基础域持久 Cookie 迁移策略单测
 */
class CookieScopeMigrationTest {
    private val mappings = mapOf("163.com" to "music.163.com")

    /**
     * 构造测试用持久 Cookie
     * @param name - Cookie 名
     * @param value - Cookie 值
     * @param domain - 作用域域名
     * @param path - 作用路径
     * @param hostOnly - 是否仅宿主域
     * @returns 持久 Cookie
     */
    private fun cookie(
        name: String,
        value: String = "v",
        domain: String,
        path: String = "/",
        hostOnly: Boolean = false,
    ): StoredCookie = StoredCookie(
        name = name,
        value = value,
        domain = domain,
        path = path,
        expiresAt = Long.MAX_VALUE,
        secure = true,
        httpOnly = true,
        hostOnly = hostOnly,
    )

    /** 旧 163.com 的非 host-only Cookie 迁到 music.163.com 并保留值 */
    @Test
    fun legacyDomainCookieMigratesToMusicDomain() {
        val result = CookieScopeMigration.migrate(listOf(cookie("MUSIC_U", domain = "163.com")), mappings)
        assertTrue(result.changed)
        assertEquals(1, result.cookies.size)
        assertEquals("music.163.com", result.cookies[0].domain)
        assertEquals("MUSIC_U", result.cookies[0].name)
        assertEquals("v", result.cookies[0].value)
        assertFalse(result.cookies[0].hostOnly)
    }

    /** 带前导点或大写字母的旧基础域同样迁移，路径保持不变 */
    @Test
    fun normalizedLegacyDomainMigratesAndKeepsPath() {
        val result = CookieScopeMigration.migrate(
            listOf(cookie("__csrf", domain = ".163.COM", path = "/weapi")),
            mappings,
        )
        assertTrue(result.changed)
        assertEquals(listOf("music.163.com"), result.cookies.map { it.domain })
        assertEquals(listOf("/weapi"), result.cookies.map { it.path })
    }

    /** host-only 的 163.com Cookie 不会发往 music.163.com，保持原样 */
    @Test
    fun hostOnlyLegacyCookieIsLeftUntouched() {
        val hostOnly = cookie("MUSIC_U", domain = "163.com", hostOnly = true)
        val result = CookieScopeMigration.migrate(listOf(hostOnly), mappings)
        assertFalse(result.changed)
        assertEquals(listOf(hostOnly), result.cookies)
    }

    /** 仅精确命中旧基础域的 Cookie 迁移，其他 163.com 业务域和当前域保持不变 */
    @Test
    fun otherDomainsAreNotTouched() {
        val cookies = listOf(
            cookie("a", domain = "music.163.com"),
            cookie("b", domain = "y.music.163.com"),
            cookie("c", domain = "www.163.com"),
            cookie("d", domain = "example.com"),
        )
        val result = CookieScopeMigration.migrate(cookies, mappings)
        assertFalse(result.changed)
        assertEquals(cookies, result.cookies)
    }

    /** 当前域已有同名同路径 Cookie 时保留当前域版本，旧域副本丢弃，与输入顺序无关 */
    @Test
    fun currentDomainCookieWinsOverLegacyCopyRegardlessOfOrder() {
        val current = cookie("MUSIC_U", value = "new", domain = "music.163.com")
        val legacy = cookie("MUSIC_U", value = "old", domain = "163.com")
        val inputs = listOf(listOf(legacy, current), listOf(current, legacy), listOf(legacy, current, legacy))
        inputs.forEach { input ->
            val result = CookieScopeMigration.migrate(input, mappings)
            assertTrue(result.changed)
            assertEquals(listOf("new"), result.cookies.map { it.value })
            assertEquals(listOf("music.163.com"), result.cookies.map { it.domain })
        }
    }

    /** 不同路径的同名 Cookie 互不覆盖，旧域条目迁移后与新域条目同时保留 */
    @Test
    fun sameNameDifferentPathIsKept() {
        val current = cookie("NMTID", value = "root", domain = "music.163.com", path = "/")
        val legacy = cookie("NMTID", value = "legacy", domain = "163.com", path = "/weapi")
        val result = CookieScopeMigration.migrate(listOf(legacy, current), mappings)
        assertTrue(result.changed)
        assertEquals(setOf("/", "/weapi"), result.cookies.map { it.path }.toSet())
        assertEquals(setOf("music.163.com"), result.cookies.map { it.domain }.toSet())
    }

    /** 同域同名同路径的旧条目只保留一条 */
    @Test
    fun duplicateLegacyEntriesCollapse() {
        val first = cookie("MUSIC_U", value = "first", domain = "163.com")
        val second = cookie("MUSIC_U", value = "second", domain = ".163.com")
        val result = CookieScopeMigration.migrate(listOf(first, second), mappings)
        assertTrue(result.changed)
        assertEquals(1, result.cookies.size)
        assertEquals("music.163.com", result.cookies[0].domain)
    }

    /** 没有迁移映射时原样返回 */
    @Test
    fun emptyMappingsLeaveCookiesUntouched() {
        val cookies = listOf(cookie("MUSIC_U", domain = "163.com"))
        val result = CookieScopeMigration.migrate(cookies, emptyMap())
        assertFalse(result.changed)
        assertEquals(cookies, result.cookies)
    }
}
