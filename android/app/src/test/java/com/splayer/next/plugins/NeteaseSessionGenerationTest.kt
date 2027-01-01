package com.splayer.next.plugins

import com.sun.net.httpserver.HttpsConfigurator
import com.sun.net.httpserver.HttpsServer
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.security.KeyStore
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/** 真实 TLS 延迟响应下的 CookieJar 账号切换与持久化隔离 */
class NeteaseSessionGenerationTest {
    private val codec = object : CookieVaultCodec {
        /**
         * 识别测试存储前缀
         * @param raw - 存储串
         * @returns 是否为测试密文
         */
        override fun isEncrypted(raw: String): Boolean = raw.startsWith("test:")
        /**
         * 为测试明文添加存储前缀
         * @param plain - Cookie JSON
         * @returns 测试存储串
         */
        override fun encrypt(plain: String): String = "test:$plain"
        /**
         * 还原测试 Cookie JSON
         * @param stored - 测试存储串
         * @returns Cookie JSON
         */
        override fun decrypt(stored: String): String = stored.removePrefix("test:")
    }

    /** 验证在途游客注册响应不能覆盖登录的新账号 */
    @Test
    fun dropsDelayedGuestResponseAfterNewAccountLogin() {
        verifyDelayedSwitch("/weapi/register/anonimous", "MUSIC_A=late-guest")
    }

    /** 验证普通旧账号读取下发的续期 Cookie 不能覆盖新账号 */
    @Test
    fun dropsDelayedAccountCookieAfterNewAccountLogin() {
        verifyDelayedSwitch("/weapi/song/detail", "MUSIC_U=late-old; __csrf=late-csrf")
    }

    /** 对照原有无代次拦截的客户端，复现旧 Cookie 覆盖新账号 */
    @Test
    fun baselineWithoutGenerationGuardOverwritesNewAccount() {
        verifyDelayedSwitch("/weapi/song/detail", "MUSIC_U=late-old; __csrf=late-csrf", protected = false)
    }

    /** 登录完成时即使前台同代次游客注册尚在进行，旧响应也不能写入 */
    @Test
    fun dropsGuestStartedDuringLoginWhenAccountAppearsInSameGeneration() {
        verifyDelayedSwitch("/weapi/register/anonimous", "MUSIC_A=late-guest", switchGeneration = false)
    }

    /** 普通旧账号请求在同代次登录更新后也不能覆盖新凭据 */
    @Test
    fun dropsOrdinaryResponseAfterSameGenerationAccountUpdate() {
        verifyDelayedSwitch("/weapi/song/detail", "MUSIC_U=late-old; __csrf=late-csrf", switchGeneration = false)
    }

