package com.splayer.next.plugins

import okhttp3.Cookie
import okhttp3.HttpUrl

/**
 * 原生侧 Cookie 解析策略
 *
 * 无论 Cookie 来自网页登录、手动粘贴还是渲染层写入，统一强制 Secure 与 HttpOnly，
 * 并拒绝为明文地址写入登录凭据
 */
object NativeCookiePolicy {
    /**
     * 把分号分隔的 cookie 串解析为绑定到指定域的 Cookie
     * @param url - 作用域地址，必须是 HTTPS
     * @param cookie - `a=1; b=2` 形式的 cookie 串
     * @param domain - Cookie 作用域域名，默认取地址主机
     * @returns 解析出的 Cookie 列表，没有可用名值对时为空
     */
    fun parseScopedCookies(url: HttpUrl, cookie: String, domain: String = url.host): List<Cookie> {
        require(url.isHttps) { "仅支持通过 HTTPS 写入 Cookie" }
        val scope = normalizeDomain(domain)
        require(scope != null) { "Cookie 作用域不合法" }
        return cookie.split(';')
            .mapNotNull { item -> item.trim().takeIf { it.isNotEmpty() } }
            .mapNotNull { pair ->
                val separator = pair.indexOf('=')
                if (separator <= 0) return@mapNotNull null
                val name = pair.substring(0, separator).trim()
                val value = pair.substring(separator + 1).trim()
                if (name.isEmpty() || value.isEmpty()) return@mapNotNull null
                Cookie.Builder()
                    .name(name)
                    .value(value)
                    .domain(scope)
                    .path("/")
                    .secure()
                    .httpOnly()
                    .build()
            }
    }

    /**
     * 校验并规整 Cookie 作用域域名
     * @param raw - 原始域名
     * @returns 规范化后的域名，非法时为 null
     */
    private fun normalizeDomain(raw: String): String? {
        val domain = raw.trim().trimStart('.').lowercase()
        if (domain.isEmpty()) return null
        if (domain.any { it.isWhitespace() || it.isISOControl() }) return null
        if (domain.contains('/') || domain.contains(':')) return null
        return domain
    }
}
