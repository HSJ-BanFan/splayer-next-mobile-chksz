package com.splayer.next.plugins.quickjs

import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.UnknownHostException

/**
 * 原生插件沙箱 URL 与 SSRF 安全策略
 *
 * 与渲染层 `src/platform/android/online/urlPolicy.ts` 及 `src/platform/android/plugin-host/net.ts` 保持语义一致：
 * - 媒体直链仅允许无凭据的公网 HTTPS 地址（可选显式将公网 `http://` 升级为 `https://`）
 * - 插件出站请求仅允许 `http` / `https`，禁止凭据、回环、私网、链路本地、组播、保留/文档段、
 *   IPv4 映射 IPv6、Teredo、6to4 与单标签/内网后缀主机名
 * - 配合 [PluginSafeDns] 在真正建连前核验解析出的全部 IP，防止 DNS 重绑定进入私网
 * - 剥离响应头中的 `Set-Cookie` / `Set-Cookie2`，杜绝凭据回传
 */
internal object PluginUrlPolicy {
    /** 媒体地址与请求地址最大长度，防止超长输入进入解析与日志 */
    const val MAX_URL_LENGTH = 4096

    /** 允许的本地回环字面量，仅在显式允许本地脚本调试时放行 */
    private val LOCAL_HTTP_HOSTS = setOf("localhost", "127.0.0.1", "::1")

    /** 禁止回传给插件的凭据响应头（小写比较） */
    private val CREDENTIAL_RESPONSE_HEADERS = setOf("set-cookie", "set-cookie2")

    /** 本地单标签与内网保留后缀 */
    private val PRIVATE_HOST_SUFFIXES = listOf(
        ".localhost",
        ".local",
        ".localdomain",
        ".internal",
        ".lan",
        ".home.arpa",
    )

    /** IPv4 内网、回环、链路本地、组播与保留地址段（无符号 32 位闭区间） */
    private val BLOCKED_IPV4_RANGES: List<LongRange> = listOf(
        0x00000000L..0x00FFFFFFL, // 0.0.0.0/8 本网络
        0x0A000000L..0x0AFFFFFFL, // 10.0.0.0/8 私网
        0x64400000L..0x647FFFFFL, // 100.64.0.0/10 CGNAT
        0x7F000000L..0x7FFFFFFFL, // 127.0.0.0/8 回环
        0xA9FE0000L..0xA9FEFFFFL, // 169.254.0.0/16 链路本地
        0xAC100000L..0xAC1FFFFFL, // 172.16.0.0/12 私网
        0xC0000000L..0xC00000FFL, // 192.0.0.0/24 IETF 协议保留
        0xC0000200L..0xC00002FFL, // 192.0.2.0/24 TEST-NET-1 文档段
        0xC0586300L..0xC05863FFL, // 192.88.99.0/24 6to4 中继保留
        0xC0A80000L..0xC0A8FFFFL, // 192.168.0.0/16 私网
        0xC6120000L..0xC613FFFFL, // 198.18.0.0/15 基准测试
        0xC6336400L..0xC63364FFL, // 198.51.100.0/24 TEST-NET-2 文档段
        0xCB007100L..0xCB0071FFL, // 203.0.113.0/24 TEST-NET-3 文档段
        0xE0000000L..0xEFFFFFFFL, // 224.0.0.0/4 组播
        0xF0000000L..0xFFFFFFFFL, // 240.0.0.0/4 保留与广播
    )

    /** `http://` 严格前缀检查，拒绝 `http:/example.com` 等畸形写法 */
    private val STRICT_HTTP_PREFIX = Regex("^http://", RegexOption.IGNORE_CASE)

    /** `https://` 严格前缀检查 */
    private val STRICT_HTTPS_PREFIX = Regex("^https://", RegexOption.IGNORE_CASE)

