package com.splayer.next.plugins

import okhttp3.HttpUrl
import okhttp3.Interceptor
import java.io.IOException

/**
 * 原生 HTTP 传输安全策略
 *
 * 渲染层只校验初始地址，跟随重定向时仍由原生层兜底：
 * 禁止 HTTPS 降级、禁止携带用户信息、禁止跳转到本机或内网地址
 */
object HttpTransferPolicy {
    /**
     * 判断一次重定向目标是否安全
     * @param initial - 调用方传入的初始地址
     * @param target - 实际即将发出的请求地址（可能是重定向后的地址）
     * @returns 拒绝原因，允许时为 null
     */
    fun rejectReason(initial: HttpUrl, target: HttpUrl): String? {
        if (target.scheme != "http" && target.scheme != "https") return "仅允许 http/https 请求"
        if (initial.isHttps && !target.isHttps) return "禁止从 HTTPS 降级到明文 HTTP"
        if (target.username.isNotEmpty() || target.password.isNotEmpty()) return "地址不允许携带用户信息"
        if (target.host.isBlank() || target.host.any { it.isWhitespace() || it.isISOControl() }) {
            return "地址主机非法"
        }
        if (!target.host.equals(initial.host, ignoreCase = true) && isPrivateOrLocalHost(target.host)) {
            return "禁止重定向到本机或内网地址：${target.host}"
        }
        return null
    }

    /**
     * 构造逐跳校验的网络拦截器
     * @param initial - 调用方传入的初始地址
     * @returns OkHttp 网络拦截器，发现不安全跳转时抛出 IOException
     */
    fun interceptor(initial: HttpUrl): Interceptor = Interceptor { chain ->
        val request = chain.request()
        val reason = rejectReason(initial, request.url)
        if (reason != null) throw IOException(reason)
        chain.proceed(request)
    }

    /**
     * 判断主机是否为字面量形式的回环或内网地址
     *
     * 不做 DNS 解析，仅识别 IP 字面量与 localhost，避免解析被劫持或额外阻塞
     * @param rawHost - 地址中的主机名
     * @returns 属于本机或内网地址时为 true
     */
    fun isPrivateOrLocalHost(rawHost: String): Boolean {
        val host = rawHost.trim().trimEnd('.').lowercase()
        if (host.isEmpty()) return false
        if (host == "localhost" || host.endsWith(".localhost")) return true
        if (host.contains(':')) return isPrivateIpv6(host)
        val parts = host.split('.')
        if (parts.size != 4) return false
        val octets = parts.map { it.toIntOrNull()?.takeIf { value -> value in 0..255 } ?: return false }
        val (first, second) = octets
        return when {
            first == 0 -> true
            first == 10 -> true
            first == 127 -> true
            first == 169 && second == 254 -> true
            first == 172 && second in 16..31 -> true
            first == 192 && second == 168 -> true
            first == 100 && second in 64..127 -> true
            else -> false
        }
    }

    /**
     * 判断 IPv6 字面量是否属于回环、链路本地或唯一本地地址
     * @param host - 已小写化的 IPv6 主机名
     * @returns 属于本机或内网地址时为 true
     */
    private fun isPrivateIpv6(host: String): Boolean {
        if (host == "::1" || host == "::" || host == "0:0:0:0:0:0:0:1") return true
        val mapped = host.removePrefix("::ffff:")
        if (mapped != host) return isPrivateOrLocalHost(mapped)
        return host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")
    }
}
