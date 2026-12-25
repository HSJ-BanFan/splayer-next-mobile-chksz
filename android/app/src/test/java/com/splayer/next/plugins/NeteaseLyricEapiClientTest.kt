package com.splayer.next.plugins

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 网易云原生歌词 EAPI 请求构造、响应分类与取消边界测试
 */
class NeteaseLyricEapiClientTest {
    private fun clientWithResponse(
        code: Int,
        body: String,
        onRequest: (okhttp3.Request) -> Unit = {},
    ): OkHttpClient = OkHttpClient.Builder()
        .addInterceptor { chain ->
            onRequest(chain.request())
            Response.Builder()
                .request(chain.request())
                .protocol(Protocol.HTTP_1_1)
                .code(code)
                .message("test")
                .body(body.toResponseBody("application/json".toMediaType()))
                .build()
        }
        .build()

    @Test
    fun buildsLyricPayloadAlignedWithRendererLyricNew() {
        val client = NeteaseEapiClient(
            client = OkHttpClient(),
            cookiesProvider = { emptyMap() },
            clock = { 1_700_000_000_123L },
        )
        val config = NativeResolveConfig(
            enabled = true,
            deviceId = "dev-id-123",
            level = "lossless",
            osver = "15",
            appver = "9.1.0",
            channel = "google",
        )
        val cookies = mapOf(
            "MUSIC_U" to "u-live-cookie",
            "__csrf" to "csrf-live",
            "NMTID" to "00Ocustom",
        )
        val json = JSONObject(
            client.buildLyricPayloadJson(
                trackId = "202369",
                config = config,
                cookies = cookies,
                nowMs = 1_700_000_000_123L,
                requestIdSuffix = "ab",
            ),
        )
        assertEquals("202369", json.getString("id"))
        assertEquals(false, json.getBoolean("cp"))
        assertEquals(0, json.getInt("tv"))
        assertEquals(0, json.getInt("lv"))
        assertEquals(0, json.getInt("rv"))
        assertEquals(0, json.getInt("kv"))
        assertEquals(0, json.getInt("yv"))
        assertEquals(0, json.getInt("ytv"))
        assertEquals(0, json.getInt("yrv"))
        assertEquals(false, json.getBoolean("e_r"))
        val header = json.getJSONObject("header")
        assertEquals("dev-id-123", header.getString("deviceId"))
        assertEquals("u-live-cookie", header.getString("MUSIC_U"))
        assertEquals("csrf-live", header.getString("__csrf"))
        assertEquals("1700000000123_ab", header.getString("requestId"))
        assertEquals("android", header.getString("os"))
        assertEquals("140", header.getString("versioncode"))
    }

    @Test
    fun classifiesYrcPreferredLrcFallbackRichAndEmptyResponses() {
        val client = NeteaseEapiClient(OkHttpClient(), { emptyMap() })
        val yrcBody = JSONObject(
            """
            {
              "code": 200,
              "yrc": {"lyric": "[1000,1000](1000,500,0)Hi"},
              "lrc": {"lyric": "[00:01.00]Hi"},
              "ytlrc": {"lyric": "[00:01.00]你好"},
              "tlyric": {"lyric": "[00:01.00]hello"}
            }
            """.trimIndent(),
        )
        val yrc = client.classifyLyricResponse(yrcBody)
        assertTrue(yrc is NeteaseLyricResult.Success)
        val yrcPayload = (yrc as NeteaseLyricResult.Success).payload
        assertEquals("yrc", yrcPayload.format)
        assertEquals("[1000,1000](1000,500,0)Hi", yrcPayload.content)
        assertEquals("[00:01.00]你好", yrcPayload.translation)
        assertEquals("[00:01.00]Hi", yrcPayload.fallbackContent)
        assertEquals("[00:01.00]hello", yrcPayload.fallbackTranslation)

        val lrc = client.classifyLyricResponse(
            JSONObject("""{"code":200,"lrc":{"lyric":"[00:02.00]LRC"},"tlyric":{"lyric":"[00:02.00]译"}}"""),
        )
        assertTrue(lrc is NeteaseLyricResult.Success)
        assertEquals("lrc", (lrc as NeteaseLyricResult.Success).payload.format)
        assertEquals("[00:02.00]译", lrc.payload.translation)

        assertEquals(
            NeteaseLyricResult.NeedPluginFallback("rich_lyric_unsupported"),
            client.classifyLyricResponse(
                JSONObject("""{"code":200,"lrc":{"lyric":"{\"t\":1,\"c\":[]}"}}"""),
            ),
        )
        assertEquals(
            NeteaseLyricResult.NeedPluginFallback("empty_lyrics"),
            client.classifyLyricResponse(JSONObject("""{"code":200,"lrc":{"lyric":""}}""")),
        )
        assertEquals(
            NeteaseLyricResult.NeedPluginFallback("api_code_403"),
            client.classifyLyricResponse(JSONObject("""{"code":403,"msg":"forbidden"}""")),
        )
        assertEquals(
            NeteaseLyricResult.TransientError("api_code_502", 502),
            client.classifyLyricResponse(JSONObject("""{"code":502,"msg":"bad gateway"}""")),
        )
    }