    /**
     * 剥离响应头中的 `Set-Cookie` / `Set-Cookie2`
     * @param headers - 原始响应头键值表
     * @returns 已剔除凭据下发字段的新映射
     */
    fun sanitizeResponseHeaders(headers: Map<String, String>): Map<String, String> =
        headers.filterKeys { it.lowercase() !in CREDENTIAL_RESPONSE_HEADERS }

    /**
     * 校验并归一化插件返回的媒体直链（对齐 TS `normalizePluginMediaUrl`）
     * @param value - 插件返回的原始地址
     * @param allowHttpUpgrade - 为 true 时仅把合法 `http://` 升级为 `https://` 再做完整公网校验
     * @returns 归一化后的公网 HTTPS 地址，非法时返回 null
     */
    fun normalizePluginMediaUrl(value: String?, allowHttpUpgrade: Boolean = false): String? {
        if (value == null) return null
        val raw = value.trim()
        if (raw.isEmpty() || raw.length > MAX_URL_LENGTH) return null
        val candidate = when {
            STRICT_HTTPS_PREFIX.containsMatchIn(raw) -> raw
            allowHttpUpgrade && STRICT_HTTP_PREFIX.containsMatchIn(raw) ->
                "https://${raw.substring("http://".length)}"
            else -> return null
        }
        val parsed = candidate.toHttpUrlOrNull() ?: return null
        if (!parsed.isHttps) return null
        if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return null
        if (!isPublicHostname(parsed.host)) return null
        return parsed.toString()
    }