    /**
     * 在本地 TLS 服务收到请求后切换账号，再释放旧响应
     * @param path - 原业务路径
     * @param cookie - 旧响应凭据
     * @param protected - 是否启用本次新增的原生代次拦截
     * @param switchGeneration - 是否在释放响应前执行显式会话切换
     */
    private fun verifyDelayedSwitch(path: String, cookie: String, protected: Boolean = true, switchGeneration: Boolean = true) {
        val certificate = createTestCertificate()
        val store = KeyStore.getInstance("PKCS12")
        certificate.inputStream().use { store.load(it, "test-only".toCharArray()) }
        check(certificate.delete())
        val keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(store, "test-only".toCharArray()) }
        val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) }
        val context = SSLContext.getInstance("TLS").apply { init(keys.keyManagers, trust.trustManagers, null) }
        val server = HttpsServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.httpsConfigurator = HttpsConfigurator(context)
        val arrived = CountDownLatch(1)
        val release = CountDownLatch(1)
        server.createContext("/") { exchange ->
            exchange.requestBody.readBytes()
            arrived.countDown()
            check(release.await(5, TimeUnit.SECONDS))
            cookie.split("; " ).forEach { exchange.responseHeaders.add("Set-Cookie", "$it; Domain=music.163.com; Path=/; Secure") }
            val bytes = "{\"code\":200}".toByteArray()
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        val prefs = InMemorySharedPreferences()
        val clients = SplayerHttpClients.create(prefs, codec)
        if (!switchGeneration && !path.contains("register")) {
            clients.cookieJar.saveNeteaseCookies(clients.cookieJar.neteaseSnapshot().generation,
                NativeCookiePolicy.parseScopedCookies(SplayerHttpClientSet.NETEASE_COOKIE_URL, "MUSIC_U=old-account"))
        }
        val builder = clients.cookieClient.newBuilder()
            .sslSocketFactory(context.socketFactory, trust.trustManagers.single() as X509TrustManager)
            .dns(Dns { listOf(InetAddress.getByName("127.0.0.1")) })
            .callTimeout(5, TimeUnit.SECONDS)
        if (!protected) builder.interceptors().clear()
        val client = builder.build()
        val executor = Executors.newSingleThreadExecutor()
        val old = clients.cookieJar.neteaseSnapshot().generation
        val future = executor.submit<Boolean> {
            runCatching {
                client.newCall(Request.Builder().url("https://music.163.com:${server.address.port}$path")
                    .tag(NeteaseSessionGeneration::class.java, NeteaseSessionGeneration(old)).build())
                    .execute().use { it.body?.string() }
            }.isSuccess
        }
        try {
            assertTrue(arrived.await(5, TimeUnit.SECONDS))
            val new = if (switchGeneration) clients.cookieJar.switchNeteaseSession(false).generation else old
            clients.cookieJar.saveNeteaseCookies(new, NativeCookiePolicy.parseScopedCookies(SplayerHttpClientSet.NETEASE_COOKIE_URL, "MUSIC_U=new-account; __csrf=new-csrf"))
            release.countDown()
            val succeeded = future.get(5, TimeUnit.SECONDS)
            assertEquals(!protected, succeeded)
            assertEquals(if (protected) "new-account" else "late-old", clients.neteaseCookieValue("MUSIC_U"))
            assertEquals(if (protected) "new-csrf" else "late-csrf", clients.neteaseCookieValue("__csrf"))
            assertNull(clients.neteaseCookieValue("MUSIC_A"))
            assertEquals(clients.neteaseCookies(), SplayerHttpClients.create(prefs, codec).neteaseCookies())
            println("NETEASE_DELAYED path=$path protected=$protected oldGeneration=$old currentGeneration=$new rejected=${!succeeded} staleCookieSaved=${!protected}")
        } finally {
            release.countDown()
            server.stop(0)
            executor.shutdownNow()
            client.connectionPool.evictAll()
            client.dispatcher.executorService.shutdownNow()
        }
    }

    /**
     * 使用 JDK 创建仅用于本次本地 TLS 实验的自签证书，不保存测试私钥到源码
     * @returns 临时 PKCS12 文件
     */
    private fun createTestCertificate(): File {
        val file = File.createTempFile("netease-session-test", ".p12")
        check(file.delete())
        val executable = if (requireNotNull(System.getProperty("os.name")).lowercase().contains("win")) "keytool.exe" else "keytool"
        val keytool = File(requireNotNull(System.getProperty("java.home")), "bin/$executable")
        val process = ProcessBuilder(
            keytool.absolutePath, "-genkeypair", "-alias", "test", "-keyalg", "RSA",
            "-keysize", "2048", "-validity", "1", "-dname", "CN=music.163.com",
            "-ext", "SAN=dns:music.163.com", "-storetype", "PKCS12", "-keystore",
            file.absolutePath, "-storepass", "test-only", "-keypass", "test-only",
        ).redirectErrorStream(true).start()
        process.inputStream.use { it.readBytes() }
        check(process.waitFor() == 0) { "本地 TLS 测试证书创建失败" }
        return file
    }

    /** 常规登出只保留合法游客字段，并保持其他平台凭据与旧持久化格式 */
    @Test
    fun logoutRetainsGuestWithoutAffectingOtherDomainsAndSurvivesRestart() {
        val prefs = InMemorySharedPreferences()
        val clients = SplayerHttpClients.create(prefs, codec)
        val url = SplayerHttpClientSet.NETEASE_COOKIE_URL
        clients.cookieJar.saveFromResponse(url, NativeCookiePolicy.parseScopedCookies(url, "MUSIC_U=old; MUSIC_A=guest; __csrf=old-csrf; deviceId=stable; NMTID=old-id"))
        val other = "https://qq.com/".toHttpUrl()
        clients.cookieJar.saveFromResponse(other, NativeCookiePolicy.parseScopedCookies(other, "qq-session=other-account"))
        val mail = "https://mail.163.com/".toHttpUrl()
        clients.cookieJar.saveFromResponse(mail, NativeCookiePolicy.parseScopedCookies(mail, "mail-session=mail-account"))
        val snapshot = clients.cookieJar.switchNeteaseSession(true)
        assertEquals(mapOf("MUSIC_A" to "guest", "deviceId" to "stable"), snapshot.cookies)
        val restarted = SplayerHttpClients.create(prefs, codec)
        assertEquals(snapshot.cookies, restarted.neteaseCookies())
        assertEquals("other-account", restarted.cookieValue(other, "qq-session"))
        assertEquals("mail-account", restarted.cookieValue(mail, "mail-session"))
        clients.cookieJar.switchNeteaseSession(false)
        assertTrue(clients.neteaseCookies().isEmpty())
        assertThrows(java.io.IOException::class.java) { clients.cookieJar.saveNeteaseCookies(snapshot.generation, NativeCookiePolicy.parseScopedCookies(url, "MUSIC_A=stale")) }
        val current = clients.cookieJar.neteaseSnapshot().generation
        clients.cookieJar.saveNeteaseCookies(current, NativeCookiePolicy.parseScopedCookies(url, "MUSIC_U=current-account"))
        assertThrows(java.io.IOException::class.java) { clients.cookieJar.saveNeteaseCookies(current, NativeCookiePolicy.parseScopedCookies(url, "MUSIC_A=late-body-token")) }
    }
}
