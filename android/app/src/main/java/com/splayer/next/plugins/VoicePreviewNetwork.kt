package com.splayer.next.plugins

import com.splayer.next.plugins.quickjs.PluginUrlPolicy
import okhttp3.CookieJar
import okhttp3.ConnectionPool
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import java.io.IOException

/** 语音媒体与插件媒体共用 HTTPS、公网、逐跳和 DNS 重绑定边界 */
internal object VoicePreviewNetwork {
    /** 隔离未经语音 DNS 校验的歌曲连接，池本身按 OkHttp 默认空闲上限淘汰 */
    private val connectionPool = ConnectionPool()
    /**
     * 校验语音地址，禁止文件、本地、明文和 URL 凭据
     * @param raw - 评论或插件提供的语音直链
     * @returns 合法 HTTPS 地址
     */
    fun validateUrl(raw: String): HttpUrl {
        val url = PluginUrlPolicy.validateRequestUrl(raw)
        if (!url.isHttps) throw IOException("语音预览仅允许公网 HTTPS")
        return url
    }

    /**
     * 派生匿名语音客户端，在实际建连前验证 DNS 并逐跳校验目标
     * @param base - 现有原生 HTTP 客户端
     * @param initial - 已校验的起始 URL
     * @param dns - 底层解析器，测试仅注入确定结果，不放宽产品策略
     * @returns 无宿主 Cookie 的受控媒体客户端
     */
    fun client(base: OkHttpClient, initial: HttpUrl, dns: Dns = Dns.SYSTEM): OkHttpClient = base.newBuilder()
        .connectionPool(connectionPool)
        .cookieJar(CookieJar.NO_COOKIES)
        .dns(PluginUrlPolicy.safeDns(dns))
        .followRedirects(true)
        .followSslRedirects(false)
        .addInterceptor { chain ->
            validateUrl(chain.request().url.toString())
            chain.proceed(chain.request())
        }
        .addNetworkInterceptor { chain ->
            val target = validateUrl(chain.request().url.toString())
            HttpTransferPolicy.rejectReason(initial, target)?.let { throw IOException(it) }
            chain.proceed(chain.request())
        }
        .build()
}
