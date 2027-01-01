package com.splayer.next.plugins

import com.sun.net.httpserver.HttpsConfigurator
import com.sun.net.httpserver.HttpsServer
import okhttp3.CookieJar
import okhttp3.Cookie
import okhttp3.HttpUrl
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.security.KeyStore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.SocketFactory
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/** 语音实际 TLS 请求与重定向验证，不放宽产品 URL 或 DNS 策略 */
class VoicePreviewNetworkTest {
    /** 文件、明文、内网与 URL 凭据均在请求前拒绝 */
    @Test
    fun rejectsUntrustedInitialVoiceUrls() {
        for (url in listOf("file:///data/private.mp3", "content://provider/private", "http://voice.example.com/a", "https://127.0.0.1/a", "https://10.0.0.1/a", "https://voice.local/a", "https://user:password@voice.example.com/a")) {
            assertThrows(Exception::class.java) { VoicePreviewNetwork.validateUrl(url) }
        }
        assertEquals("voice.example.com", VoicePreviewNetwork.validateUrl("https://voice.example.com/a").host)
    }

    /** DNS 解析到私网时不得创建 socket */
    @Test
    fun rejectsDnsRebindingBeforeConnection() {
        val initial = VoicePreviewNetwork.validateUrl("https://voice.example.com/a")
        val base = OkHttpClient.Builder().callTimeout(2, TimeUnit.SECONDS).build()
        val client = VoicePreviewNetwork.client(base, initial, Dns { listOf(InetAddress.getByName("10.0.0.1")) })
        try {
            assertThrows(java.net.UnknownHostException::class.java) { client.newCall(Request.Builder().url(initial).build()).execute().close() }
        } finally { client.connectionPool.evictAll(); client.dispatcher.executorService.shutdownNow() }
    }

    /** 实际本地 TLS 接收两跳合法公网 HTTPS 路径，且匿名客户端不携带 Cookie */
    @Test
    fun followsValidatedHttpsRedirectWithoutHostCredentials() {
        verifyTlsRedirect("https://cdn.example.com:PORT/final", true)
    }

    /** 实际 TLS 首跳返回内网目标，第二跳不得到达任何业务服务 */
    @Test
    fun blocksPrivateRedirectBeforeSecondRequest() {
        verifyTlsRedirect("https://127.0.0.1:PORT/final", false)
    }

    /** HTTPS 降级不被自动跟随，媒体数据源收到明确的非成功状态 */
    @Test
    fun refusesCleartextRedirect() {
        verifyTlsRedirect("http://voice.example.com:PORT/final", false)
    }

    /** 重定向携带 URL 凭据时第二跳不得发送 */
    @Test
    fun refusesCredentialRedirect() {
        verifyTlsRedirect("https://user:password@voice.example.com:PORT/final", false)
    }

