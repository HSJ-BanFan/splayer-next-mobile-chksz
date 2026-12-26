package com.splayer.next.plugins

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.SocketTimeoutException
import java.net.URLDecoder
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * 网易云原生 weapi 加密、Cookie/CSRF 注入与严格响应分类单元测试
 */
class NeteaseWeapiClientTest {
    private fun loadSharedVectors(): JSONObject {
        val candidates = listOf(
            File("../../shared/fixtures/netease-weapi-vectors.json"),
            File("../shared/fixtures/netease-weapi-vectors.json"),
            File("shared/fixtures/netease-weapi-vectors.json"),
        )
        val file = candidates.firstOrNull { it.isFile }
            ?: error("找不到共享黄金向量文件 shared/fixtures/netease-weapi-vectors.json，cwd=${File(".").absolutePath}")
        return JSONObject(file.readText(Charsets.UTF_8))
    }

    private fun decryptCbcBase64(cipherBase64: String, key: String, iv: String): String {
        val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
        cipher.init(
            Cipher.DECRYPT_MODE,
            SecretKeySpec(key.toByteArray(Charsets.UTF_8), "AES"),
            IvParameterSpec(iv.toByteArray(Charsets.UTF_8)),
        )
        val plain = cipher.doFinal(Base64.getDecoder().decode(cipherBase64))
        return String(plain, Charsets.UTF_8)
    }

    private fun decryptWeapiParams(params: String, secretKey: String): String {
        val first = decryptCbcBase64(params, secretKey, NeteaseWeapiCrypto.IV)
        return decryptCbcBase64(first, NeteaseWeapiCrypto.PRESET_KEY, NeteaseWeapiCrypto.IV)
    }

    private fun formField(body: String, name: String): String {
        for (part in body.split("&")) {
            val index = part.indexOf("=")
            if (index <= 0) continue
            if (part.substring(0, index) == name) return part.substring(index + 1)
        }
        error("表单缺少字段 $name")
    }

    private val testCodec = object : CookieVaultCodec {
        private val prefix = "test-v1:"
        override fun isEncrypted(raw: String): Boolean = raw.startsWith(prefix)
        override fun encrypt(plain: String): String =
            prefix + Base64.getEncoder().encodeToString(plain.toByteArray(Charsets.UTF_8))
        override fun decrypt(stored: String): String =
            String(Base64.getDecoder().decode(stored.removePrefix(prefix)), Charsets.UTF_8)
    }

