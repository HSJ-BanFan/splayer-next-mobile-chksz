package com.splayer.next.plugins

/**
 * 判断是否属于网易云凭据作用域，其他 163.com 服务保持独立
 * @param host - URL 主机或 Cookie 域
 * @returns 属于 music.163.com 及其子域时为 true
 */
internal fun isNeteaseHost(host: String): Boolean {
    val normalized = host.removePrefix(".").lowercase()
    return normalized == "music.163.com" || normalized.endsWith(".music.163.com")
}
