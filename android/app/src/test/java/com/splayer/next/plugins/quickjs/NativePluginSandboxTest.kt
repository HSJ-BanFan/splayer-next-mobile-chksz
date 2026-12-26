package com.splayer.next.plugins.quickjs

import com.splayer.next.plugins.NATIVE_JIT_JS_GRACE_MS
import com.splayer.next.plugins.NativeCancellable
import com.splayer.next.plugins.NativeMainScheduler
import com.splayer.next.plugins.NativeQueueSnapshot
import com.splayer.next.plugins.NativeReplenishPlayerBridge
import com.splayer.next.plugins.NativeResolveConfig
import com.splayer.next.plugins.NativeResolvedWindowItem
import com.splayer.next.plugins.NativeTrackQueue
import com.splayer.next.plugins.NativeTrackPluginInfo
import com.splayer.next.plugins.NativeTrackStub
import com.splayer.next.plugins.NativeWindowReplenisher
import com.splayer.next.plugins.NeteaseResolveResult
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.InetSocketAddress
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicInteger

/**
 * [NativePluginSandbox]、[NativePluginResultCache]、[NativePluginLoader] 与后台 JIT 接入离线单测
 *
 * 直接驱动真实 QuickJS 引擎验证 SPlayer 协议、LX 兼容层、宿主回调、安全限制、超时/内存/取消与补窗集成
 */