    @Test
    fun classifiesMixedMetadataLrcAndKeepsRawContentParseable() {
        val client = NeteaseEapiClient(OkHttpClient(), { emptyMap() })
        val mixedLrc = """
            {"t":0,"c":[{"tx":"作词: "},{"tx":"別野加奈"}]}
            {"t":1000,"c":[{"tx":"作曲: "},{"tx":"別野加奈"}]}
            [00:01.481]君に何かを伝えたい
            [00:04.000]次の歌詞
        """.trimIndent()
        val result = client.classifyLyricResponse(
            JSONObject()
                .put("code", 200)
                .put("lrc", JSONObject().put("lyric", mixedLrc)),
        )

        assertTrue(result is NeteaseLyricResult.Success)
        val payload = (result as NeteaseLyricResult.Success).payload
        assertEquals("lrc", payload.format)
        assertEquals(mixedLrc, payload.content)

        val marks = NativeLyricParser.parse(payload, durationMs = 9_000L)
        assertEquals(2, marks.size)
        assertEquals(1_481L, marks[0].startTime)
        assertEquals("君に何かを伝えたい", marks[0].text)
        assertEquals(4_000L, marks[1].startTime)
        assertEquals("次の歌詞", marks[1].text)
    }

    @Test
    fun classifiesMixedMetadataYrcAndRetainsLrcFallback() {
        val client = NeteaseEapiClient(OkHttpClient(), { emptyMap() })
        val mixedYrc = """
            {"t":0,"c":[{"tx":"作词: "},{"tx":"別野加奈"}]}
            {"c":[{"tx":"作曲: "},{"tx":"別野加奈"}]}
            [1000,1000](1000,500,0)你(1500,500,0)好
        """.trimIndent()
        val lrc = "[00:01.00]Fallback"
        val ytlrc = "[00:01.00]你好"
        val tlyric = "[00:01.00]hello"
        val result = client.classifyLyricResponse(
            JSONObject()
                .put("code", 200)
                .put("yrc", JSONObject().put("lyric", mixedYrc))
                .put("lrc", JSONObject().put("lyric", lrc))
                .put("ytlrc", JSONObject().put("lyric", ytlrc))
                .put("tlyric", JSONObject().put("lyric", tlyric)),
        )

        assertTrue(result is NeteaseLyricResult.Success)
        val payload = (result as NeteaseLyricResult.Success).payload
        assertEquals("yrc", payload.format)
        assertEquals(mixedYrc, payload.content)
        assertEquals(lrc, payload.fallbackContent)
        assertEquals(ytlrc, payload.translation)
        assertEquals(tlyric, payload.fallbackTranslation)

        val marks = NativeLyricParser.parse(payload, durationMs = 5_000L)
        assertEquals(1, marks.size)
        assertEquals(1_000L, marks[0].startTime)
        assertEquals("你好", marks[0].text)
    }

    @Test
    fun rejectsMetadataOnlyPlainTextAndMalformedTimelines() {
        val client = NeteaseEapiClient(OkHttpClient(), { emptyMap() })
        val metadataOnly =
            """{"t":0,"c":[{"tx":"作词: "},{"tx":"別野加奈"}]}""" +
                "\n" +
                """{"t":1000,"c":[{"tx":"作曲: "},{"tx":"別野加奈"}]}"""

        assertEquals(
            NeteaseLyricResult.NeedPluginFallback("rich_lyric_unsupported"),
            client.classifyLyricResponse(
                JSONObject()
                    .put("code", 200)
                    .put("lrc", JSONObject().put("lyric", metadataOnly)),
            ),
        )
        assertEquals(
            NeteaseLyricResult.NeedPluginFallback("rich_lyric_unsupported"),
            client.classifyLyricResponse(
                JSONObject()
                    .put("code", 200)
                    .put("lrc", JSONObject().put("lyric", "作词: 別野加奈\n作曲: 別野加奈")),
            ),
        )
        assertEquals(
            NeteaseLyricResult.NeedPluginFallback("rich_lyric_unsupported"),
            client.classifyLyricResponse(
                JSONObject()
                    .put("code", 200)
                    .put("yrc", JSONObject().put("lyric", "[1000,1000]not word timed")),
            ),
        )
    }

