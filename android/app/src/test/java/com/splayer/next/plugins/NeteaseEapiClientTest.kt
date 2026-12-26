package com.splayer.next.plugins

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException

/**
 * 网易云原生 eapi 客户端与跨语言加密黄金向量测试
 *
 * 直接读取仓库共享夹具 `shared/fixtures/netease-eapi-vectors.json`，
 * 与 Vitest 侧共同验证 TS 与 Kotlin 逐字节对齐，并覆盖所有响应分类分支
 */
class NeteaseEapiClientTest {

    private fun loadSharedVectors(): JSONObject {
        val candidates = listOf(
            File("../../shared/fixtures/netease-eapi-vectors.json"),
            File("../shared/fixtures/netease-eapi-vectors.json"),
            File("shared/fixtures/netease-eapi-vectors.json"),
        )
        val file = candidates.firstOrNull { it.isFile }
            ?: error("找不到共享黄金向量文件 shared/fixtures/netease-eapi-vectors.json，cwd=${File(".").absolutePath}")
        return JSONObject(file.readText(Charsets.UTF_8))
    }

    @Test
    fun matchesSharedCrossLanguageEapiGoldenVectors() {
        val fixture = loadSharedVectors()

        val encryptVectors = fixture.getJSONArray("encryptVectors")
        assertTrue(encryptVectors.length() >= 2)
        for (index in 0 until encryptVectors.length()) {
            val vector = encryptVectors.getJSONObject(index)
            val uri = vector.getString("uri")
            val text = vector.getString("text")
            val expectedDigest = vector.getString("digest")
            val expectedHex = vector.getString("encryptedHex")

            assertEquals(
                "MD5 摘要不匹配: ${vector.getString("name")}",
                expectedDigest,
                NeteaseEapiCrypto.md5Hex("nobody${uri}use${text}md5forencrypt"),
            )
            assertEquals(
                "eapi 密文不匹配: ${vector.getString("name")}",
                expectedHex,
                NeteaseEapiCrypto.encryptEapi(uri, text),
            )
        }

        val decryptVectors = fixture.getJSONArray("decryptVectors")
        assertTrue(decryptVectors.length() >= 2)
        for (index in 0 until decryptVectors.length()) {
            val vector = decryptVectors.getJSONObject(index)
            val name = vector.getString("name")
            val aeapi = vector.getBoolean("aeapi")
            val encryptedHex = vector.getString("encryptedHex")
            val expectedJson = vector.getJSONObject("expectedJson")

            val decrypted = NeteaseEapiCrypto.decryptEapiResponse(encryptedHex, aeapiGzip = aeapi)
            assertNotNull("eapi 解密失败: $name", decrypted)
            assertEquals(expectedJson.getInt("code"), decrypted!!.getInt("code"))
            val expectedItem = expectedJson.getJSONArray("data").getJSONObject(0)
            val actualItem = decrypted.getJSONArray("data").getJSONObject(0)
            assertEquals(expectedItem.getLong("id"), actualItem.getLong("id"))
            assertEquals(expectedItem.getString("url"), actualItem.getString("url"))
            assertEquals(expectedItem.getInt("fee"), actualItem.getInt("fee"))
            assertTrue(actualItem.isNull("freeTrialInfo"))

            val viaParser = NeteaseEapiCrypto.parseEapiResponseBody(
                rawBody = encryptedHex,
                gzipHeader = if (aeapi) "true" else null,
            )
            assertNotNull("parseEapiResponseBody 失败: $name", viaParser)
            assertEquals(
                expectedItem.getString("url"),
                viaParser!!.getJSONArray("data").getJSONObject(0).getString("url"),
            )
        }
    }