    /**
     * 生产客户端连接本地 TLS 服务器，测试 socket 仅替换路由，不绕过 URL、DNS 或重定向校验
     * @param location - 服务端首跳返回的重定向，PORT 为测试端口
     * @param allowed - 是否应到达第二跳并获得语音字节
     */
    private fun verifyTlsRedirect(location: String, allowed: Boolean) {
        val certificate = createCertificate()
        val store = KeyStore.getInstance("PKCS12")
        certificate.inputStream().use { store.load(it, "test-only".toCharArray()) }
        val keyManagers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
        keyManagers.init(store, "test-only".toCharArray())
        val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        trust.init(store)
        val context = SSLContext.getInstance("TLS")
        context.init(keyManagers.keyManagers, trust.trustManagers, null)
        val server = HttpsServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.httpsConfigurator = HttpsConfigurator(context)
        val requests = AtomicInteger()
        val cookieRequests = AtomicInteger()
        server.createContext("/") { exchange ->
            requests.incrementAndGet()
            if (exchange.requestHeaders.getFirst("Cookie") != null) cookieRequests.incrementAndGet()
            if (exchange.requestURI.path == "/start") {
                exchange.responseHeaders.add("Location", location.replace("PORT", server.address.port.toString()))
                exchange.responseHeaders.add("Set-Cookie", "unexpected-cookie=value; Path=/")
                exchange.sendResponseHeaders(302, -1)
            } else {
                val bytes = "bounded-voice-bytes".toByteArray()
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }
            exchange.close()
        }
        server.start()
        val base = OkHttpClient.Builder()
            .cookieJar(object : CookieJar {
                /**
                 * 测试宿主凭据必须被语音匿名视图隔离
                 * @param url - 请求地址
                 * @returns 确定的宿主 Cookie
                 */
                override fun loadForRequest(url: HttpUrl): List<Cookie> = listOf(Cookie.Builder().name("host-session").value("should-not-send").domain("voice.example.com").build())
                /**
                 * 测试宿主仓库不保存语音服务 Cookie
                 * @param url - 响应地址
                 * @param cookies - 服务端下发的 Cookie
                 */
                override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {}
            })
            .sslSocketFactory(context.socketFactory, trust.trustManagers.single() as X509TrustManager)
            .socketFactory(LocalTestSocketFactory(server.address.port))
            .callTimeout(5, TimeUnit.SECONDS)
            .build()
        val initial = VoicePreviewNetwork.validateUrl("https://voice.example.com:${server.address.port}/start")
        val client = VoicePreviewNetwork.client(base, initial, Dns { listOf(InetAddress.getByName("8.8.8.8")) })
        try {
            val response = runCatching { client.newCall(Request.Builder().url(initial).build()).execute().use { Pair(it.code, it.body?.string()) } }
            if (allowed) assertEquals(Pair(200, "bounded-voice-bytes"), response.getOrThrow())
            else assertTrue(response.isFailure || response.getOrThrow().first == 302)
            assertEquals(if (allowed) 2 else 1, requests.get())
            assertEquals(0, cookieRequests.get())
            assertSame(CookieJar.NO_COOKIES, client.cookieJar)
            println("VOICE_TLS allowed=$allowed requests=${requests.get()} cookies=${cookieRequests.get()}")
        } finally {
            server.stop(0); certificate.delete(); client.connectionPool.evictAll(); client.dispatcher.executorService.shutdownNow()
        }
    }

    /** 测试专用 socket 路由，产品客户端中不存在本地访问例外 */
    private class LocalTestSocketFactory(private val port: Int) : SocketFactory() {
        /** 返回尚未连接的测试 socket */
        override fun createSocket(): Socket = object : Socket() {
            /**
             * 仅将已通过安全 DNS 的公网目标路由到测试 TLS 服务
             * @param endpoint - 产品客户端提供的连接目标
             * @param timeout - 原连接超时
             */
            override fun connect(endpoint: SocketAddress?, timeout: Int) {
                super.connect(InetSocketAddress("127.0.0.1", this@LocalTestSocketFactory.port), timeout)
            }
        }
        /** @param host - 未使用的主机 @param port - 未使用的端口 */
        override fun createSocket(host: String?, port: Int): Socket = throw UnsupportedOperationException()
        /** @param host - 未使用的主机 @param port - 未使用的端口 @param localHost - 未使用的本地主机 @param localPort - 未使用的本地端口 */
        override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket = throw UnsupportedOperationException()
        /** @param host - 未使用的地址 @param port - 未使用的端口 */
        override fun createSocket(host: InetAddress?, port: Int): Socket = throw UnsupportedOperationException()
        /** @param host - 未使用的地址 @param port - 未使用的端口 @param localHost - 未使用的本地地址 @param localPort - 未使用的本地端口 */
        override fun createSocket(host: InetAddress?, port: Int, localHost: InetAddress?, localPort: Int): Socket = throw UnsupportedOperationException()
    }

    /**
     * 创建仅供本次 TLS 实验使用的证书，测试完成删除
     * @returns 临时 PKCS12 文件
     */
    private fun createCertificate(): File {
        val file = File.createTempFile("voice-network-test", ".p12")
        check(file.delete())
        val executable = if (System.getProperty("os.name").orEmpty().lowercase().contains("win")) "keytool.exe" else "keytool"
        val process = ProcessBuilder(
            File(System.getProperty("java.home"), "bin/$executable").absolutePath,
            "-genkeypair", "-alias", "test", "-keyalg", "RSA", "-keysize", "2048", "-validity", "1",
            "-dname", "CN=voice.example.com", "-ext", "SAN=dns:voice.example.com,dns:cdn.example.com", "-storetype", "PKCS12",
            "-keystore", file.absolutePath, "-storepass", "test-only", "-keypass", "test-only",
        ).redirectErrorStream(true).start()
        process.inputStream.use { it.readBytes() }
        check(process.waitFor() == 0) { "测试 TLS 证书创建失败" }
        return file
    }
}
