package com.splayer.next.plugins

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URLDecoder
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * 网易云心动模式主/备接口参数对齐、JSON 解析与严格失败分类测试
 */
class NeteaseHeartModeApiTest {
    private data class CapturedRequest(
        val url: String,
        val payload: JSONObject,
    )

    private fun decryptCbcBase64(cipherBase64: String, key: String, iv: String): String {
        val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
        cipher.init(
            Cipher.DECRYPT_MODE,
            SecretKeySpec(key.toByteArray(Charsets.UTF_8), "AES"),
            IvParameterSpec(iv.toByteArray(Charsets.UTF_8)),
        )
        return String(cipher.doFinal(Base64.getDecoder().decode(cipherBase64)), Charsets.UTF_8)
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
        return ""
    }

    private fun createApi(
        responseCode: Int,
        responseBody: String,
        captured: MutableList<CapturedRequest>,
    ): NeteaseHeartModeApi {
        val fixedSecret = "FixedSecretKey12"
        val mockClient = OkHttpClient.Builder()
            .addInterceptor { chain ->
                val request = chain.request()
                val buffer = Buffer()
                request.body?.writeTo(buffer)
                val formBody = buffer.readUtf8()
                val params = URLDecoder.decode(formField(formBody, "params"), "UTF-8")
                captured.add(
                    CapturedRequest(
                        url = request.url.toString(),
                        payload = JSONObject(decryptWeapiParams(params, fixedSecret)),
                    ),
                )
                Response.Builder()
                    .request(request)
                    .protocol(Protocol.HTTP_1_1)
                    .code(responseCode)
                    .message("mock")
                    .body(responseBody.toResponseBody("text/plain".toMediaType()))
                    .build()
            }
            .build()
        val client = NeteaseWeapiClient(
            client = mockClient,
            cookiesProvider = { mapOf("__csrf" to "csrf-token") },
            deviceIdProvider = { "dev-test" },
            nuidProvider = { "nuid-test" },
            clock = { 1_700_000_000_000L },
            secretKeyProvider = { fixedSecret },
            randomLettersProvider = { "abcdef" },
        )
        return NeteaseHeartModeApi(client)
    }

    @Test
    fun fetchesMoreRcmdWithAlignedPayloadAndKeepsAlgMapSemantics() {
        val captured = mutableListOf<CapturedRequest>()
        val response = """
            {
              "code": 200,
              "data": {
                "songList": [
                  {
                    "id": 2001,
                    "name": "晴天",
                    "dt": 269000,
                    "fee": 1,
                    "alg": "songAlg",
                    "ar": [{"id": 1, "name": "周杰伦"}],
                    "al": {"id": 9, "name": "叶惠美", "picUrl": "https://p1.music.126.net/a.jpg"}
                  },
                  {
                    "id": 2002,
                    "name": "夜曲",
                    "dt": 226000,
                    "ar": [{"id": 2, "name": "周杰伦"}],
                    "al": {"id": 10, "name": "十一月的萧邦", "picUrl": "https://p2.music.126.net/b.jpg?param=100y100"}
                  }
                ],
                "algMap": {"2001": "mapAlg1", "2002": "mapAlg2"}
              }
            }
        """.trimIndent()
        val api = createApi(200, response, captured)

        val result = api.fetchMoreRcmd(listOf("1000", "1001"), "1000")
        assertTrue(result is HeartRcmdResult.Tracks)
        val tracks = (result as HeartRcmdResult.Tracks).tracks
        assertEquals(2, tracks.size)
        assertEquals("2001", tracks[0].id)
        assertEquals("晴天", tracks[0].title)
        assertEquals(269_000L, tracks[0].durationMs)
        assertEquals(1, tracks[0].fee)
        assertTrue(tracks[0].moreRcmd)
        assertEquals("mapAlg1", tracks[0].algorithm)
        assertNull(tracks[0].recommended)
        assertEquals("周杰伦", tracks[0].artists.single().name)
        assertEquals("叶惠美", tracks[0].album?.name)
        assertEquals("https://p1.music.126.net/a.jpg?param=300y300", tracks[0].coverUrl)
        assertEquals("netease||0|||2001", tracks[0].itemKey())
        assertTrue(tracks[1].moreRcmd)
        assertEquals("mapAlg2", tracks[1].algorithm)
        assertEquals(
            "https://p2.music.126.net/b.jpg?param=100y100",
            tracks[1].coverUrl,
        )

        val request = captured.single()
        assertEquals("https://music.163.com/weapi/homepage/more/rcmd/song", request.url)
        assertEquals("curlist_more_rcmd", request.payload.getString("source"))
        assertEquals("1000", request.payload.getString("currentPlaySongId"))
        val songIds = request.payload.getJSONArray("songIds")
        assertEquals(2, songIds.length())
        assertEquals("1000", songIds.getString(0))
        assertEquals("1001", songIds.getString(1))
        assertEquals("csrf-token", request.payload.getString("csrf_token"))
        assertFalse(request.payload.getBoolean("e_r"))

        // algMap 缺失时回退曲目自身 alg 字段
        val ownAlgCaptured = mutableListOf<CapturedRequest>()
        val ownAlgApi = createApi(
            200,
            """{"code":200,"data":{"songList":[{"id":2003,"name":"稻香","dt":223000,"alg":"ownAlg","ar":[],"al":null}]}}""",
            ownAlgCaptured,
        )
        val ownAlgResult = ownAlgApi.fetchMoreRcmd(listOf("1000"), "1000")
        val ownAlgTrack = (ownAlgResult as HeartRcmdResult.Tracks).tracks.single()
        assertEquals("ownAlg", ownAlgTrack.algorithm)
        assertTrue(ownAlgTrack.moreRcmd)
    }