    @Test
    fun buildsSongUrlPayloadMergingLiveCookiesAndResolveConfig() {
        val client = NeteaseEapiClient(
            client = OkHttpClient(),
            cookiesProvider = { emptyMap() },
            clock = { 1_700_000_000_123L },
        )
        val config = NativeResolveConfig(
            enabled = true,
            deviceId = "dev-id-123",
            nuid = "nuid-456",
            level = "sky",
            encodeType = "flac",
            osver = "15",
            appver = "9.1.0",
            channel = "google",
        )
        val cookies = mapOf(
            "MUSIC_U" to "u-live-cookie",
            "MUSIC_A" to "a-live-cookie",
            "__csrf" to "csrf-live",
            "NMTID" to "00Ocustom",
        )
        val json = JSONObject(
            client.buildSongUrlPayloadJson(
                trackId = "186016",
                config = config,
                cookies = cookies,
                nowMs = 1_700_000_000_123L,
                requestIdSuffix = "ab",
            ),
        )
        assertEquals("[186016]", json.getString("ids"))
        assertEquals("sky", json.getString("level"))
        assertEquals("flac", json.getString("encodeType"))
        assertEquals("c51", json.getString("immerseType"))
        assertEquals(false, json.getBoolean("e_r"))

        val header = json.getJSONObject("header")
        assertEquals("15", header.getString("osver"))
        assertEquals("dev-id-123", header.getString("deviceId"))
        assertEquals("android", header.getString("os"))
        assertEquals("9.1.0", header.getString("appver"))
        assertEquals("google", header.getString("channel"))
        assertEquals("1700000000", header.getString("buildver"))
        assertEquals("1700000000123_ab", header.getString("requestId"))
        assertEquals("csrf-live", header.getString("__csrf"))
        assertEquals("u-live-cookie", header.getString("MUSIC_U"))
        assertEquals("a-live-cookie", header.getString("MUSIC_A"))
        assertEquals("00Ocustom", header.getString("NMTID"))

        // vivid 档位强制使用 mp3 编码，与 endpoints/song.ts 对齐
        val vividJson = JSONObject(
            client.buildSongUrlPayloadJson(
                trackId = "186016",
                config = config.copy(level = "vivid", encodeType = "flac"),
                cookies = cookies,
                nowMs = 1_700_000_000_123L,
                requestIdSuffix = "cd",
            ),
        )
        assertEquals("mp3", vividJson.getString("encodeType"))
        assertTrue(!vividJson.has("immerseType"))
    }

    @Test
    fun classifiesValidUrlTrialClipEmptyUrlAndErrorsStrictly() {
        val now = 1_700_000_000_000L
        val client = NeteaseEapiClient(OkHttpClient(), { emptyMap() }, clock = { now })

        // 1. 合法完整地址（含 HTTP 升级到 HTTPS）
        val validBody = JSONObject(
            """
            {
              "code": 200,
              "data": [
                {
                  "id": 186016,
                  "url": "http://m801.music.126.net/song.flac",
                  "code": 200,
                  "fee": 1,
                  "time": 245000,
                  "expi": 1200,
                  "level": "lossless",
                  "encodeType": "flac",
                  "freeTrialInfo": null
                }
              ]
            }
            """.trimIndent(),
        )
        val playable = client.classifySongUrlResponse(validBody, "186016", expectedDurationMs = 245_000L, nowMs = now)
        assertEquals(
            NeteaseResolveResult.Playable(
                url = "https://m801.music.126.net/song.flac",
                expireAtMs = now + 1_200_000L,
                level = "lossless",
                encodeType = "flac",
            ),
            playable,
        )

        // 2. 试听片段（freeTrialInfo != null）必须拒绝，绝不把 30s 预览放进队列
        val trialBody = JSONObject(
            """
            {
              "code": 200,
              "data": [
                {
                  "id": 186016,
                  "url": "https://m801.music.126.net/preview30s.mp3",
                  "code": 200,
                  "fee": 1,
                  "time": 30000,
                  "freeTrialInfo": { "start": 0, "end": 30 }
                }
              ]
            }
            """.trimIndent(),
        )
        assertEquals(
            NeteaseResolveResult.NeedPluginFallback("trial_clip"),
            client.classifySongUrlResponse(trialBody, "186016", expectedDurationMs = 245_000L, nowMs = now),
        )

        // 3. 省略 freeTrialInfo 但收费曲目时长截断到 30s 时同样拦截
        val truncatedFeeBody = JSONObject(
            """
            {
              "code": 200,
              "data": [
                {
                  "id": 186016,
                  "url": "https://m801.music.126.net/preview30s.mp3",
                  "code": 200,
                  "fee": 1,
                  "time": 30000,
                  "freeTrialInfo": null
                }
              ]
            }
            """.trimIndent(),
        )
        assertEquals(
            NeteaseResolveResult.NeedPluginFallback("fee_trial_duration_mismatch"),
            client.classifySongUrlResponse(truncatedFeeBody, "186016", expectedDurationMs = 240_000L, nowMs = now),
        )

        // 4. 空地址 + VIP 标记 / 无版权
        val vipEmptyBody = JSONObject("""{"code":200,"data":[{"id":186016,"url":null,"code":200,"fee":1}]}""")
        assertEquals(
            NeteaseResolveResult.NeedPluginFallback("vip_required"),
            client.classifySongUrlResponse(vipEmptyBody, "186016", nowMs = now),
        )
        val plainEmptyBody = JSONObject("""{"code":200,"data":[{"id":186016,"url":"","code":200,"fee":0}]}""")
        assertEquals(
            NeteaseResolveResult.NeedPluginFallback("empty_url"),
            client.classifySongUrlResponse(plainEmptyBody, "186016", nowMs = now),
        )

        // 5. 条目 403 与顶层 502
        val forbiddenBody = JSONObject("""{"code":200,"data":[{"id":186016,"url":"","code":403,"fee":1}]}""")
        assertEquals(
            NeteaseResolveResult.NeedPluginFallback("item_code_403"),
            client.classifySongUrlResponse(forbiddenBody, "186016", nowMs = now),
        )
        val serverErrBody = JSONObject("""{"code":502,"msg":"bad gateway"}""")
        assertEquals(
            NeteaseResolveResult.TransientError("api_code_502", 502),
            client.classifySongUrlResponse(serverErrBody, "186016", nowMs = now),
        )
    }

