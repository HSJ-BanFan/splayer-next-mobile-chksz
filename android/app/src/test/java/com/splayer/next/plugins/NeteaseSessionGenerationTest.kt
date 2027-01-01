package com.splayer.next.plugins

import com.sun.net.httpserver.HttpsConfigurator
import com.sun.net.httpserver.HttpsServer
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import okhttp3.Call
import okhttp3.EventListener
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import java.util.concurrent.CompletableFuture
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.security.KeyStore
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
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

    /** 同代次账号变化时，无 Set-Cookie 的普通旧响应同样拒绝 */
    @Test
    fun dropsResponseWithoutCookiesAfterSameGenerationAccountUpdate() {
        verifyDelayedSwitch("/weapi/song/detail", "", switchGeneration = false)
    }

    /** 原生插件读取正文期间账号变化，正文完成后必须拒绝旧结果 */
    @Test
    fun dropsResponseWhenAccountChangesWhilePluginReadsBody() {
        verifyDelayedSwitch("/weapi/song/detail", "", switchGeneration = false, delayBody = true)
    }

    /** 当前请求自身合法续期 Cookie 时允许成功返回 */
    @Test
    fun acceptsOwnResponseCookieRenewal() {
        verifyDelayedSwitch("/weapi/song/detail", "MUSIC_U=new-account; __csrf=new-csrf", switchGeneration = false, changeAccount = false)
    }

    /** 加密失败必须使会话切换与凭据写入明确失败 */
    @Test
    fun rejectsSessionSwitchWhenCookieEncryptionFails() {
        val prefs = InMemorySharedPreferences()
        val original = SplayerHttpClients.create(prefs, codec)
        val url = SplayerHttpClientSet.NETEASE_COOKIE_URL
        original.cookieJar.saveFromResponse(url, NativeCookiePolicy.parseScopedCookies(url, "MUSIC_U=old-account"))
        val failingCodec = object : CookieVaultCodec by codec {
            /**
             * 模拟 Android KeyStore 加密故障
             * @param plain - Cookie JSON
             * @returns 本实验始终抛出异常
             */
            override fun encrypt(plain: String): String = throw IllegalStateException("vault unavailable")
        }
        val failing = SplayerHttpClients.create(prefs, failingCodec)
        assertThrows(java.io.IOException::class.java) { failing.cookieJar.switchNeteaseSession(false) }
        val generation = failing.cookieJar.neteaseSnapshot().generation
        assertThrows(java.io.IOException::class.java) { failing.cookieJar.saveNeteaseCookies(generation, NativeCookiePolicy.parseScopedCookies(url, "MUSIC_U=new-account")) }
        assertEquals("old-account", original.neteaseCookieValue("MUSIC_U"))
    }

    /** 装载 Cookie 前同代次换账号必须拒绝，不能开始 DNS 或发送请求 */
    @Test
    fun rejectsAccountChangeBeforeCookieLoadWithoutSending() {
        val clients = SplayerHttpClients.create(InMemorySharedPreferences(), codec)
        val url = SplayerHttpClientSet.NETEASE_COOKIE_URL
        clients.cookieJar.saveFromResponse(url, NativeCookiePolicy.parseScopedCookies(url, "MUSIC_U=old-account"))
        val dnsCalls = AtomicInteger()
        val writer = Executors.newSingleThreadExecutor()
        val client = clients.cookieClient.newBuilder().addInterceptor { chain ->
            writer.submit {
                clients.cookieJar.saveNeteaseCookies(clients.cookieJar.neteaseSnapshot().generation,
                    NativeCookiePolicy.parseScopedCookies(url, "MUSIC_U=new-account"))
            }.get(5, TimeUnit.SECONDS)
            chain.proceed(chain.request())
        }.dns(Dns { dnsCalls.incrementAndGet(); throw java.net.UnknownHostException("unexpected network") }).build()
        try {
            val error = assertThrows(java.io.IOException::class.java) { client.newCall(Request.Builder().url(url).build()).execute() }
            assertEquals("网易云账号凭据已更新", error.message)
            assertEquals(0, dnsCalls.get())
        } finally { writer.shutdownNow(); client.dispatcher.executorService.shutdownNow(); client.connectionPool.evictAll() }
    }

    /** 明文迁移加密失败时两个桥接入口都 reject，恢复后可以重试 */
    @Test
    fun rejectsBridgeSnapshotAndDefaultLoginWhenPlaintextMigrationFailsThenRetries() {
        val prefs = InMemorySharedPreferences()
        val original = SplayerHttpClients.create(prefs, codec)
        val url = SplayerHttpClientSet.NETEASE_COOKIE_URL
        original.cookieJar.saveFromResponse(url, NativeCookiePolicy.parseScopedCookies(url, "MUSIC_U=old-account"))
        prefs.edit().putString(PersistentCookieJar.KEY_COOKIES, codec.decrypt(requireNotNull(prefs.getString(PersistentCookieJar.KEY_COOKIES, null)))).commit()
        val raw = prefs.getString(PersistentCookieJar.KEY_COOKIES, null)
        var fails = true
        val migrationCodec = object : CookieVaultCodec by codec {
            /**
             * 模拟可恢复的迁移加密故障
             * @param plain - 原明文 Cookie JSON
             * @returns 故障恢复后返回测试密文
             */
            override fun encrypt(plain: String): String { if (fails) throw IllegalStateException("vault unavailable"); return codec.encrypt(plain) }
        }
        val clients = SplayerHttpClients.create(prefs, migrationCodec)
        val plugin = SplayerHttpPlugin()
        SplayerHttpPlugin::class.java.getDeclaredField("clients\$delegate").apply { isAccessible = true; set(plugin, lazy { clients }) }
        val snapshot = CapturedCall(JSObject())
        plugin.getNeteaseSession(snapshot)
        assertFalse(snapshot.result.get(1, TimeUnit.SECONDS))
        val login = CapturedCall(JSObject())
        plugin.openNeteaseLogin(login)
        assertFalse(login.result.get(1, TimeUnit.SECONDS))
        assertEquals(raw, prefs.getString(PersistentCookieJar.KEY_COOKIES, null))
        fails = false
        val retry = CapturedCall(JSObject())
        plugin.getNeteaseSession(retry)
        assertTrue(retry.result.get(1, TimeUnit.SECONDS))
        assertEquals("old-account", clients.neteaseCookieValue("MUSIC_U"))
    }

    /** 解密失败时游客写入必须拒绝，所有平台原始密文保持不变 */
    @Test
    fun rejectsGuestWriteOnUnreadableCiphertextWithoutOverwritingOtherPlatforms() {
        val prefs = InMemorySharedPreferences()
        val initial = SplayerHttpClients.create(prefs, codec)
        val other = "https://qq.com/".toHttpUrl()
        initial.cookieJar.saveFromResponse(other, NativeCookiePolicy.parseScopedCookies(other, "qq-session=existing"))
        val raw = prefs.getString(PersistentCookieJar.KEY_COOKIES, null)
        val broken = object : CookieVaultCodec by codec {
            /**
             * 模拟已有密文无法解密但新加密可用
             * @param stored - 原始密文
             * @returns 本实验始终抛出异常
             */
            override fun decrypt(stored: String): String = throw IllegalStateException("cannot decrypt")
        }
        val clients = SplayerHttpClients.create(prefs, broken)
        assertThrows(java.io.IOException::class.java) { clients.cookieJar.saveNeteaseCookies(0,
            NativeCookiePolicy.parseScopedCookies(SplayerHttpClientSet.NETEASE_COOKIE_URL, "deviceId=guest-device")) }
        assertEquals(raw, prefs.getString(PersistentCookieJar.KEY_COOKIES, null))
        assertEquals("existing", initial.cookieValue(other, "qq-session"))
    }

    /** SharedPreferences 明确返回磁盘提交失败时不能报告凭据已保存 */
    @Test
    fun rejectsFalseDiskCommit() {
        val original = InMemorySharedPreferences()
        val prefs = object : android.content.SharedPreferences by original {
            /**
             * 创建返回提交失败的测试编辑器
             * @returns 故障编辑器
             */
            override fun edit(): android.content.SharedPreferences.Editor = object : android.content.SharedPreferences.Editor by original.edit() {
                /**
                 * 模拟持久化提交失败
                 * @returns 始终为 false
                 */
                override fun commit(): Boolean = false
                /**
                 * 保持测试编辑器链式调用归属
                 * @param key - 存储键
                 * @param value - 密文
                 * @returns 当前故障编辑器
                 */
                override fun putString(key: String?, value: String?): android.content.SharedPreferences.Editor = this
            }
        }
        val clients = SplayerHttpClients.create(prefs, codec)
        assertThrows(java.io.IOException::class.java) { clients.cookieJar.switchNeteaseSession(false) }
        assertNull(original.getString(PersistentCookieJar.KEY_COOKIES, null))
    }

    /**
     * 在本地 TLS 服务收到请求后切换账号，再释放旧响应
     * @param path - 原业务路径
     * @param cookie - 旧响应凭据
     * @param protected - 是否启用本次新增的原生代次拦截
     * @param switchGeneration - 是否在释放响应前执行显式会话切换
     * @param delayBody - 是否在响应头送达后延迟正文
     * @param changeAccount - 是否在释放响应前外部写入新账号
     */
    private fun verifyDelayedSwitch(path: String, cookie: String, protected: Boolean = true, switchGeneration: Boolean = true, delayBody: Boolean = false, changeAccount: Boolean = true) {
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
        val readingBody = CountDownLatch(1)
        server.createContext("/") { exchange ->
            exchange.requestBody.readBytes()
            if (!delayBody) {
                arrived.countDown()
                check(release.await(5, TimeUnit.SECONDS))
            }
            if (cookie.isNotEmpty()) cookie.split("; " ).forEach { exchange.responseHeaders.add("Set-Cookie", "$it; Domain=music.163.com; Path=/; Secure") }
            val bytes = "{\"code\":200}".toByteArray()
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { output ->
                if (delayBody) {
                    output.write(bytes, 0, 1)
                    output.flush()
                    arrived.countDown()
                    check(release.await(5, TimeUnit.SECONDS))
                    output.write(bytes, 1, bytes.size - 1)
                } else {
                    output.write(bytes)
                }
            }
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
            .eventListener(object : EventListener() {
                /**
                 * 确认原生插件已开始读取响应正文
                 * @param call - 当前 HTTP 调用
                 */
                override fun responseBodyStart(call: Call) { readingBody.countDown() }
            })
        if (!protected) builder.interceptors().clear()
        val client = builder.build()
        val executor = Executors.newSingleThreadExecutor()
        val old = clients.cookieJar.neteaseSnapshot().generation
        val future = executor.submit<Boolean> {
            if (protected) {
                val plugin = SplayerHttpPlugin()
                SplayerHttpPlugin::class.java.getDeclaredField("clients\$delegate").apply {
                    isAccessible = true
                    set(plugin, lazy { SplayerHttpClientSet(clients.cookieJar, client, clients.anonymousClient) })
                }
                val call = CapturedCall(JSObject().put("url", "https://music.163.com:${server.address.port}$path")
                    .put("method", "GET").put("neteaseGeneration", old).put("timeoutMs", 5_000L))
                plugin.request(call)
                return@submit call.result.get(6, TimeUnit.SECONDS)
            }
            runCatching {
                client.newCall(Request.Builder().url("https://music.163.com:${server.address.port}$path")
                    .tag(NeteaseSessionGeneration::class.java, NeteaseSessionGeneration(old)).build())
                    .execute().use { it.body?.string() }
            }.isSuccess
        }
        try {
            assertTrue(arrived.await(5, TimeUnit.SECONDS))
            if (delayBody) assertTrue(readingBody.await(5, TimeUnit.SECONDS))
            val new = if (switchGeneration) clients.cookieJar.switchNeteaseSession(false).generation else old
            if (changeAccount) clients.cookieJar.saveNeteaseCookies(new, NativeCookiePolicy.parseScopedCookies(SplayerHttpClientSet.NETEASE_COOKIE_URL, "MUSIC_U=new-account; __csrf=new-csrf"))
            release.countDown()
            val succeeded = future.get(5, TimeUnit.SECONDS)
            assertEquals(!protected || !changeAccount, succeeded)
            assertEquals(if (protected) "new-account" else "late-old", clients.neteaseCookieValue("MUSIC_U"))
            assertEquals(if (protected) "new-csrf" else "late-csrf", clients.neteaseCookieValue("__csrf"))
            assertNull(clients.neteaseCookieValue("MUSIC_A"))
            assertEquals(clients.neteaseCookies(), SplayerHttpClients.create(prefs, codec).neteaseCookies())
            println("NETEASE_DELAYED path=$path protected=$protected delayBody=$delayBody changeAccount=$changeAccount hasSetCookie=${cookie.isNotEmpty()} oldGeneration=$old currentGeneration=$new rejected=${!succeeded} staleCookieSaved=${!protected}")
        } finally {
            release.countDown()
            server.stop(0)
            executor.shutdownNow()
            client.connectionPool.evictAll()
            client.dispatcher.executorService.shutdownNow()
        }
    }

    /** 捕获原生插件实际返回结果，正文读取与归属校验仍由生产代码完成 */
    private class CapturedCall(params: JSObject) : PluginCall(null, "SplayerHttp", "test", "request", params) {
        val result = CompletableFuture<Boolean>()
        /**
         * 记录插件成功返回
         * @param data - 插件响应
         */
        override fun resolve(data: JSObject) { result.complete(true) }
        /**
         * 记录插件拒绝返回
         * @param msg - 错误说明
         * @param code - 错误码
         * @param ex - 原始异常
         * @param data - 附加信息
         */
        override fun reject(msg: String?, code: String?, ex: Exception?, data: JSObject?) { result.complete(false) }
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