    @Test
    fun parsesIntelligenceListFallbackAndSkipsWhenPlaylistMissing() {
        val captured = mutableListOf<CapturedRequest>()
        val response = """
            {
              "code": 200,
              "data": [
                {
                  "id": 2001,
                  "recommended": true,
                  "alg": "AI_REC",
                  "songInfo": {
                    "id": 2001,
                    "name": "推荐歌曲",
                    "dt": 210000,
                    "ar": [{"id": 3, "name": "歌手甲"}],
                    "al": {"id": 11, "name": "专辑甲", "picUrl": "https://p1.music.126.net/c.jpg"}
                  }
                },
                {"id": 2002, "recommended": false, "songInfo": null},
                {
                  "id": 2003,
                  "recommended": false,
                  "songInfo": {"id": 2003, "name": "第二首", "dt": 200000, "ar": [], "al": null}
                }
              ]
            }
        """.trimIndent()
        val api = createApi(200, response, captured)

        val result = api.fetchIntelligenceList("1000", "fromPlayAll", "playlist-456", "1001", 7)
        assertTrue(result is HeartRcmdResult.Tracks)
        val tracks = (result as HeartRcmdResult.Tracks).tracks
        assertEquals(2, tracks.size)
        assertEquals("2001", tracks[0].id)
        assertEquals(true, tracks[0].recommended)
        assertEquals("AI_REC", tracks[0].algorithm)
        assertFalse(tracks[0].moreRcmd)
        assertEquals(false, tracks[1].recommended)
        assertNull(tracks[1].algorithm)
        assertFalse(tracks[1].moreRcmd)

        val request = captured.single()
        assertEquals("https://music.163.com/weapi/playmode/intelligence/list", request.url)
        assertEquals("1000", request.payload.getString("songId"))
        assertEquals("fromPlayAll", request.payload.getString("type"))
        assertEquals("playlist-456", request.payload.getString("playlistId"))
        assertEquals("1001", request.payload.getString("startMusicId"))
        assertEquals(7, request.payload.getInt("count"))

        // playlistId 缺失时不发请求、不加曲目
        captured.clear()
        val skipped = api.fetchIntelligenceList("1000", "fromPlayAll", "", "1001", 7)
        assertEquals(HeartRcmdResult.Empty, skipped)
        assertTrue(captured.isEmpty())

        // startMusicId 缺省回退当前曲目 ID，type 缺省回退 fromPlayOne
        val defaultsCaptured = mutableListOf<CapturedRequest>()
        val defaultsApi = createApi(200, """{"code":200,"data":[]}""", defaultsCaptured)
        defaultsApi.fetchIntelligenceList("1000", "", "playlist-456", "", 3)
        val defaultPayload = defaultsCaptured.single().payload
        assertEquals("fromPlayOne", defaultPayload.getString("type"))
        assertEquals("1000", defaultPayload.getString("startMusicId"))
        assertEquals(3, defaultPayload.getInt("count"))
    }