    @Test
    fun executesEapiHttpRequestHandlesGzipResponseAndTransientFailures() {
        val fixture = loadSharedVectors()
        val gzipVector = fixture.getJSONArray("decryptVectors").getJSONObject(1)
        val gzipHex = gzipVector.getString("encryptedHex")

        var capturedUrl = ""
        var capturedUserAgent = ""
        val gzipClient = OkHttpClient.Builder()
            .addInterceptor { chain ->
                val req = chain.request()
                capturedUrl = req.url.toString()
                capturedUserAgent = req.header("User-Agent").orEmpty()
                Response.Builder()
                    .request(req)
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .header("x-aeapi-gzip", "true")
                    .body(gzipHex.toResponseBody("text/plain".toMediaType()))
                    .build()
            }
            .build()

        val eapiClient = NeteaseEapiClient(
            client = gzipClient,
            cookiesProvider = { mapOf("MUSIC_U" to "token-u") },
            clock = { 1_700_000_000_000L },
        )
        val okResult = eapiClient.resolveSongUrl("202369", NativeResolveConfig())
        assertEquals("https://interfacepc.music.163.com/eapi/song/enhance/player/url/v1", capturedUrl)
        assertEquals(NeteaseEapiClient.EAPI_USER_AGENT, capturedUserAgent)
        assertTrue(okResult is NeteaseResolveResult.Playable)
        assertEquals(
            "https://m701.music.126.net/20260101/xyz/晴天.mp3",
            (okResult as NeteaseResolveResult.Playable).url,
        )

        // HTTP 503 返回 TransientError
        val err503Client = OkHttpClient.Builder()
            .addInterceptor { chain ->
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(503)
                    .message("Service Unavailable")
                    .body("unavailable".toResponseBody("text/plain".toMediaType()))
                    .build()
            }
            .build()
        val err503 = NeteaseEapiClient(err503Client, { emptyMap() })
            .resolveSongUrl("202369", NativeResolveConfig())
        assertEquals(NeteaseResolveResult.TransientError("http_503", 503), err503)

        // IOException 返回 TransientError
        val ioErrClient = OkHttpClient.Builder()
            .addInterceptor { throw IOException("socket timeout") }
            .build()
        val ioErr = NeteaseEapiClient(ioErrClient, { emptyMap() })
            .resolveSongUrl("202369", NativeResolveConfig())
        assertEquals(NeteaseResolveResult.TransientError("socket timeout", null), ioErr)

        // 非法曲目 ID 不发网络请求，直接 NeedPluginFallback
        val invalidId = NeteaseEapiClient(ioErrClient, { emptyMap() })
            .resolveSongUrl("not-a-number", NativeResolveConfig())
        assertEquals(NeteaseResolveResult.NeedPluginFallback("invalid_track_id"), invalidId)
        assertNull(NeteaseEapiCrypto.decryptEapiResponse("not-hex", false))
    }
}
