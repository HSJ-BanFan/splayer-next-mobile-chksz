package com.splayer.next.plugins.quickjs

import com.splayer.next.plugins.NativeResolveConfig
import com.splayer.next.plugins.NativeTrackPluginInfo
import com.splayer.next.plugins.NativeTrackStub
import kotlinx.coroutines.runBlocking
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 原生插件 `musicLyric` 兜底解析与 LX 动作映射测试
 */
class NativePluginLyricResolverTest {
    private fun newSandbox(): NativePluginSandbox {
        val anonymousBase = OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES).build()
        val httpClient = PluginHttpClient(
            baseAnonymousClient = anonymousBase,
            dns = Dns.SYSTEM,
            requestUrlValidator = { it.toHttpUrl() },
            redirectValidator = { _, _ -> },
        )
        return NativePluginSandbox(httpClient = httpClient, storage = InMemoryNativePluginStorage())
    }

    private fun stub(
        platform: String,
        trackId: String,
        mediaId: String = "media-$platform-$trackId",
        source: String = platform,
        pluginInfo: NativeTrackPluginInfo? = null,
    ): NativeTrackStub = NativeTrackStub(
        mediaId = mediaId,
        itemKey = "$platform:$trackId",
        trackId = trackId,
        platform = platform,
        title = "Title",
        artist = "Artist",
        album = "Album",
        durationMs = 180_000L,
        coverUrl = null,
        localUrl = null,
        queueIndex = 0,
        source = source,
        pluginInfo = pluginInfo,
    )

    @Test
    fun resolvesSplayerPluginLyricsForMultiPlatformAndPluginSource() {
        val script = """
            splayer.register({
              sources: {
                tx: { name: "QQ", actions: ["musicUrl", "musicLyric"] },
                wy: { name: "WY", actions: ["musicLyric"] }
              }
            });
            splayer.on("musicLyric", async (req) => {
              if (req.source === "tx") {
                return { lyric: "[00:01.00]QQ lyric", tlyric: "[00:01.00]QQ 译" };
              }
              if (req.source === "wy") {
                return {
                  lyric: "[00:01.00]WY LRC",
                  awlyric: "[1000,1000](1000,500,0)Hi",
                  tlyric: "[00:01.00]WY 译"
                };
              }
              return null;
            });
        """.trimIndent()
        val sandbox = newSandbox()
        val resolver = NativePluginUrlResolver(
            sandbox = sandbox,
            pluginsProvider = { listOf(PluginScriptSpec(pluginId = "lyric.test", source = script)) },
        )
        try {
            val config = NativeResolveConfig(enabled = true)
            val qq = resolver.resolveLyric(stub("qqmusic", "songmid-1", source = "qqmusic"), config)
            assertTrue(qq is NativePluginLyricOutcome.Success)
            val qqPayload = (qq as NativePluginLyricOutcome.Success).payload
            assertEquals("[00:01.00]QQ lyric", qqPayload.content)
            assertEquals("lrc", qqPayload.format)
            assertEquals("[00:01.00]QQ 译", qqPayload.translation)
            assertNull(qqPayload.fallbackContent)

            val wy = resolver.resolveLyric(stub("netease", "123456"), config)
            assertTrue(wy is NativePluginLyricOutcome.Success)
            val wyPayload = (wy as NativePluginLyricOutcome.Success).payload
            assertEquals("[1000,1000](1000,500,0)Hi", wyPayload.content)
            assertEquals("yrc", wyPayload.format)
            assertEquals("[00:01.00]WY LRC", wyPayload.fallbackContent)
            assertEquals("[00:01.00]WY 译", wyPayload.translation)

            val pluginSource = stub(
                platform = "plugin",
                trackId = "song-1",
                source = "plugin",
                pluginInfo = NativeTrackPluginInfo(pluginId = "lyric.test", source = "tx"),
            )
            val plugin = resolver.resolveLyric(pluginSource, config)
            assertTrue(plugin is NativePluginLyricOutcome.Success)
            assertEquals(
                "[00:01.00]QQ lyric",
                (plugin as NativePluginLyricOutcome.Success).payload.content,
            )
        } finally {
            resolver.release()
        }
    }

    @Test
    fun resolvesLxLyricActionThroughMusicLyricBridge() {
        val lxScript = """
            const { EVENT_NAMES, on, send } = globalThis.lx;
            on(EVENT_NAMES.request, ({ source, action }) => {
              if (action === "lyric") return { lyric: "[00:02.00]LX lyric", tlyric: "[00:02.00]LX 译" };
              throw new Error("unsupported action: " + action);
            });
            send(EVENT_NAMES.inited, {
              sources: { tx: { name: "QQ", actions: ["lyric"], qualitys: ["128k"] } }
            });
        """.trimIndent()
        val sandbox = newSandbox()
        val resolver = NativePluginUrlResolver(
            sandbox = sandbox,
            pluginsProvider = { listOf(PluginScriptSpec(pluginId = "lx.lyric", source = lxScript)) },
        )
        try {
            val result = resolver.resolveLyric(
                stub("qqmusic", "songmid-2", source = "qqmusic"),
                NativeResolveConfig(enabled = true),
            )
            assertTrue("LX lyric 动作应映射到 musicLyric: $result", result is NativePluginLyricOutcome.Success)
            val payload = (result as NativePluginLyricOutcome.Success).payload
            assertEquals("[00:02.00]LX lyric", payload.content)
            assertEquals("[00:02.00]LX 译", payload.translation)
        } finally {
            resolver.release()
        }
    }

    @Test
    fun returnsStructuredFallbacksForUnsupportedPlatformNoPluginEmptyAndDisabled() {
        val sandbox = newSandbox()
        val script = """
            splayer.register({ sources: { tx: { name: "QQ", actions: ["musicLyric"] } } });
            splayer.on("musicLyric", async () => ({ lyric: "" }));
        """.trimIndent()
        val resolver = NativePluginUrlResolver(
            sandbox = sandbox,
            pluginsProvider = { listOf(PluginScriptSpec(pluginId = "empty.lyric", source = script)) },
        )
        try {
            val disabled = resolver.resolveLyric(
                stub("qqmusic", "1", source = "qqmusic"),
                NativeResolveConfig(enabled = false),
            )
            assertEquals(NativePluginLyricOutcome.NeedPluginFallback("config_disabled"), disabled)

            val unsupported = resolver.resolveLyric(
                stub("unknown-platform", "1"),
                NativeResolveConfig(enabled = true),
            )
            assertEquals(
                NativePluginLyricOutcome.NeedPluginFallback("unsupported_platform_unknown-platform"),
                unsupported,
            )

            val noPlugin = resolver.resolveLyric(
                stub("kugou", "hash-1", source = "kugou"),
                NativeResolveConfig(enabled = true),
            )
            assertEquals(
                NativePluginLyricOutcome.NeedPluginFallback("no_plugin_for_kugou"),
                noPlugin,
            )

            val empty = resolver.resolveLyric(
                stub("qqmusic", "2", source = "qqmusic"),
                NativeResolveConfig(enabled = true),
            )
            assertTrue(empty is NativePluginLyricOutcome.NeedPluginFallback)
        } finally {
            resolver.release()
        }
    }
}