    @Test
    fun classifiesEmptyHtmlNotLoggedInRateLimitAndServerErrorsStrictly() {
        val emptyCaptured = mutableListOf<CapturedRequest>()
        val emptyApi = createApi(200, """{"code":200,"data":{"songList":[]}}""", emptyCaptured)
        assertEquals(HeartRcmdResult.Empty, emptyApi.fetchMoreRcmd(listOf("1000"), "1000"))
        val emptyFallback = emptyApi.fetchIntelligenceList("1000", "fromPlayAll", "pl", "1000", 5)
        // 同一 mock 返回 songList 结构，不属于 data 数组，按空结果处理
        assertEquals(HeartRcmdResult.Empty, emptyFallback)

        val htmlCaptured = mutableListOf<CapturedRequest>()
        val htmlApi = createApi(200, "<html><body>502 Bad Gateway</body></html>", htmlCaptured)
        val htmlResult = htmlApi.fetchMoreRcmd(listOf("1000"), "1000")
        assertTrue(htmlResult is HeartRcmdResult.Failure)
        val htmlFailure = htmlResult as HeartRcmdResult.Failure
        assertEquals("invalid:non_json_body", htmlFailure.reason)
        assertFalse(htmlFailure.retryable)

        val textCaptured = mutableListOf<CapturedRequest>()
        val textApi = createApi(200, "error: rate limited", textCaptured)
        val textResult = textApi.fetchMoreRcmd(listOf("1000"), "1000")
        assertTrue(textResult is HeartRcmdResult.Failure)
        assertFalse((textResult as HeartRcmdResult.Failure).retryable)

        val loginCaptured = mutableListOf<CapturedRequest>()
        val loginApi = createApi(200, """{"code":301,"msg":"需要登录"}""", loginCaptured)
        val loginResult = loginApi.fetchMoreRcmd(listOf("1000"), "1000")
        assertEquals(HeartRcmdResult.Failure("not_logged_in_301", false, 301), loginResult)

        val rateCaptured = mutableListOf<CapturedRequest>()
        val rateApi = createApi(429, """{"code":429,"msg":"too many requests"}""", rateCaptured)
        val rateResult = rateApi.fetchMoreRcmd(listOf("1000"), "1000")
        assertTrue(rateResult is HeartRcmdResult.Failure)
        assertTrue((rateResult as HeartRcmdResult.Failure).retryable)

        val serverCaptured = mutableListOf<CapturedRequest>()
        val serverApi = createApi(503, "Service Unavailable", serverCaptured)
        val serverResult = serverApi.fetchMoreRcmd(listOf("1000"), "1000")
        assertTrue(serverResult is HeartRcmdResult.Failure)
        val serverFailure = serverResult as HeartRcmdResult.Failure
        assertEquals("transient:http_503", serverFailure.reason)
        assertTrue(serverFailure.retryable)

        // 结构不合法的 songList 视作空结果，不能把字符串当推荐列表
        val malformedCaptured = mutableListOf<CapturedRequest>()
        val malformedApi = createApi(
            200,
            """{"code":200,"data":{"songList":"not-a-list"}}""",
            malformedCaptured,
        )
        assertEquals(HeartRcmdResult.Empty, malformedApi.fetchMoreRcmd(listOf("1000"), "1000"))
    }
}