    /**
     * 校验插件出站请求地址（支持 `http://` / `https://`，强制拒绝内网、回环与凭据）
     * @param raw - 原始请求地址
     * @returns 通过校验的 [HttpUrl]
     * @throws PluginSandboxException 地址非法或命中 SSRF 边界时抛出 [PluginSandboxFailureReason.URL_NOT_ALLOWED]
     */
    fun validateRequestUrl(raw: String?): HttpUrl {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed.length > MAX_URL_LENGTH) {
            throw urlNotAllowed("URL 为空或超过 $MAX_URL_LENGTH 字符上限")
        }
        if (!STRICT_HTTP_PREFIX.containsMatchIn(trimmed) &&
            !STRICT_HTTPS_PREFIX.containsMatchIn(trimmed)
        ) {
            throw urlNotAllowed("仅允许 http:// 或 https:// 协议")
        }
        val parsed = trimmed.toHttpUrlOrNull()
            ?: throw urlNotAllowed("非法 URL: ${trimmed.take(120)}")
        return validateRequestHttpUrl(parsed)
    }

    /**
     * 校验已解析的插件请求 [HttpUrl]（用于初始请求与重定向每一跳复核）
     * @param url - 已解析的 URL
     * @returns 原 URL
     * @throws PluginSandboxException 命中禁止条件时抛出 [PluginSandboxFailureReason.URL_NOT_ALLOWED]
     */
    fun validateRequestHttpUrl(url: HttpUrl): HttpUrl {
        if (url.scheme != "http" && url.scheme != "https") {
            throw urlNotAllowed("不支持的协议: ${url.scheme}")
        }
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) {
            throw urlNotAllowed("禁止在 URL 中携带凭据")
        }
        if (!isPublicHostname(url.host)) {
            throw urlNotAllowed("禁止访问非公网主机: ${url.host}")
        }
        return url
    }

    /**
     * 校验插件脚本拉取地址（对齐 `net.ts` 的 `assertAllowedUrl`）
     * @param raw - 脚本或市场索引地址
     * @param allowLocalHttp - 是否允许 `localhost` / `127.0.0.1` / `::1` 的明文 HTTP 调试
     * @returns 通过校验的 [HttpUrl]
     * @throws PluginSandboxException 地址不安全时抛出 [PluginSandboxFailureReason.URL_NOT_ALLOWED]
     */
    fun validateScriptFetchUrl(raw: String?, allowLocalHttp: Boolean = false): HttpUrl {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed.length > MAX_URL_LENGTH) {
            throw urlNotAllowed("脚本地址为空或超长")
        }
        val isHttps = STRICT_HTTPS_PREFIX.containsMatchIn(trimmed)
        val isHttp = STRICT_HTTP_PREFIX.containsMatchIn(trimmed)
        if (!isHttps && !isHttp) {
            throw urlNotAllowed("脚本地址仅允许 https://（或调试模式下本地 http://）")
        }
        val parsed = trimmed.toHttpUrlOrNull()
            ?: throw urlNotAllowed("非法脚本地址")
        if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) {
            throw urlNotAllowed("脚本地址禁止携带凭据")
        }
        val normalizedHost = normalizeHost(parsed.host)
        if (isHttp) {
            if (!allowLocalHttp || normalizedHost !in LOCAL_HTTP_HOSTS) {
                throw urlNotAllowed("脚本地址仅允许 HTTPS")
            }
            return parsed
        }
        if (!isPublicHostname(parsed.host)) {
            throw urlNotAllowed("禁止从非公网主机拉取脚本: ${parsed.host}")
        }
        return parsed
    }

    /**
     * 判断重定向目标是否允许跟随
     * @param previous - 上一跳 URL
     * @param next - 下一跳 URL
     * @throws PluginSandboxException 发生 HTTPS 降级或目标命中 SSRF 边界时抛出
     */
    fun validateRedirectTarget(previous: HttpUrl, next: HttpUrl) {
        if (previous.isHttps && !next.isHttps) {
            throw urlNotAllowed("禁止从 HTTPS 降级重定向到 HTTP")
        }
        validateRequestHttpUrl(next)
    }

    /**
     * 判断主机名是否可能指向公网（纯字面量/后缀校验，不做 DNS 解析）
     * @param rawHost - 主机名（IPv6 可能带方括号）
     * @returns 可作为公网目标时为 true
     */
    fun isPublicHostname(rawHost: String): Boolean {
        val host = normalizeHost(rawHost)
        if (host.isEmpty() || host.any { it.isWhitespace() || it.isISOControl() }) return false
        if (host.contains(':')) {
            return !isBlockedIpv6Literal(host)
        }
        if (isNumericOrIpv4LikeHost(host)) {
            return !isBlockedIpv4Literal(host)
        }
        if (!host.contains('.')) return false
        return PRIVATE_HOST_SUFFIXES.none { suffix ->
            host == suffix.removePrefix(".") || host.endsWith(suffix)
        }
    }

    /**
     * 判断 DNS 解析出的 [InetAddress] 是否落入禁止网段
     * @param address - 解析得到的 IPv4 或 IPv6 地址
     * @returns 命中回环、私网、链路本地、组播、保留、文档、映射、Teredo 或 6to4 时为 true
     */
    fun isBlockedIpAddress(address: InetAddress): Boolean = when (address) {
        is Inet4Address -> isBlockedIpv4Bytes(address.address)
        is Inet6Address -> isBlockedIpv6Bytes(address.address)
        else -> true
    }

    /**
     * 构造绑定指定底层 [Dns] 的防 DNS 重绑定校验器
     * @param delegate - 底层 DNS 解析实现，默认系统 DNS
     * @returns 只会返回公网 IP 的 [Dns] 实现
     */
    fun safeDns(delegate: Dns = Dns.SYSTEM): Dns = PluginSafeDns(delegate)

    /** 去掉首尾空白、IPv6 方括号、尾部点号并转为小写 */
    private fun normalizeHost(rawHost: String): String =
        rawHost.trim().removePrefix("[").removeSuffix("]").trimEnd('.').lowercase()

    /**
     * 判断主机串是否表现为 IPv4 字面量或整数/八进制/十六进制简写形式
     * @param host - 已归一化的主机名
     */
    private fun isNumericOrIpv4LikeHost(host: String): Boolean {
        if (host.all { it in '0'..'9' || it == '.' }) return true
        val parts = host.split('.')
        return parts.all { part ->
            part.isNotEmpty() && (
                part.startsWith("0x") ||
                    part.all { it in '0'..'9' }
                )
        }
    }

    /**
     * 解析常见 IPv4 字面量（标准四段与 1~3 段简写、十六进制与八进制），并判定是否落入禁止段
     * @param host - 已归一化的疑似 IPv4 主机名
     * @returns 无法解析或命中禁止网段时均返回 true（按安全默认拒绝）
     */
    private fun isBlockedIpv4Literal(host: String): Boolean {
        val value = parseIpv4ToLong(host) ?: return true
        return isBlockedIpv4Long(value)
    }

    /**
     * 按 BSD `inet_aton` 规则解析 IPv4 字面量为 32 位无符号长整数
     * @param host - 主机名
     * @returns 0..0xFFFFFFFF 的值，非法时返回 null
     */
    private fun parseIpv4ToLong(host: String): Long? {
        val parts = host.split('.')
        if (parts.isEmpty() || parts.size > 4 || parts.any { it.isEmpty() }) return null
        val nums = parts.map { parseIpv4Part(it) ?: return null }
        val last = nums.last()
        return when (nums.size) {
            1 -> if (last in 0L..0xFFFFFFFFL) last else null
            2 -> if (nums[0] <= 0xFFL && last <= 0xFFFFFFL) (nums[0] shl 24) or last else null
            3 -> if (nums[0] <= 0xFFL && nums[1] <= 0xFFL && last <= 0xFFFFL) {
                (nums[0] shl 24) or (nums[1] shl 16) or last
            } else {
                null
            }
            4 -> if (nums.all { it in 0L..0xFFL }) {
                (nums[0] shl 24) or (nums[1] shl 16) or (nums[2] shl 8) or nums[3]
            } else {
                null
            }
            else -> null
        }
    }

    /** 解析单个十进制、八进制或十六进制 IPv4 分段 */
    private fun parseIpv4Part(part: String): Long? = try {
        when {
            part.startsWith("0x", ignoreCase = true) -> {
                if (part.length <= 2) null else part.substring(2).toLong(16)
            }
            part.length > 1 && part.startsWith("0") -> part.toLong(8)
            else -> part.toLong(10)
        }?.takeIf { it >= 0L }
    } catch (_: NumberFormatException) {
        null
    }

    private fun isBlockedIpv4Bytes(bytes: ByteArray): Boolean {
        if (bytes.size != 4) return true
        val value = ((bytes[0].toLong() and 0xFFL) shl 24) or
            ((bytes[1].toLong() and 0xFFL) shl 16) or
            ((bytes[2].toLong() and 0xFFL) shl 8) or
            (bytes[3].toLong() and 0xFFL)
        return isBlockedIpv4Long(value)
    }

    private fun isBlockedIpv4Long(address: Long): Boolean =
        BLOCKED_IPV4_RANGES.any { range -> address in range }

    /**
     * 解析 IPv6 字面量为 16 字节并判定是否属于禁止范围
     * @param host - 已去除方括号的小写主机名
     */
    private fun isBlockedIpv6Literal(host: String): Boolean {
        if (!Regex("^[0-9a-f:.]+$").matches(host)) return true
        val bytes = parseIpv6Bytes(host) ?: return true
        return isBlockedIpv6Bytes(bytes)
    }

    /**
     * 仅允许 `2000::/3` 全球单播，且剔除 Teredo / 基准测试 / 文档段 / 6to4
     * @param bytes - 16 字节网络序 IPv6 地址
     */
    private fun isBlockedIpv6Bytes(bytes: ByteArray): Boolean {
        if (bytes.size != 16) return true
        val g0 = ((bytes[0].toInt() and 0xFF) shl 8) or (bytes[1].toInt() and 0xFF)
        val g1 = ((bytes[2].toInt() and 0xFF) shl 8) or (bytes[3].toInt() and 0xFF)
        val g2 = ((bytes[4].toInt() and 0xFF) shl 8) or (bytes[5].toInt() and 0xFF)
        // 非 2000::/3 涵盖 ::/128、::1/128、::ffff:0:0/96、fc00::/7、fe80::/10、ff00::/8 等全部非公网段
        if (g0 !in 0x2000..0x3FFF) return true
        if (g0 == 0x2001 && g1 == 0x0000) return true // Teredo 2001:0000::/32
        if (g0 == 0x2001 && g1 == 0x0002 && g2 == 0x0000) return true // 基准测试 2001:2::/48
        if (g0 == 0x2001 && g1 == 0x0DB8) return true // 文档段 2001:db8::/32
        if (g0 == 0x2002) return true // 6to4 2002::/16
        return false
    }

    /** 纯文字解析 IPv6 地址为 16 字节（绝不触发 DNS 查询） */
    private fun parseIpv6Bytes(raw: String): ByteArray? {
        val halves = raw.split("::", limit = 3)
        if (halves.size > 2) return null

        val leftGroups = parseIpv6Groups(halves[0]) ?: return null
        val rightGroups = if (halves.size == 2) {
            parseIpv6Groups(halves[1]) ?: return null
        } else {
            emptyList()
        }

        val fullGroups = if (halves.size == 2) {
            val missing = 8 - leftGroups.size - rightGroups.size
            if (missing < 1) return null
            leftGroups + List(missing) { 0 } + rightGroups
        } else {
            if (leftGroups.size != 8) return null
            leftGroups
        }

        val out = ByteArray(16)
        for (i in 0 until 8) {
            out[i * 2] = ((fullGroups[i] ushr 8) and 0xFF).toByte()
            out[i * 2 + 1] = (fullGroups[i] and 0xFF).toByte()
        }
        return out
    }

    private fun parseIpv6Groups(segment: String): List<Int>? {
        if (segment.isEmpty()) return emptyList()
        val parts = segment.split(':')
        val groups = ArrayList<Int>(parts.size + 1)
        for (i in parts.indices) {
            val part = parts[i]
            if (part.contains('.')) {
                if (i != parts.lastIndex) return null
                val ipv4 = parseIpv4ToLong(part) ?: return null
                groups.add(((ipv4 ushr 16) and 0xFFFFL).toInt())
                groups.add((ipv4 and 0xFFFFL).toInt())
            } else {
                if (part.isEmpty() || part.length > 4) return null
                val value = part.toIntOrNull(16) ?: return null
                groups.add(value)
            }
        }
        return groups
    }

    private fun urlNotAllowed(message: String): PluginSandboxException =
        PluginSandboxException(PluginSandboxFailureReason.URL_NOT_ALLOWED, message)
}

/**
 * 防 DNS 重绑定的安全 DNS 解析器
 *
 * 在 OkHttp 真正建立 TCP 连接前核验每一个解析出的 IP 地址；
 * 若任意记录落入私网/回环/保留段，直接拒绝整次解析，消除先校验再建连的 TOCTOU 窗口
 */
internal class PluginSafeDns(
    private val delegate: Dns = Dns.SYSTEM,
) : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        if (!PluginUrlPolicy.isPublicHostname(hostname)) {
            throw UnknownHostException("URL_NOT_ALLOWED: 禁止解析非公网主机 $hostname")
        }
        val resolved = delegate.lookup(hostname)
        if (resolved.isEmpty()) {
            throw UnknownHostException("域名无解析结果: $hostname")
        }
        for (address in resolved) {
            if (PluginUrlPolicy.isBlockedIpAddress(address)) {
                throw UnknownHostException(
                    "URL_NOT_ALLOWED: 域名 $hostname 解析到受限地址 ${address.hostAddress}",
                )
            }
        }
        return resolved
    }
}