    @Test
    fun matchesSharedCrossLanguageWeapiGoldenVectors() {
        val fixture = loadSharedVectors()
        val vectors = fixture.getJSONArray("vectors")
        assertTrue(vectors.length() >= 3)
        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val name = vector.getString("name")
            val payloadJson = vector.getString("payloadJson")
            val secretKey = vector.getString("secretKey")
            assertEquals(
                "第一层 CBC 密文不匹配: $name",
                vector.getString("firstLayerBase64"),
                NeteaseWeapiCrypto.aesCbcEncryptBase64(
                    payloadJson,
                    NeteaseWeapiCrypto.PRESET_KEY,
                    NeteaseWeapiCrypto.IV,
                ),
            )
            val encrypted = NeteaseWeapiCrypto.encryptWeapi(payloadJson, secretKey)
            assertEquals("params 密文不匹配: $name", vector.getString("paramsBase64"), encrypted.params)
            assertEquals("encSecKey 不匹配: $name", vector.getString("encSecKeyHex"), encrypted.encSecKey)
            assertEquals("解密回明文不匹配: $name", payloadJson, decryptWeapiParams(encrypted.params, secretKey))
        }
    }

    @Test
    fun generatesBase62SecretKeyAndDefaultCookieObject() {
        val first = NeteaseWeapiCrypto.randomSecretKey()
        val second = NeteaseWeapiCrypto.randomSecretKey()
        assertEquals(16, first.length)
        assertTrue(first.all { it in NeteaseWeapiCrypto.BASE62 })
        assertTrue(second.all { it in NeteaseWeapiCrypto.BASE62 })
        assertFalse(first == second)

        val now = 1_700_000_000_000L
        val client = NeteaseWeapiClient(
            client = OkHttpClient(),
            cookiesProvider = { emptyMap() },
            deviceIdProvider = { "dev-default" },
            nuidProvider = { "nuid-default" },
            clock = { now },
            randomLettersProvider = { "abcdef" },
        )
        val cookies = client.buildCookieObject(now)
        assertEquals("true", cookies["__remember_me"])
        assertEquals("1", cookies["ntes_kaola_ad"])
        assertEquals("nuid-default", cookies["_ntes_nuid"])
        assertEquals("nuid-default,$now", cookies["_ntes_nnid"])
        assertEquals("abcdef.$now.01.0", cookies["WNMCID"])
        assertEquals("1.0.0", cookies["WEVNSM"])
        assertEquals("dev-default", cookies["deviceId"])
        assertEquals("android", cookies["os"])
        assertEquals("xiaomi", cookies["channel"])
        assertEquals(DEFAULT_NETEASE_OSVER, cookies["osver"])
        assertEquals(DEFAULT_NETEASE_APPVER, cookies["appver"])
        val nmtid = cookies["NMTID"].orEmpty()
        assertTrue(nmtid.startsWith("00O"))
        assertEquals(41, nmtid.length)
    }

    @Test
    fun postsWeapiWithJarCookiesCsrfAndAlignedDomainHeaders() {
        val prefs = InMemorySharedPreferences()
        val now = 1_700_000_000_123L
        val shared = SplayerHttpClients.create(prefs, testCodec) { now }
        val neteaseUrl = "https://music.163.com/".toHttpUrl()
        shared.cookieJar.saveFromResponse(
            neteaseUrl,
            NativeCookiePolicy.parseScopedCookies(
                neteaseUrl,
                "MUSIC_U=u-live-cookie; __csrf=csrf-live-cookie; deviceId=dev-live; " +
                    "_ntes_nuid=nuid-live; NMTID=00Olive",
            ),
        )

        var capturedUrl = ""
        var capturedUserAgent = ""
        var capturedReferer = ""
        var capturedContentType = ""
        var capturedCookie = ""
        var capturedBody = ""
        val mockClient = OkHttpClient.Builder()
            .cookieJar(shared.cookieJar)
            .addInterceptor { chain ->
                val request = chain.request()
                capturedUrl = request.url.toString()
                capturedUserAgent = request.header("User-Agent").orEmpty()
                capturedReferer = request.header("Referer").orEmpty()
                capturedContentType = request.header("Content-Type").orEmpty()
                // 应用拦截器早于 BridgeInterceptor 注入 Cookie 头，这里直接按目标 URL 回放 CookieJar 的匹配结果
                capturedCookie = shared.cookieJar.loadForRequest(request.url)
                    .joinToString("; ") { "${it.name}=${it.value}" }
                val buffer = Buffer()
                request.body?.writeTo(buffer)
                capturedBody = buffer.readUtf8()
                Response.Builder()
                    .request(request)
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .header("Content-Type", "application/json")
                    .body("""{"code":200,"data":{"songList":[]}}""".toResponseBody("application/json".toMediaType()))
                    .build()
            }
            .build()

        val secretKey = "FixedSecretKey12"
        val client = NeteaseWeapiClient(
            client = mockClient,
            cookiesProvider = { shared.neteaseCookies() },
            deviceIdProvider = { "dev-fallback" },
            nuidProvider = { "nuid-fallback" },
            clock = { now },
            secretKeyProvider = { secretKey },
            randomLettersProvider = { "abcdef" },
        )
        val payload = JSONObject()
            .put("songIds", JSONArray().put("186016").put("202369"))
            .put("currentPlaySongId", "186016")
            .put("source", HEART_MORE_RCMD_SOURCE)
        val result = client.postWeapi(HEART_MORE_RCMD_URI, payload)
        assertTrue(result is NeteaseWeapiResult.Success)

        assertEquals("https://music.163.com/weapi/homepage/more/rcmd/song", capturedUrl)
        assertEquals(WEAPI_USER_AGENT, capturedUserAgent)
        assertEquals(WEAPI_DOMAIN, capturedReferer)
        assertTrue(capturedContentType.startsWith("application/x-www-form-urlencoded"))
        assertTrue(capturedCookie.contains("MUSIC_U=u-live-cookie"))
        assertTrue(capturedCookie.contains("__csrf=csrf-live-cookie"))

        val params = URLDecoder.decode(formField(capturedBody, "params"), "UTF-8")
        val encSecKey = URLDecoder.decode(formField(capturedBody, "encSecKey"), "UTF-8")
        assertEquals(256, encSecKey.length)
        assertEquals(encSecKey, encSecKey.lowercase())
        val decrypted = JSONObject(decryptWeapiParams(params, secretKey))
        assertFalse(decrypted.getBoolean("e_r"))
        assertEquals("csrf-live-cookie", decrypted.getString("csrf_token"))
        assertEquals(HEART_MORE_RCMD_SOURCE, decrypted.getString("source"))
        assertEquals("186016", decrypted.getString("currentPlaySongId"))
        assertEquals(2, decrypted.getJSONArray("songIds").length())
        assertEquals("186016", decrypted.getJSONArray("songIds").getString(0))
    }

    @Test
    fun strictlyClassifiesSuccessLoginRateLimitTransientAndHtmlErrors() {
        val client = NeteaseWeapiClient(OkHttpClient(), { emptyMap() })

        val success = client.classifyResponse(200, """{"code":200,"data":{"songList":[]}}""")
        assertTrue(success is NeteaseWeapiResult.Success)

        val html = client.classifyResponse(200, "<html><body>gateway error</body></html>")
        assertTrue(html is NeteaseWeapiResult.InvalidResponse)
        assertEquals("non_json_body", (html as NeteaseWeapiResult.InvalidResponse).reason)

        val plainText = client.classifyResponse(200, "rate limited, please retry later")
        assertTrue(plainText is NeteaseWeapiResult.InvalidResponse)

        val malformedJson = client.classifyResponse(200, "{not-json")
        assertTrue(malformedJson is NeteaseWeapiResult.InvalidResponse)

        val emptyBody = client.classifyResponse(200, "   ")
        assertTrue(emptyBody is NeteaseWeapiResult.InvalidResponse)
        assertEquals("empty_body", (emptyBody as NeteaseWeapiResult.InvalidResponse).reason)

        val loginBody = client.classifyResponse(200, """{"code":301,"msg":"需要登录"}""")
        assertTrue(loginBody is NeteaseWeapiResult.NotLoggedIn)
        assertEquals("需要登录", (loginBody as NeteaseWeapiResult.NotLoggedIn).message)

        assertTrue(client.classifyResponse(401, "") is NeteaseWeapiResult.NotLoggedIn)
        assertTrue(client.classifyResponse(403, "") is NeteaseWeapiResult.NotLoggedIn)

        val rateHttp = client.classifyResponse(429, "")
        assertTrue(rateHttp is NeteaseWeapiResult.RateLimited)
        val rateBody = client.classifyResponse(200, """{"code":509,"msg":"操作频繁"}""")
        assertTrue(rateBody is NeteaseWeapiResult.RateLimited)
        val riskControl = client.classifyResponse(200, """{"code":-460,"msg":"网络环境异常"}""")
        assertTrue(riskControl is NeteaseWeapiResult.RateLimited)

        val gateway = client.classifyResponse(503, "Service Unavailable")
        assertTrue(gateway is NeteaseWeapiResult.TransientError)
        val api502 = client.classifyResponse(200, """{"code":502,"msg":"bad gateway"}""")
        assertTrue(api502 is NeteaseWeapiResult.TransientError)
        val api500 = client.classifyResponse(200, """{"code":500,"msg":"internal"}""")
        assertTrue(api500 is NeteaseWeapiResult.TransientError)
    }

    @Test
    fun mapsTimeoutAndIoFailuresToTransientErrors() {
        val timeoutClient = OkHttpClient.Builder()
            .addInterceptor { throw SocketTimeoutException("timeout") }
            .build()
        val timeoutResult = NeteaseWeapiClient(timeoutClient, { emptyMap() })
            .postWeapi(HEART_MORE_RCMD_URI, JSONObject())
        assertEquals(NeteaseWeapiResult.TransientError("network_timeout"), timeoutResult)
    }
}
