package com.splayer.next.plugins.quickjs

import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * PR-2B 原生 QuickJS 插件沙箱离线仪器测试
 *
 * 仅使用零网络脚本与本地策略校验，不在设备上依赖外网服务或覆写正式包数据
 */
@RunWith(AndroidJUnit4::class)
class NativePluginSandboxInstrumentedTest {

    @Test
    fun evaluatesSplayerAndLxOfflinePluginsAndEnforcesSsrfAndTimeout() = runBlocking {
        val anonymous = OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES).build()
        val script = """
            splayer.register({
              sources: { wy: { name: "WY", actions: ["musicUrl"] } }
            });
            splayer.on("musicUrl", async (req) => ({
              url: "https://cdn.example.com/" + req.musicInfo.songmid + ".flac",
              quality: req.quality
            }));
        """.trimIndent()

        NativePluginSandbox.createAnonymous(
            anonymousClient = anonymous,
            storage = InMemoryNativePluginStorage(),
            budget = PluginSandboxBudget(scriptTimeoutMs = 500L),
        ).use { sandbox ->
            val loaded = sandbox.loadPlugin(PluginScriptSpec("inst.wy", script))
            assertTrue(loaded is PluginSandboxResult.Success)
            val resolved = sandbox.invokeMusicUrl(
                pluginId = "inst.wy",
                source = "wy",
                quality = "lossless",
                musicInfo = JSONObject().put("songmid", "42"),
            ) as PluginSandboxResult.Success
            assertEquals("https://cdn.example.com/42.flac", resolved.value.url)

            assertNull(PluginUrlPolicy.normalizePluginMediaUrl("https://127.0.0.1/a.mp3"))
            assertNull(PluginUrlPolicy.normalizePluginMediaUrl("https://[2001:db8::1]/a.mp3"))

            val timeout = sandbox.loadPlugin(PluginScriptSpec("inst.loop", "while (true) {}"))
            assertEquals(
                PluginSandboxFailureReason.TIMEOUT,
                (timeout as PluginSandboxResult.Failure).reason,
            )
        }
    }
}
