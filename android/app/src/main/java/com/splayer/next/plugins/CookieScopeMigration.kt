package com.splayer.next.plugins

/**
 * 旧版平台基础域持久 Cookie 的作用域迁移
 *
 * 平台登录持久罐历史上挂在更宽的基础域上，基础域收窄后旧域 cookie 仍会随请求发送，
 * 但按新域读取或登出都匹配不到，因此读取时先把旧域条目迁到当前基础域
 */
internal object CookieScopeMigration {
    /**
     * 迁移结果
     * @param cookies - 迁移后的 Cookie 列表
     * @param changed - 是否有条目被迁移或丢弃
     */
    data class Migrated(val cookies: List<StoredCookie>, val changed: Boolean)

    /**
     * 把旧基础域的非 host-only Cookie 迁移到当前基础域
     *
     * 同名同路径且当前域已有 Cookie 时保留当前域版本，丢弃旧域副本
     * @param cookies - 持久罐中解析出的 Cookie
     * @param mappings - 旧基础域到当前基础域的映射，键值均为小写
     * @returns 迁移后的列表及是否发生变更
     */
    fun migrate(cookies: List<StoredCookie>, mappings: Map<String, String>): Migrated {
        if (mappings.isEmpty()) return Migrated(cookies, false)
        val occupied = HashSet<Triple<String, String, String>>()
        for (cookie in cookies) {
            if (targetDomain(cookie, mappings) == null) {
                occupied.add(key(cookie.name, normalizeDomain(cookie.domain), cookie.path))
            }
        }
        var changed = false
        val migrated = ArrayList<StoredCookie>(cookies.size)
        for (cookie in cookies) {
            val target = targetDomain(cookie, mappings)
            if (target == null) {
                migrated.add(cookie)
                continue
            }
            changed = true
            if (occupied.add(key(cookie.name, target, cookie.path))) {
                migrated.add(cookie.copy(domain = target))
            }
        }
        return Migrated(migrated, changed)
    }

    /**
     * 取旧基础域 Cookie 迁移后的目标域
     * @param cookie - 持久罐中的 Cookie
     * @param mappings - 旧基础域到当前基础域的映射
     * @returns 目标基础域；无需迁移时为 null
     */
    private fun targetDomain(cookie: StoredCookie, mappings: Map<String, String>): String? {
        if (cookie.hostOnly) return null
        return mappings[normalizeDomain(cookie.domain)]
    }

    /**
     * 规整 Cookie 作用域域名
     * @param domain - Cookie 存储的域名
     * @returns 去掉前导点并转为小写的域名
     */
    private fun normalizeDomain(domain: String): String = domain.removePrefix(".").lowercase()

    /**
     * 构造 Cookie 去重键
     * @param name - Cookie 名
     * @param domain - 已规整的作用域域名
     * @param path - Cookie 路径
     * @returns 用于判断同名同域同路径的键
     */
    private fun key(name: String, domain: String, path: String): Triple<String, String, String> =
        Triple(name, domain, path)
}