    @Test
    fun executesLyricRequestAndHandlesHttpErrorsBoundedBodyAndCancellation() {
        var capturedUrl = ""
        var capturedUa = ""
        var capturedBody = ""
        val client = clientWithResponse(
            code = 200,
            body = """{"code":200,"lrc":{"lyric":"[00:01.00]Hello"}}""",
        ) { request ->
            capturedUrl = request.url.toString()
            capturedUa = request.header("User-Agent").orEmpty()
            val buffer = okio.Buffer()
            request.body?.writeTo(buffer)
            capturedBody = buffer.readUtf8()
        }
        val eapi = NeteaseEapiClient(client, { mapOf("MUSIC_U" to "token") }, clock = { 1_700_000_000_000L })
        val result = eapi.resolveLyric("202369", NativeResolveConfig(enabled = true, deviceId = "dev"))
        assertTrue(result is NeteaseLyricResult.Success)
        assertEquals("[00:01.00]Hello", (result as NeteaseLyricResult.Success).payload.content)
        assertEquals("https://interfacepc.music.163.com/eapi/song/lyric/v1", capturedUrl)
        assertEquals(NeteaseEapiClient.EAPI_USER_AGENT, capturedUa)
        assertTrue(capturedBody.startsWith("params="))

        val forbidden = NeteaseEapiClient(
            clientWithResponse(403, "forbidden"),
            { emptyMap() },
        ).resolveLyric("202369", NativeResolveConfig(enabled = true))
        assertEquals(NeteaseLyricResult.NeedPluginFallback("http_403"), forbidden)

        val serverError = NeteaseEapiClient(
            clientWithResponse(503, "busy"),
            { emptyMap() },
        ).resolveLyric("202369", NativeResolveConfig(enabled = true))
        assertEquals(NeteaseLyricResult.TransientError("http_503", 503), serverError)

        val tooLarge = ByteArray(1024 * 1024 + 64) { 'x'.code.toByte() }.toString(Charsets.UTF_8)
        val oversized = NeteaseEapiClient(
            clientWithResponse(200, tooLarge),
            { emptyMap() },
        ).resolveLyric("202369", NativeResolveConfig(enabled = true))
        assertEquals(NeteaseLyricResult.NeedPluginFallback("response_too_large"), oversized)

        val cancelled = AtomicBoolean(false)
        val cancelledResult = NeteaseEapiClient(
            clientWithResponse(200, """{"code":200,"lrc":{"lyric":"[00:01.00]No"}}"""),
            { emptyMap() },
        ).resolveLyric(
            trackId = "202369",
            config = NativeResolveConfig(enabled = true),
            isCancelled = { cancelled.get() },
        )
        assertTrue(cancelledResult is NeteaseLyricResult.Success)
        cancelled.set(true)
        val preCancelled = NeteaseEapiClient(
            clientWithResponse(200, "{}"),
            { emptyMap() },
        ).resolveLyric(
            trackId = "202369",
            config = NativeResolveConfig(enabled = true),
            isCancelled = { cancelled.get() },
        )
        assertEquals(NeteaseLyricResult.Cancelled("before_request"), preCancelled)

        val ioError = OkHttpClient.Builder()
            .addInterceptor { throw IOException("socket timeout") }
            .build()
        assertEquals(
            NeteaseLyricResult.TransientError("socket timeout"),
            NeteaseEapiClient(ioError, { emptyMap() }).resolveLyric(
                "202369",
                NativeResolveConfig(enabled = true),
            ),
        )
        assertEquals(
            NeteaseLyricResult.NeedPluginFallback("invalid_track_id"),
            NeteaseEapiClient(ioError, { emptyMap() }).resolveLyric(
                "not-a-number",
                NativeResolveConfig(enabled = true),
            ),
        )
        assertNull(
            NeteaseEapiCrypto.parseEapiResponseBody("not json", null),
        )
    }
}