class NativePluginSandboxTest {
    private lateinit var server: HttpServer
    private var port: Int = 0
    private val anonymousBase: OkHttpClient =
        OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES).build()

    @Before
    fun setUp() {
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        port = server.address.port
        server.createContext("/lx-api") { exchange ->
            val body = """{"url":"https://cdn.example.com/lx-track.flac","quality":"lossless"}"""
                .toByteArray(Charsets.UTF_8)
            exchange.responseHeaders.add("Content-Type", "application/json")
            exchange.responseHeaders.add("Set-Cookie", "LEAK=1")
            exchange.sendResponseHeaders(200, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        server.createContext("/delayed-api") { exchange ->
            Thread.sleep(350L)
            val body = """{"url":"https://cdn.example.com/delayed.flac"}""".toByteArray(Charsets.UTF_8)
            exchange.responseHeaders.add("Content-Type", "application/json")
            exchange.sendResponseHeaders(200, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        server.start()
    }

    @After
    fun tearDown() {
        server.stop(0)
    }

    private fun testHttpClient(budget: PluginSandboxBudget = PluginSandboxBudget()): PluginHttpClient =
        PluginHttpClient(
            baseAnonymousClient = anonymousBase,
            budget = budget,
            dns = Dns.SYSTEM,
            requestUrlValidator = { it.toHttpUrl() },
            redirectValidator = { _, _ -> },
        )

    @Test
    fun loadsBundledChkszScriptAndExposesExpectedSourcesAndActions() = runBlocking {
        val chkszFile = resolveRepoFile("src/platform/android/builtin-plugins/chksz.splayer-source.js")
        assertTrue("未找到 ChKSz 源码: ${chkszFile.absolutePath}", chkszFile.isFile)
        val storage = InMemoryNativePluginStorage()

        NativePluginSandbox(httpClient = testHttpClient(), storage = storage).use { sandbox ->
            val loaded = sandbox.loadPlugin(
                PluginScriptSpec(
                    pluginId = "chksz.splayer-source",
                    source = chkszFile.readText(Charsets.UTF_8),
                    fileName = chkszFile.name,
                    userSettings = mapOf("apiKey" to "demo-key"),
                ),
            )
            assertTrue("ChKSz 应加载成功: $loaded", loaded is PluginSandboxResult.Success)
            val info = (loaded as PluginSandboxResult.Success).value
            assertEquals(setOf("wy", "tx", "kg"), info.sources.keys)
            assertTrue("musicUrl" in info.registeredActions)
            assertTrue("musicSearch" in info.registeredActions)
            assertTrue("musicLyric" in info.registeredActions)
            assertTrue("musicPic" in info.registeredActions)
            assertTrue(info.settingsCount > 0)
            assertTrue(info.memoryUsedBytes > 0L)
        }
    }

    @Test
    fun supportsSplayerProtocolActionsStorageSettingsAndBlocksDangerousGlobals() = runBlocking {
        val storage = InMemoryNativePluginStorage()
        val logs = mutableListOf<String>()
        val script = """
            splayer.register({
              sources: {
                wy: { name: "网易云", actions: ["musicUrl", "musicSearch", "musicLyric", "musicPic"], qualities: ["hq", "lossless"] }
              },
              settings: [{ key: "apiKey", type: "text", label: "Key", default: "fallback" }]
            });
            splayer.on("musicUrl", async (req) => {
              await splayer.storage.set("lastId", req.musicInfo.songmid);
              const saved = await splayer.storage.get("lastId");
              const md5 = splayer.utils.crypto.md5("hello");
              let fetchBlocked = false;
              try { fetch("https://example.com"); } catch (e) { fetchBlocked = e.code === "PLUGIN_PERMISSION_DENIED"; }
              splayer.log.info("key=" + splayer.getSetting("apiKey") + ",saved=" + saved + ",md5=" + md5 + ",blocked=" + fetchBlocked);
              return { url: "https://cdn.example.com/" + saved + ".flac", quality: req.quality };
            });
            splayer.on("musicSearch", async (req) => ({
              list: [{ id: "101", name: req.keyword, singer: "Tester", durationMs: 180000 }],
              total: 1,
              hasMore: false
            }));
            splayer.on("musicLyric", async () => ({ lyric: "[00:00.00]你好", tlyric: "[00:00.00]Hello" }));
            splayer.on("musicPic", async () => ({ url: "https://cdn.example.com/cover.jpg" }));
        """.trimIndent()

        NativePluginSandbox(
            httpClient = testHttpClient(),
            storage = storage,
            onLog = { _, _, msg -> logs.add(msg) },
        ).use { sandbox ->
            val load = sandbox.loadPlugin(
                PluginScriptSpec(
                    pluginId = "test.splayer",
                    source = script,
                    userSettings = mapOf("apiKey" to "my-secret-key"),
                ),
            )
            assertTrue(load is PluginSandboxResult.Success)

            val urlRes = sandbox.invokeMusicUrl(
                pluginId = "test.splayer",
                source = "wy",
                quality = "lossless",
                musicInfo = JSONObject().put("songmid", "998877"),
            ) as PluginSandboxResult.Success
            assertEquals("https://cdn.example.com/998877.flac", urlRes.value.url)
            assertEquals("lossless", urlRes.value.quality)
            assertEquals("\"998877\"", storage.get("test.splayer", "lastId"))
            assertTrue(logs.any { it.contains("key=my-secret-key") && it.contains("md5=5d41402abc4b2a76b9719d911017c592") && it.contains("blocked=true") })

            val searchRes = sandbox.invokeMusicSearch("test.splayer", "wy", "晴天") as PluginSandboxResult.Success
            assertEquals(1, searchRes.value.list.size)
            assertEquals("101", searchRes.value.list[0].id)

            val lyricRes = sandbox.invokeMusicLyric("test.splayer", "wy", JSONObject().put("id", "101")) as PluginSandboxResult.Success
            assertEquals("[00:00.00]你好", lyricRes.value.lyric)
            assertEquals("[00:00.00]Hello", lyricRes.value.tlyric)

            val picRes = sandbox.invokeMusicPic("test.splayer", "wy", JSONObject().put("id", "101")) as PluginSandboxResult.Success
            assertEquals("https://cdn.example.com/cover.jpg", picRes.value.url)
        }
    }

    @Test
    fun quickJsUrlPolyfillReflectsSearchParamsMutationsAndPreservesBaseResolution() = runBlocking {
        val script = """
            splayer.register({ sources: { wy: { name: "WY", actions: ["musicUrl"] } } });
            splayer.on("musicUrl", async (req) => {
              const mode = String(req.musicInfo.songmid);
              if (mode === "toString") {
                const u = new URL("https://example.com/path?foo=1");
                u.searchParams.set("apikey", "secret");
                return { url: u.toString() };
              }
              if (mode === "href") {
                const u = new URL("https://example.com/path?foo=1");
                u.searchParams.set("apikey", "secret");
                return { url: u.href };
              }
              if (mode === "search") {
                const u = new URL("https://example.com/path?foo=1");
                u.searchParams.set("apikey", "secret");
                return { url: u.search };
              }
              if (mode === "assign") {
                const u = new URL("https://example.com/path?foo=1");
                u.search = "?bar=2";
                return { url: u.toString() + "|" + u.searchParams.get("bar") + "|" + u.search };
              }
              if (mode === "fields") {
                const u = new URL("https://example.com:8443/path?foo=1");
                u.pathname = "/next";
                u.hash = "#seg";
                u.searchParams.append("foo", "2");
                return {
                  url: u.protocol + "|" + u.host + "|" + u.pathname + "|" + u.origin + "|" + u.href
                };
              }
              if (mode === "delete") {
                const u = new URL("https://example.com/path?foo=1&bar=2");
                u.searchParams.delete("foo");
                return { url: u.toString() };
              }
              if (mode === "relative") {
                return { url: new URL("song.flac", "https://example.com/a/b?x=1").toString() };
              }
              if (mode === "root") {
                const u = new URL("/root/song.flac?a=1", "https://example.com/a/b?x=1");
                return { url: u.toString() + "|" + u.origin };
              }
              throw new Error("unknown mode: " + mode);
            });
        """.trimIndent()

        NativePluginSandbox(httpClient = testHttpClient()).use { sandbox ->
            val loaded = sandbox.loadPlugin(PluginScriptSpec(pluginId = "url.polyfill", source = script))
            assertTrue("URL polyfill 测试脚本应加载成功: $loaded", loaded is PluginSandboxResult.Success)
            val invokeUrl: suspend (String) -> String = { mode ->
                val result = sandbox.invokeMusicUrl(
                    pluginId = "url.polyfill",
                    source = "wy",
                    quality = "hq",
                    musicInfo = JSONObject().put("songmid", mode),
                )
                assertTrue("模式 $mode 应返回成功结果: $result", result is PluginSandboxResult.Success)
                (result as PluginSandboxResult.Success).value.url
            }

            assertEquals("https://example.com/path?foo=1&apikey=secret", invokeUrl("toString"))
            assertEquals("https://example.com/path?foo=1&apikey=secret", invokeUrl("href"))
            assertEquals("?foo=1&apikey=secret", invokeUrl("search"))
            assertEquals("https://example.com/path?bar=2|2|?bar=2", invokeUrl("assign"))
            assertEquals(
                "https:|example.com:8443|/next|https://example.com:8443|https://example.com:8443/next?foo=1&foo=2#seg",
                invokeUrl("fields"),
            )
            assertEquals("https://example.com/path?bar=2", invokeUrl("delete"))
            assertEquals("https://example.com/a/song.flac", invokeUrl("relative"))
            assertEquals(
                "https://example.com/root/song.flac?a=1|https://example.com",
                invokeUrl("root"),
            )
        }
    }

    @Test
    fun supportsLxShimInitedRequestCryptoBufferZlibAndActions() = runBlocking {
        val lxScript = """
            const { EVENT_NAMES, on, send, request, utils } = globalThis.lx;
            on(EVENT_NAMES.request, ({ source, action, info }) => {
              if (action === "musicUrl") {
                return new Promise((resolve, reject) => {
                  const hash = utils.crypto.md5("abc");
                  if (hash.length !== 32) return reject(new Error("bad md5"));
                  const b64 = utils.buffer.from("ok").toString("base64");
                  if (b64 !== "b2s=") return reject(new Error("bad b64"));
                  request("http://127.0.0.1:$port/lx-api", { method: "GET" }, (err, resp, body) => {
                    if (err) return reject(err);
                    if (resp.headers["Set-Cookie"] || resp.headers["set-cookie"]) {
                      return reject(new Error("cookie header leaked"));
                    }
                    const parsed = JSON.parse(body);
                    resolve(parsed.url + "?src=" + source + "&q=" + info.type);
                  });
                });
              }
              if (action === "search") {
                return [{ songmid: "tx-1", name: info.keyword, singer: "Jay", interval: 210 }];
              }
              if (action === "lyric") {
                return { lyric: "[00:01.00]LX" };
              }
              if (action === "pic") {
                return "https://cdn.example.com/lx.jpg";
              }
            });
            send(EVENT_NAMES.inited, {
              sources: {
                tx: { name: "QQ", actions: ["musicUrl", "musicSearch", "lyric", "pic"], qualitys: ["128k", "320k", "flac"] }
              }
            });
        """.trimIndent()

        NativePluginSandbox(httpClient = testHttpClient()).use { sandbox ->
            val loaded = sandbox.loadPlugin(PluginScriptSpec(pluginId = "test.lx", source = lxScript))
            assertTrue("LX 脚本应加载成功: $loaded", loaded is PluginSandboxResult.Success)
            val info = (loaded as PluginSandboxResult.Success).value
            assertTrue("tx" in info.sources)
            assertEquals(listOf("test.lx"), sandbox.findPluginIdsFor("tx", "musicUrl"))

            val urlRes = sandbox.invokeMusicUrl(
                pluginId = "test.lx",
                source = "tx",
                quality = "lossless",
                musicInfo = JSONObject().put("songmid", "tx-1"),
            ) as PluginSandboxResult.Success
            assertEquals("https://cdn.example.com/lx-track.flac?src=tx&q=flac", urlRes.value.url)

            val searchRes = sandbox.invokeMusicSearch("test.lx", "tx", "七里香") as PluginSandboxResult.Success
            assertEquals(1, searchRes.value.list.size)
            assertEquals(210_000L, searchRes.value.list[0].durationMs)

            val lyricRes = sandbox.invokeMusicLyric("test.lx", "tx", JSONObject().put("id", "tx-1")) as PluginSandboxResult.Success
            assertEquals("[00:01.00]LX", lyricRes.value.lyric)

            val picRes = sandbox.invokeMusicPic("test.lx", "tx", JSONObject().put("id", "tx-1")) as PluginSandboxResult.Success
            assertEquals("https://cdn.example.com/lx.jpg", picRes.value.url)
        }
    }

    @Test
    fun distinguishesTimeoutMemoryLimitScriptErrorNoResultUnsupportedAndNotReady() = runBlocking {
        // 1. 超时中断
        NativePluginSandbox(
            httpClient = testHttpClient(),
            budget = PluginSandboxBudget(scriptTimeoutMs = 150L),
        ).use { sandbox ->
            val timeoutLoad = sandbox.loadPlugin(PluginScriptSpec(pluginId = "loop", source = "while (true) {}"))
            assertTrue(timeoutLoad is PluginSandboxResult.Failure)
            assertEquals(
                PluginSandboxFailureReason.TIMEOUT,
                (timeoutLoad as PluginSandboxResult.Failure).reason,
            )
        }

        // 2. 内存超限
        NativePluginSandbox(
            httpClient = testHttpClient(),
            budget = PluginSandboxBudget(memoryLimitBytes = 2L * 1024L * 1024L),
        ).use { sandbox ->
            val oomLoad = sandbox.loadPlugin(
                PluginScriptSpec(
                    pluginId = "oom",
                    source = "const a = []; while (true) { a.push(new Array(10000).fill('x')); }",
                ),
            )
            assertTrue(oomLoad is PluginSandboxResult.Failure)
            assertEquals(
                PluginSandboxFailureReason.MEMORY_LIMIT,
                (oomLoad as PluginSandboxResult.Failure).reason,
            )
        }

        // 3. 脚本错误 / 无结果 / 未支持动作 / 未就绪
        NativePluginSandbox(httpClient = testHttpClient()).use { sandbox ->
            val notReady = sandbox.invokeMusicUrl("missing", "wy", "hq", JSONObject())
            assertEquals(
                PluginSandboxFailureReason.NOT_READY,
                (notReady as PluginSandboxResult.Failure).reason,
            )

            val syntaxErr = sandbox.loadPlugin(PluginScriptSpec("bad", "function ( {"))
            assertEquals(
                PluginSandboxFailureReason.SCRIPT_ERROR,
                (syntaxErr as PluginSandboxResult.Failure).reason,
            )

            val loaded = sandbox.loadPlugin(
                PluginScriptSpec(
                    pluginId = "partial",
                    source = """
                        splayer.register({ sources: { wy: { name: "WY", actions: ["musicUrl"] } } });
                        splayer.on("musicUrl", async (req) => {
                          if (req.musicInfo.songmid === "throw") throw new Error("boom");
                          return null;
                        });
                    """.trimIndent(),
                ),
            )
            assertTrue(loaded is PluginSandboxResult.Success)

            val noResult = sandbox.invokeMusicUrl("partial", "wy", "hq", JSONObject().put("songmid", "empty"))
            assertEquals(
                PluginSandboxFailureReason.NO_RESULT,
                (noResult as PluginSandboxResult.Failure).reason,
            )

            val scriptErr = sandbox.invokeMusicUrl("partial", "wy", "hq", JSONObject().put("songmid", "throw"))
            assertEquals(
                PluginSandboxFailureReason.SCRIPT_ERROR,
                (scriptErr as PluginSandboxResult.Failure).reason,
            )

            val unsupported = sandbox.invokeMusicPic("partial", "wy", JSONObject().put("id", "1"))
            assertEquals(
                PluginSandboxFailureReason.ACTION_UNSUPPORTED,
                (unsupported as PluginSandboxResult.Failure).reason,
            )
        }
    }

    @Test
    fun cancelsStaleEpochAndReleasesResourcesCleanly() = runBlocking {
        val script = """
            splayer.register({ sources: { wy: { name: "WY", actions: ["musicUrl"] } } });
            splayer.on("musicUrl", () => new Promise((resolve) => {
              setTimeout(() => resolve({ url: "https://cdn.example.com/slow.mp3" }), 5000);
            }));
        """.trimIndent()

        NativePluginSandbox(
            httpClient = testHttpClient(),
            budget = PluginSandboxBudget(scriptTimeoutMs = 8_000L),
        ).use { sandbox ->
            assertTrue(sandbox.loadPlugin(PluginScriptSpec("slow", script)) is PluginSandboxResult.Success)
            val epoch = sandbox.currentEpoch()
            val pending = async {
                sandbox.invokeMusicUrl("slow", "wy", "hq", JSONObject().put("songmid", "1"), requestEpoch = epoch)
            }
            delay(50L)
            sandbox.cancelActive()
            val result = pending.await()
            assertTrue(result is PluginSandboxResult.Failure)
            assertEquals(
                PluginSandboxFailureReason.CANCELLED,
                (result as PluginSandboxResult.Failure).reason,
            )
        }
    }

    @Test
    fun resultCacheEnforcesBoundedLruAndPositiveNegativeTtl() {
        var now = 1_000L
        val cache = NativePluginResultCache(
            maxEntries = 2,
            positiveTtlMs = 5_000L,
            negativeTtlMs = 1_000L,
            expireMarginMs = 500L,
            clock = { now },
        )

        cache.putHit("a", "https://cdn.example.com/a.mp3", "hq")
        cache.putHit("b", "https://cdn.example.com/b.mp3", "hq")
        assertNotNull(cache.get("a")) // 刷新 a 的 LRU 顺序
        cache.putMiss("c", "no_result") // 淘汰 b
        assertEquals(2, cache.size())
        assertNull(cache.get("b"))
        assertNotNull(cache.get("a"))
        assertTrue(cache.get("c") is NativePluginResultCache.Entry.Miss)

        // 负缓存 TTL 到期
        now += 1_500L
        assertNull(cache.get("c"))
        assertNotNull(cache.get("a"))

        // 远端过期时间提前 expireMarginMs 生效
        cache.putHit("d", "https://cdn.example.com/d.mp3", "hq", remoteExpireAtMs = now + 2_000L)
        now += 1_600L
        assertNull(cache.get("d"))

        cache.clear()
        assertEquals(0, cache.size())
    }

    @Test
    fun integratesPluginFallbackIntoNativeWindowReplenisher() {
        val script = """
            splayer.register({
              sources: {
                wy: { name: "WY", actions: ["musicUrl"] },
                tx: { name: "TX", actions: ["musicUrl"] },
                kg: { name: "KG", actions: ["musicUrl"] }
              }
            });
            splayer.on("musicUrl", async (req) => {
              if (req.musicInfo.songmid === "unsafe") {
                return { url: "http://127.0.0.1/private.mp3" };
              }
              return { url: "https://cdn.example.com/" + req.source + "-" + req.musicInfo.songmid + ".flac" };
            });
        """.trimIndent()

        val sandbox = NativePluginSandbox(httpClient = testHttpClient())
        val resolver = NativePluginUrlResolver(
            sandbox = sandbox,
            pluginsProvider = { listOf(PluginScriptSpec("fallback-src", script)) },
        )
        try {
            val queue = NativeTrackQueue()
            val stubs = listOf(
                makeStub(0, "netease", "100"),
                makeStub(1, "netease", "200"), // EAPI 返回 NeedPluginFallback -> 插件兜底成功
                makeStub(2, "qqmusic", "qq-song"), // 多平台 -> 插件直接解析成功
                makeStub(3, "local", "local-1", localUrl = "file:///storage/1.flac"), // 本地零网络
                makeStub(4, "kugou", "unsafe"), // 插件返回私网 HTTP -> 被 urlPolicy 拒绝并跳过
            )
            queue.update(
                NativeQueueSnapshot(
                    stubs = stubs,
                    currentMediaId = "occ:1:0",
                    currentIndex = 0,
                    playMode = "list",
                    loopWindow = false,
                    generation = 1L,
                ),
            )
            val bridge = TestReplenishBridge(foreground = false, current = "occ:1:0")
            val scheduler = TestMainScheduler()
            val io = TestExecutor()
            val eapiCalls = AtomicInteger(0)

            val replenisher = NativeWindowReplenisher(
                queue = queue,
                bridge = bridge,
                scheduler = scheduler,
                ioExecutor = io,
                resolver = { stub, _ ->
                    eapiCalls.incrementAndGet()
                    NeteaseResolveResult.NeedPluginFallback("vip_required")
                },
                pluginFallbackResolver = resolver,
            )

            assertTrue(replenisher.maybeSchedule("transition"))
            assertEquals(NATIVE_JIT_JS_GRACE_MS, scheduler.lastDelayMs)
            scheduler.runAllDelayed()
            io.runAll()
            scheduler.runAllImmediate()

            assertEquals(1, eapiCalls.get())
            assertEquals(listOf("occ:1:1", "occ:1:2", "occ:1:3"), bridge.tail)
            assertEquals("https://cdn.example.com/wy-200.flac", bridge.appended[0].resolvedUrl)
            assertEquals("https://cdn.example.com/tx-qq-song.flac", bridge.appended[1].resolvedUrl)
            assertEquals("file:///storage/1.flac", bridge.appended[2].resolvedUrl)

            // wantsPlay = false 时不得应用迟到结果
            bridge.wantsPlayFlag = false
            bridge.current = "occ:1:1"
            bridge.tail.clear()
            assertFalse(replenisher.maybeSchedule("transition"))
        } finally {
            resolver.release()
        }
    }

    @Test
    fun loadsEnabledPluginsFromDiskRespectingDisabledAndPermissionPrefs() {
        val tempRoot = java.nio.file.Files.createTempDirectory("splayer-plugin-loader").toFile()
        try {
            val pluginsDir = File(tempRoot, "plugins")
            val scriptsDir = File(pluginsDir, "scripts").apply { mkdirs() }
            File(scriptsDir, "enabled.js").writeText("// enabled")
            File(scriptsDir, "disabled.js").writeText("// disabled")
            File(pluginsDir, "registry.json").writeText(
                JSONObject().put(
                    "plugins",
                    JSONObject()
                        .put("p1", JSONObject().put("name", "P1").put("fileName", "enabled.js").put("apiLevel", 2))
                        .put("p2", JSONObject().put("name", "P2").put("fileName", "disabled.js").put("apiLevel", 2)),
                ).toString(),
            )
            val specs = NativePluginLoader.loadEnabledFromStorage(
                dataRoot = tempRoot,
                prefs = mapOf(
                    "plugins.p1.enabled" to "1",
                    "plugins.p1.settings" to """{"apiKey":"abc"}""",
                    "plugins.p1.permissions" to """{"network":false}""",
                    "plugins.p2.enabled" to "0",
                ),
            )
            assertEquals(1, specs.size)
            assertEquals("p1", specs[0].pluginId)
            assertEquals("abc", specs[0].userSettings["apiKey"])
            assertFalse(specs[0].networkAllowed)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun parsesMultiPlatformAndPluginStubFieldsWithSizeCap() {
        val qqStub = NativeTrackStub.fromJson(
            JSONObject()
                .put("mediaId", "occ:1:0")
                .put("itemKey", "qqmusic:qq-1")
                .put("trackId", "qq-1")
                .put("trackMediaId", "001StrMediaMid")
                .put("trackExtId", "qq-ext")
                .put("albumId", "002AlbumMid")
                .put("platform", "qqmusic")
                .put("source", "qqmusic")
                .put("pluginInfo", JSONObject().put("pluginId", "should-ignore").put("source", "tx")),
        )
        assertNotNull(qqStub)
        assertEquals("001StrMediaMid", qqStub!!.trackMediaId)
        assertEquals("qq-ext", qqStub.trackExtId)
        assertEquals("002AlbumMid", qqStub.albumId)
        assertNull("普通平台不得保留 pluginInfo", qqStub.pluginInfo)

        val oversizedPlugin = NativeTrackStub.fromJson(
            JSONObject()
                .put("mediaId", "occ:1:1")
                .put("itemKey", "plugin:1")
                .put("trackId", "plugin:my%2Eplugin:kw%2Dalt:MUSIC_99")
                .put("platform", "plugin")
                .put("source", "plugin")
                .put(
                    "pluginInfo",
                    JSONObject()
                        .put("pluginId", "my%2Eplugin")
                        .put("source", "kw%2Dalt")
                        .put(
                            "musicInfo",
                            JSONObject()
                                .put("rid", "99")
                                .put("musicrid", "MUSIC_99")
                                .put("extra", JSONObject().put("noise", "x".repeat(3000))),
                        ),
                ),
        )
        assertNotNull(oversizedPlugin?.pluginInfo)
        val infoJson = JSONObject(oversizedPlugin!!.pluginInfo!!.musicInfoJson!!)
        assertEquals("99", infoJson.getString("rid"))
        assertEquals("MUSIC_99", infoJson.getString("musicrid"))
        assertFalse(infoJson.has("extra"))
    }

    @Test
    fun passesMultiPlatformIdentifiersAndDecodedPluginExtraToScript() {
        val script = """
            splayer.register({
              sources: {
                tx: { name: "TX", actions: ["musicUrl"] },
                kg: { name: "KG", actions: ["musicUrl"] },
                mg: { name: "MG", actions: ["musicUrl"] },
                kw: { name: "KW", actions: ["musicUrl"] }
              }
            });
            splayer.on("musicUrl", async (req) => {
              const info = req.musicInfo || {};
              return {
                url: "https://cdn.example.com/" + req.source + ".mp3"
                  + "?mid=" + encodeURIComponent(info.strMediaMid || "")
                  + "&amid=" + encodeURIComponent(info.albumMid || "")
                  + "&hash=" + encodeURIComponent(info.hash || "")
                  + "&aaid=" + encodeURIComponent(info.albumAudioId || "")
                  + "&cid=" + encodeURIComponent(info.copyrightId || "")
                  + "&rid=" + encodeURIComponent(info.rid || "")
                  + "&mrid=" + encodeURIComponent(info.musicrid || "")
                  + "&songId=" + encodeURIComponent(info.songId || "")
              };
            });
        """.trimIndent()

        val sandbox = NativePluginSandbox(httpClient = testHttpClient())
        val resolver = NativePluginUrlResolver(
            sandbox = sandbox,
            pluginsProvider = { listOf(PluginScriptSpec("my.plugin", script)) },
        )
        try {
            val cfg = NativeResolveConfig(enabled = true, level = "lossless")

            val qqRes = resolver.resolve(
                NativeTrackStub(
                    mediaId = "occ:qq",
                    itemKey = "qqmusic:qq1",
                    trackId = "qq1",
                    platform = "qqmusic",
                    title = "QQ",
                    artist = "Artist",
                    album = "Album",
                    durationMs = 200_000L,
                    coverUrl = null,
                    localUrl = null,
                    queueIndex = 0,
                    source = "qqmusic",
                    trackMediaId = "001StrMediaMid",
                    albumId = "002AlbumMid",
                ),
                cfg,
                "platform_qqmusic",
            ) as NeteaseResolveResult.Playable
            assertTrue(qqRes.url, qqRes.url.contains("mid=001StrMediaMid"))
            assertTrue(qqRes.url, qqRes.url.contains("amid=002AlbumMid"))

            val kgHash = "0123456789abcdef0123456789abcdef"
            val kgRes = resolver.resolve(
                NativeTrackStub(
                    mediaId = "occ:kg",
                    itemKey = "kugou:$kgHash",
                    trackId = kgHash,
                    platform = "kugou",
                    title = "KG",
                    artist = "Artist",
                    album = "Album",
                    durationMs = 200_000L,
                    coverUrl = null,
                    localUrl = null,
                    queueIndex = 1,
                    source = "kugou",
                    trackExtId = "kg-audio-id",
                ),
                cfg,
                "platform_kugou",
            ) as NeteaseResolveResult.Playable
            assertTrue(kgRes.url, kgRes.url.contains("hash=$kgHash"))
            assertTrue(kgRes.url, kgRes.url.contains("aaid=kg-audio-id"))

            val mgRes = resolver.resolve(
                NativeTrackStub(
                    mediaId = "occ:mg",
                    itemKey = "migu:mg1",
                    trackId = "mg1",
                    platform = "migu",
                    title = "MG",
                    artist = "Artist",
                    album = "Album",
                    durationMs = 200_000L,
                    coverUrl = null,
                    localUrl = null,
                    queueIndex = 2,
                    source = "migu",
                    trackExtId = "60054701923",
                ),
                cfg,
                "platform_migu",
            ) as NeteaseResolveResult.Playable
            assertTrue(mgRes.url, mgRes.url.contains("cid=60054701923"))

            val kwRes = resolver.resolve(
                NativeTrackStub(
                    mediaId = "occ:kw",
                    itemKey = "kuwo:MUSIC_887766",
                    trackId = "MUSIC_887766",
                    platform = "kuwo",
                    title = "KW",
                    artist = "Artist",
                    album = "Album",
                    durationMs = 200_000L,
                    coverUrl = null,
                    localUrl = null,
                    queueIndex = 3,
                    source = "kuwo",
                    trackExtId = "MUSIC_887766",
                ),
                cfg,
                "platform_kuwo",
            ) as NeteaseResolveResult.Playable
            assertTrue(kwRes.url, kwRes.url.contains("rid=887766"))
            assertTrue(kwRes.url, kwRes.url.contains("mrid=MUSIC_887766"))

            // plugin: 编码三段 + extra 合并
            val pluginRes = resolver.resolve(
                NativeTrackStub(
                    mediaId = "occ:pl",
                    itemKey = "plugin:pl1",
                    trackId = "plugin:my%2Eplugin:kw:MUSIC%5F555",
                    platform = "plugin",
                    title = "PL",
                    artist = "Artist",
                    album = "Album",
                    durationMs = 200_000L,
                    coverUrl = null,
                    localUrl = null,
                    queueIndex = 4,
                    source = "plugin",
                    pluginInfo = NativeTrackPluginInfo(
                        pluginId = "my%2Eplugin",
                        source = "kw",
                        musicInfoJson = JSONObject()
                            .put("id", "555")
                            .put(
                                "extra",
                                JSONObject()
                                    .put("rid", "555")
                                    .put("musicrid", "MUSIC_555")
                                    .put("hash", kgHash),
                            )
                            .toString(),
                    ),
                ),
                cfg,
                "platform_plugin",
            ) as NeteaseResolveResult.Playable
            assertTrue(pluginRes.url, pluginRes.url.contains("rid=555"))
            assertTrue(pluginRes.url, pluginRes.url.contains("mrid=MUSIC_555"))
            assertTrue(pluginRes.url, pluginRes.url.contains("hash=$kgHash"))
        } finally {
            resolver.release()
        }
    }

    @Test
    fun invalidatePluginsUnloadsDisabledOrRemovedPluginSessions() {
        val wyScript = """
            splayer.register({ sources: { wy: { name: "WY", actions: ["musicUrl"] } } });
            splayer.on("musicUrl", async (req) => ({
              url: "https://cdn.example.com/wy-" + req.musicInfo.songmid + ".flac"
            }));
        """.trimIndent()
        val txScript = """
            splayer.register({ sources: { tx: { name: "TX", actions: ["musicUrl"] } } });
            splayer.on("musicUrl", async (req) => ({
              url: "https://cdn.example.com/tx-" + req.musicInfo.songmid + ".flac"
            }));
        """.trimIndent()

        var activeSpecs = listOf(
            PluginScriptSpec("plugin.wy", wyScript),
            PluginScriptSpec("plugin.tx", txScript),
        )
        val sandbox = NativePluginSandbox(httpClient = testHttpClient())
        val resolver = NativePluginUrlResolver(
            sandbox = sandbox,
            pluginsProvider = { activeSpecs },
        )
        try {
            val cfg = NativeResolveConfig(enabled = true)
            val wyStub = makeStub(0, "netease", "1")
            val txStub = makeStub(1, "qqmusic", "2")

            // 初始两个插件均生效
            assertEquals(
                "https://cdn.example.com/wy-1.flac",
                (resolver.resolve(wyStub, cfg, "vip_required") as NeteaseResolveResult.Playable).url,
            )
            assertEquals(
                "https://cdn.example.com/tx-2.flac",
                (resolver.resolve(txStub, cfg, "platform_qqmusic") as NeteaseResolveResult.Playable).url,
            )
            assertEquals(listOf("plugin.tx"), sandbox.findPluginIdsFor("tx", "musicUrl"))

            // 禁用/移除 tx 插件并刷新：旧 tx session 必须被卸载且不再被选中
            activeSpecs = listOf(PluginScriptSpec("plugin.wy", wyScript))
            resolver.invalidatePlugins()
            assertTrue("invalidate 后应立即清空旧会话", sandbox.listLoadedPlugins().isEmpty())
            assertTrue(sandbox.findPluginIdsFor("tx", "musicUrl").isEmpty())

            val txAfter = resolver.resolve(txStub, cfg, "platform_qqmusic")
            assertTrue(txAfter is NeteaseResolveResult.NeedPluginFallback)
            assertEquals("no_plugin_for_qqmusic", (txAfter as NeteaseResolveResult.NeedPluginFallback).reason)
            assertEquals(
                "https://cdn.example.com/wy-1.flac",
                (resolver.resolve(wyStub, cfg, "vip_required") as NeteaseResolveResult.Playable).url,
            )
            assertTrue(sandbox.findPluginIdsFor("tx", "musicUrl").isEmpty())

            // 全部禁用并刷新后不得保留任何旧会话
            activeSpecs = emptyList()
            resolver.invalidatePlugins()
            val wyAfter = resolver.resolve(wyStub, cfg, "vip_required")
            assertTrue(wyAfter is NeteaseResolveResult.NeedPluginFallback)
            assertEquals("no_plugin_for_netease", (wyAfter as NeteaseResolveResult.NeedPluginFallback).reason)
            assertTrue(sandbox.listLoadedPlugins().isEmpty())
        } finally {
            resolver.release()
        }
    }

    @Test
    fun separatesSyncScriptTimeoutFromAsyncActionTimeoutBudget() = runBlocking {
        // 1. 异步 HTTP 等待（350ms）慢于 scriptTimeoutMs（150ms）但快于 actionTimeoutMs（2000ms），必须成功
        val delayedScript = """
            splayer.register({ sources: { wy: { name: "WY", actions: ["musicUrl"] } } });
            splayer.on("musicUrl", async () => {
              const resp = await splayer.request("http://127.0.0.1:$port/delayed-api", { responseType: "json" });
              return { url: resp.body.url };
            });
        """.trimIndent()
        NativePluginSandbox(
            httpClient = testHttpClient(),
            budget = PluginSandboxBudget(scriptTimeoutMs = 150L, actionTimeoutMs = 2_000L),
        ).use { sandbox ->
            assertTrue(sandbox.loadPlugin(PluginScriptSpec("delayed", delayedScript)) is PluginSandboxResult.Success)
            val res = sandbox.invokeMusicUrl("delayed", "wy", "hq", JSONObject().put("songmid", "1"))
            assertTrue("异步网络等待不应被 scriptTimeoutMs 误杀: $res", res is PluginSandboxResult.Success)
            assertEquals("https://cdn.example.com/delayed.flac", (res as PluginSandboxResult.Success).value.url)
        }

        // 2. 动作内同步死循环仍被 scriptTimeoutMs（150ms）及时中断，而非等到 actionTimeoutMs（5000ms）
        val syncLoopScript = """
            splayer.register({ sources: { wy: { name: "WY", actions: ["musicUrl"] } } });
            splayer.on("musicUrl", () => { while (true) {} });
        """.trimIndent()
        NativePluginSandbox(
            httpClient = testHttpClient(),
            budget = PluginSandboxBudget(scriptTimeoutMs = 150L, actionTimeoutMs = 5_000L),
        ).use { sandbox ->
            assertTrue(sandbox.loadPlugin(PluginScriptSpec("syncloop", syncLoopScript)) is PluginSandboxResult.Success)
            val startedAt = System.currentTimeMillis()
            val res = sandbox.invokeMusicUrl("syncloop", "wy", "hq", JSONObject().put("songmid", "1"))
            val elapsed = System.currentTimeMillis() - startedAt
            assertEquals(PluginSandboxFailureReason.TIMEOUT, (res as PluginSandboxResult.Failure).reason)
            assertTrue("同步死循环应按 scriptTimeoutMs 中断，实际耗时=${elapsed}ms", elapsed < 2_500L)
        }

        // 3. 永不 resolve 的 Promise 在 actionTimeoutMs 截止时间超时失败
        val hungScript = """
            splayer.register({ sources: { wy: { name: "WY", actions: ["musicUrl"] } } });
            splayer.on("musicUrl", () => new Promise(() => {}));
        """.trimIndent()
        NativePluginSandbox(
            httpClient = testHttpClient(),
            budget = PluginSandboxBudget(scriptTimeoutMs = 12_000L, actionTimeoutMs = 250L),
        ).use { sandbox ->
            assertTrue(sandbox.loadPlugin(PluginScriptSpec("hung", hungScript)) is PluginSandboxResult.Success)
            // 挂起 Promise 应按 actionTimeoutMs 超时失败
            val startedAt = System.currentTimeMillis()
            val res = sandbox.invokeMusicUrl("hung", "wy", "hq", JSONObject().put("songmid", "1"))
            val elapsed = System.currentTimeMillis() - startedAt
            assertEquals(PluginSandboxFailureReason.TIMEOUT, (res as PluginSandboxResult.Failure).reason)
            assertTrue("挂起 Promise 应按 actionTimeoutMs 超时，实际耗时=${elapsed}ms", elapsed in 200L..3_000L)
        }
    }

    @Test
    fun reloadsPluginAfterTimeoutOrMemoryLimitAndReturnsTimeoutAsTransient() {
        val flakyScript = """
            splayer.register({ sources: { wy: { name: "WY", actions: ["musicUrl"] } } });
            splayer.on("musicUrl", async (req) => {
              const id = req.musicInfo.songmid;
              if (id === "loop") { while (true) {} }
              if (id === "oom") {
                const buf = [];
                while (true) { buf.push(new Array(20000).fill("x")); }
              }
              return { url: "https://cdn.example.com/ok-" + id + ".flac" };
            });
        """.trimIndent()
        val loadCount = AtomicInteger(0)
        val sandbox = NativePluginSandbox(
            httpClient = testHttpClient(),
            budget = PluginSandboxBudget(
                memoryLimitBytes = 4L * 1024L * 1024L,
                scriptTimeoutMs = 150L,
                actionTimeoutMs = 3_000L,
            ),
        )
        val resolver = NativePluginUrlResolver(
            sandbox = sandbox,
            pluginsProvider = {
                loadCount.incrementAndGet()
                listOf(PluginScriptSpec("flaky", flakyScript))
            },
        )
        try {
            val cfg = NativeResolveConfig(enabled = true)

            // 1. TIMEOUT 必须作为 TransientError 返回且不得写入负缓存，下次解析自动重载插件
            val timeoutRes = resolver.resolve(makeStub(0, "netease", "loop"), cfg, "vip_required")
            assertTrue("TIMEOUT 应按瞬时错误返回: $timeoutRes", timeoutRes is NeteaseResolveResult.TransientError)
            assertEquals(1, loadCount.get())

            // 同一首重试不会命中负缓存，且会重新加载已卸载的插件会话
            val okAfterTimeout = resolver.resolve(makeStub(1, "netease", "42"), cfg, "vip_required")
            assertTrue("TIMEOUT 卸载后下次解析应重载并成功: $okAfterTimeout", okAfterTimeout is NeteaseResolveResult.Playable)
            assertEquals("https://cdn.example.com/ok-42.flac", (okAfterTimeout as NeteaseResolveResult.Playable).url)
            assertEquals(2, loadCount.get())

            // 2. MEMORY_LIMIT 卸载后下次正常曲目必须自动重载插件
            val oomRes = resolver.resolve(makeStub(2, "netease", "oom"), cfg, "vip_required")
            assertTrue("MEMORY_LIMIT 应返回 NeedPluginFallback: $oomRes", oomRes is NeteaseResolveResult.NeedPluginFallback)
            assertEquals(PluginSandboxFailureReason.MEMORY_LIMIT.code, (oomRes as NeteaseResolveResult.NeedPluginFallback).reason)

            val okAfterOom = resolver.resolve(makeStub(3, "netease", "43"), cfg, "vip_required")
            assertTrue("MEMORY_LIMIT 卸载后下次解析应重载并成功: $okAfterOom", okAfterOom is NeteaseResolveResult.Playable)
            assertEquals("https://cdn.example.com/ok-43.flac", (okAfterOom as NeteaseResolveResult.Playable).url)
            assertEquals(3, loadCount.get())
        } finally {
            resolver.release()
        }
    }

    private fun makeStub(
        index: Int,
        platform: String,
        trackId: String,
        localUrl: String? = null,
    ): NativeTrackStub = NativeTrackStub(
        mediaId = "occ:1:$index",
        itemKey = "$platform:$trackId",
        trackId = trackId,
        platform = platform,
        title = "Song $index",
        artist = "Artist $index",
        album = "Album $index",
        durationMs = 200_000L,
        coverUrl = null,
        localUrl = localUrl,
        queueIndex = index,
        source = platform,
    )

    private fun resolveRepoFile(relPath: String): File {
        val repoRoot = System.getProperty("splayer.repoRoot")
        if (!repoRoot.isNullOrBlank()) {
            val candidate = File(repoRoot, relPath)
            if (candidate.isFile) return candidate
        }
        return listOf(File("."), File(".."), File("../.."))
            .map { File(it, relPath) }
            .firstOrNull { it.isFile }
            ?: File(relPath)
    }

    private class TestReplenishBridge(
        var foreground: Boolean,
        var current: String,
        val tail: MutableList<String> = mutableListOf(),
        var wantsPlayFlag: Boolean = true,
    ) : NativeReplenishPlayerBridge {
        val appended = mutableListOf<NativeResolvedWindowItem>()
        override fun isAppInForeground(): Boolean = foreground
        override fun wantsPlay(): Boolean = wantsPlayFlag
        override fun isRepeatOne(): Boolean = false
        override fun currentMediaId(): String = current
        override fun tailMediaIds(): List<String> = tail.toList()
        override fun appendResolvedItems(items: List<NativeResolvedWindowItem>) {
            appended.addAll(items)
            items.forEach { tail.add(it.stub.mediaId) }
        }
    }

    private class TestMainScheduler : NativeMainScheduler {
        private val delayed = mutableListOf<Runnable>()
        private val immediate = ArrayDeque<Runnable>()
        var lastDelayMs: Long = -1L

        override fun postDelayed(delayMs: Long, task: Runnable): NativeCancellable {
            lastDelayMs = delayMs
            delayed.add(task)
            return NativeCancellable { delayed.remove(task) }
        }

        override fun post(task: Runnable) {
            immediate.addLast(task)
        }

        fun runAllDelayed() {
            val snapshot = delayed.toList()
            delayed.clear()
            snapshot.forEach { it.run() }
        }

        fun runAllImmediate() {
            while (immediate.isNotEmpty()) {
                immediate.removeFirst().run()
            }
        }
    }

    private class TestExecutor : Executor {
        private val tasks = ArrayDeque<Runnable>()
        override fun execute(command: Runnable) {
            tasks.addLast(command)
        }
        fun runAll() {
            while (tasks.isNotEmpty()) {
                tasks.removeFirst().run()
            }
        }
    }
}
