package com.splayer.next.plugins

import com.splayer.next.plugins.quickjs.NativePluginLyricOutcome
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicInteger

/**
 * 原生歌词预取器状态机、取消竞态、缓存与 EAPI/插件分类测试
 */
class NativeLyricPrefetcherTest {
    private fun stub(
        index: Int,
        platform: String = "netease",
        trackId: String = "${100 + index}",
        itemKey: String = "$platform:track-$index",
        mediaId: String = "media-$index",
    ): NativeTrackStub = NativeTrackStub(
        mediaId = mediaId,
        itemKey = itemKey,
        trackId = trackId,
        platform = platform,
        title = "Song $index",
        artist = "Artist $index",
        album = "Album $index",
        durationMs = 120_000L,
        coverUrl = null,
        localUrl = null,
        queueIndex = index,
        source = platform,
    )

    private fun snapshot(vararg stubs: NativeTrackStub): NativeQueueSnapshot =
        NativeQueueSnapshot(
            stubs = stubs.toList(),
            currentMediaId = stubs.firstOrNull()?.mediaId.orEmpty(),
            currentIndex = 0,
            playMode = "list",
            loopWindow = false,
            generation = 1L,
            queueLength = stubs.size,
        )

    private fun preferences(version: Long = 3L, enabled: Boolean = true) = NativeLyricPreferences(
        enabled = enabled,
        showTranslation = true,
        offsetMs = 200L,
        preferenceVersion = version,
    )

    private fun payload(text: String) = NativeLyricPayload(
        content = "[00:01.00]$text",
        format = "lrc",
    )

    @Test
    fun prefetchesCurrentAndTailTargetsAndReusesBoundedCache() {
        val queue = NativeTrackQueue()
        val first = stub(0)
        val second = stub(1)
        queue.update(snapshot(first, second))
        val bridge = FakeLyricBridge(
            targets = listOf(first.mediaId to "token-a", second.mediaId to second.itemKey),
        )
        val scheduler = TestMainScheduler()
        val executor = TestExecutor()
        val fetcher = FakeLyricFetcher { target, _ -> NativeLyricFetchOutcome.Success(payload("line-${target.trackId}")) }
        val prefetcher = NativeLyricPrefetcher(queue, bridge, scheduler, executor, fetcher)
        prefetcher.updatePreferences(preferences(3L), "test")

        assertTrue(prefetcher.maybeSchedule("app_background"))
        executor.runAll()
        scheduler.runAllImmediate()

        assertEquals(listOf("token-a", second.itemKey), bridge.applied.map { it.first })
        assertTrue(bridge.applied.all { it.third == 3L })
        assertEquals(2, fetcher.calls.size)

        // 同一规范曲目换一个播放项归属键时直接命中缓存，不重复网络抓取
        bridge.appliedKeys.clear()
        bridge.targets = listOf(first.mediaId to "token-b")
        assertTrue(prefetcher.maybeSchedule("again"))
        executor.runAll()
        scheduler.runAllImmediate()
        assertEquals(2, fetcher.calls.size)
        assertEquals("token-b", bridge.applied.last().first)
    }

    @Test
    fun prefetchesJitAppendedStubsEvenWhenNotYetInQueueSnapshot() {
        val queue = NativeTrackQueue()
        val first = stub(0)
        queue.update(snapshot(first))
        val appended = stub(2, platform = "qqmusic", trackId = "qq-2")
        val bridge = FakeLyricBridge(targets = listOf(first.mediaId to "token"))
        val scheduler = TestMainScheduler()
        val executor = TestExecutor()
        val fetcher = FakeLyricFetcher { _, _ -> NativeLyricFetchOutcome.Success(payload("line")) }
        val prefetcher = NativeLyricPrefetcher(queue, bridge, scheduler, executor, fetcher)
        prefetcher.updatePreferences(preferences(), "test")

        assertTrue(prefetcher.maybeSchedule("jit_append", listOf(appended)))
        executor.runAll()
        scheduler.runAllImmediate()

        assertTrue(bridge.applied.any { it.first == appended.itemKey })
        assertTrue(fetcher.calls.any { it.mediaId == appended.mediaId })
    }

    @Test
    fun neverSchedulesInForegroundWithoutPreferencesOrAfterKillSwitch() {
        val queue = NativeTrackQueue()
        val first = stub(0)
        queue.update(snapshot(first))
        val bridge = FakeLyricBridge(targets = listOf(first.mediaId to "token"))
        val scheduler = TestMainScheduler()
        val executor = TestExecutor()
        val fetcher = FakeLyricFetcher { _, _ -> NativeLyricFetchOutcome.Success(payload("line")) }
        val prefetcher = NativeLyricPrefetcher(queue, bridge, scheduler, executor, fetcher)

        // 默认关闭通知栏歌词
        assertFalse(prefetcher.maybeSchedule("test"))

        prefetcher.updatePreferences(preferences(), "test")
        bridge.foreground = true
        assertFalse(prefetcher.maybeSchedule("foreground"))
        bridge.foreground = false

        prefetcher.updateKillSwitch(false)
        assertFalse(prefetcher.maybeSchedule("kill_switch"))
        prefetcher.updateKillSwitch(true)
        assertTrue(prefetcher.maybeSchedule("ready"))
    }

    @Test
    fun cancelsAndDiscardsStaleWorkOnForegroundResetPreferenceAndQueueUpdates() {
        val queue = NativeTrackQueue()
        val first = stub(0)
        queue.update(snapshot(first))
        val bridge = FakeLyricBridge(targets = listOf(first.mediaId to "token"))
        val scheduler = TestMainScheduler()
        val executor = TestExecutor()
        val fetcher = FakeLyricFetcher { _, _ -> NativeLyricFetchOutcome.Success(payload("line")) }
        val prefetcher = NativeLyricPrefetcher(queue, bridge, scheduler, executor, fetcher)
        prefetcher.updatePreferences(preferences(1L), "test")

        fun dispatchThenCancel(cancel: () -> Unit) {
            assertTrue(prefetcher.maybeSchedule("test"))
            cancel()
            executor.runAll()
            scheduler.runAllImmediate()
        }

        dispatchThenCancel { prefetcher.onAppForeground() }
        dispatchThenCancel { prefetcher.onQueueReset("queue_reset") }
        dispatchThenCancel { prefetcher.updatePreferences(preferences(2L), "pref_changed") }
        // 恢复当前偏好后验证队列代次变化也会丢弃结果
        prefetcher.updatePreferences(preferences(3L), "test")
        dispatchThenCancel {
            queue.update(snapshot(first).copy(generation = 2L))
        }
        assertTrue("取消/过期的结果绝不能写入时间轴", bridge.applied.isEmpty())

        // 抓取已经开始时回前台，迟到结果同样丢弃
        var lateRef: NativeLyricPrefetcher? = null
        val slowFetcher = FakeLyricFetcher { _, cancelled ->
            lateRef?.onAppForeground()
            assertTrue(cancelled())
            NativeLyricFetchOutcome.Success(payload("late"))
        }
        val latePrefetcher = NativeLyricPrefetcher(queue, bridge, scheduler, executor, slowFetcher)
        lateRef = latePrefetcher
        latePrefetcher.updatePreferences(preferences(4L), "test")
        assertTrue(latePrefetcher.maybeSchedule("late"))
        executor.runAll()
        scheduler.runAllImmediate()
        assertTrue(bridge.applied.isEmpty())
    }

    @Test
    fun transientErrorsAreRetriedWhileEmptyResultsUseNegativeCache() {
        val queue = NativeTrackQueue()
        val first = stub(0)
        queue.update(snapshot(first))
        val bridge = FakeLyricBridge(targets = listOf(first.mediaId to "token"))
        val scheduler = TestMainScheduler()
        val executor = TestExecutor()
        val calls = AtomicInteger(0)
        val fetcher = FakeLyricFetcher { _, _ ->
            if (calls.incrementAndGet() == 1) {
                NativeLyricFetchOutcome.TransientError("timeout")
            } else {
                NativeLyricFetchOutcome.Empty("instrumental")
            }
        }
        val prefetcher = NativeLyricPrefetcher(queue, bridge, scheduler, executor, fetcher)
        prefetcher.updatePreferences(preferences(), "test")

        assertTrue(prefetcher.maybeSchedule("first"))
        executor.runAll()
        scheduler.runAllImmediate()
        assertEquals(1, calls.get())
        assertTrue(bridge.applied.isEmpty())

        // 瞬时失败不写负缓存，下一次仍会重试
        assertTrue(prefetcher.maybeSchedule("retry"))
        executor.runAll()
        scheduler.runAllImmediate()
        assertEquals(2, calls.get())
        assertTrue(bridge.applied.isEmpty())

        // 明确无歌词写负缓存，后续定时触发不再反复请求
        prefetcher.maybeSchedule("negative-cache")
        executor.runAll()
        scheduler.runAllImmediate()
        assertEquals(2, calls.get())
    }

    @Test
    fun skipsApplyWhenRendererTimelineArrivesBeforeMainThreadCommit() {
        val queue = NativeTrackQueue()
        val first = stub(0)
        queue.update(snapshot(first))
        val bridge = FakeLyricBridge(targets = listOf(first.mediaId to "token"))
        val scheduler = TestMainScheduler()
        val executor = TestExecutor()
        val fetcher = FakeLyricFetcher { _, _ -> NativeLyricFetchOutcome.Success(payload("native")) }
        val prefetcher = NativeLyricPrefetcher(queue, bridge, scheduler, executor, fetcher)
        prefetcher.updatePreferences(preferences(), "test")

        assertTrue(prefetcher.maybeSchedule("app_background"))
        executor.runAll()
        // 后台抓取完成后、主线程合并前，渲染层已经送来更新时间轴
        bridge.preexisting.add("token")
        scheduler.runAllImmediate()
        assertTrue(bridge.applied.isEmpty())
    }

    @Test
    fun refreshesRendererTimelineWhenParsingPreferenceVersionIsStale() {
        val queue = NativeTrackQueue()
        val first = stub(0)
        queue.update(snapshot(first))
        val bridge = FakeLyricBridge(targets = listOf(first.mediaId to "token"))
        bridge.preexisting.add("token")
        bridge.preexistingPreferenceVersion = 1L
        val scheduler = TestMainScheduler()
        val executor = TestExecutor()
        val fetcher = FakeLyricFetcher { _, _ ->
            NativeLyricFetchOutcome.Success(payload("fresh"))
        }
        val prefetcher = NativeLyricPrefetcher(queue, bridge, scheduler, executor, fetcher)
        prefetcher.updatePreferences(preferences(3L), "test")

        assertTrue(prefetcher.maybeSchedule("preference_changed"))
        executor.runAll()
        scheduler.runAllImmediate()

        assertEquals(1, fetcher.calls.size)
        assertEquals(listOf("token"), bridge.applied.map { it.first })
    }

    @Test
    fun defaultFetcherPrefersNeteaseEapiThenFallsBackToPluginOnNeedFallback() {
        val requestCount = AtomicInteger(0)
        val requestUrls = ArrayList<String>()
        val client = OkHttpClient.Builder()
            .addInterceptor { chain ->
                requestCount.incrementAndGet()
                requestUrls.add(chain.request().url.toString())
                val body = """{"code":200,"yrc":{"lyric":"[1000,1000](1000,500,0)Hi"},"lrc":{"lyric":"[00:01.00]Hi"}}"""
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .body(body.toResponseBody("application/json".toMediaType()))
                    .build()
            }
            .build()
        val eapi = NeteaseEapiClient(
            client = client,
            cookiesProvider = { mapOf("MUSIC_U" to "token") },
            clock = { 1_700_000_000_000L },
        )
        val pluginCalls = AtomicInteger(0)
        val fetcher = DefaultNativeLyricFetcher(
            neteaseClient = eapi,
            resolveConfigProvider = { NativeResolveConfig(enabled = true, deviceId = "dev") },
            pluginLyricResolver = { _, _ ->
                pluginCalls.incrementAndGet()
                NativePluginLyricOutcome.Success(payload("plugin"))
            },
        )
        val result = fetcher.fetch(stub(0), { false })
        assertTrue(result is NativeLyricFetchOutcome.Success)
        assertEquals("yrc", (result as NativeLyricFetchOutcome.Success).payload.format)
        assertEquals(1, requestCount.get())
        assertEquals(0, pluginCalls.get())
        assertTrue(requestUrls.single().endsWith("/eapi/song/lyric/v1"))

        // EAPI 返回空歌词 -> NeedPluginFallback -> 插件 musicLyric 兜底
        val emptyClient = OkHttpClient.Builder()
            .addInterceptor { chain ->
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .body("""{"code":200,"lrc":{"lyric":""}}""".toResponseBody("application/json".toMediaType()))
                    .build()
            }
            .build()
        val fallbackFetcher = DefaultNativeLyricFetcher(
            neteaseClient = NeteaseEapiClient(emptyClient, { emptyMap() }, clock = { 1_700_000_000_000L }),
            resolveConfigProvider = { NativeResolveConfig(enabled = true) },
            pluginLyricResolver = { _, _ ->
                pluginCalls.incrementAndGet()
                NativePluginLyricOutcome.Success(payload("plugin-fallback"))
            },
        )
        val fallback = fallbackFetcher.fetch(stub(1), { false })
        assertTrue(fallback is NativeLyricFetchOutcome.Success)
        assertEquals("[00:01.00]plugin-fallback", (fallback as NativeLyricFetchOutcome.Success).payload.content)
        assertEquals(1, pluginCalls.get())

        // 多平台曲目直接走插件兜底，不请求网易云接口
        val beforeMulti = requestCount.get()
        val multi = fetcher.fetch(stub(2, platform = "qqmusic", trackId = "qq-2"), { false })
        assertTrue(multi is NativeLyricFetchOutcome.Success)
        assertEquals(beforeMulti, requestCount.get())
        assertEquals(2, pluginCalls.get())
    }

    @Test
    fun defaultFetcherDoesNotFallbackOnTransientEapiOrDisabledKillSwitch() {
        val requestCount = AtomicInteger(0)
        val client = OkHttpClient.Builder()
            .addInterceptor { chain ->
                requestCount.incrementAndGet()
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(503)
                    .message("Unavailable")
                    .body("busy".toResponseBody("text/plain".toMediaType()))
                    .build()
            }
            .build()
        val pluginCalls = AtomicInteger(0)
        val fetcher = DefaultNativeLyricFetcher(
            neteaseClient = NeteaseEapiClient(client, { emptyMap() }, clock = { 1_700_000_000_000L }),
            resolveConfigProvider = { NativeResolveConfig(enabled = true) },
            pluginLyricResolver = { _, _ ->
                pluginCalls.incrementAndGet()
                NativePluginLyricOutcome.Success(payload("should-not-run"))
            },
        )
        val transient = fetcher.fetch(stub(0), { false })
        assertTrue(transient is NativeLyricFetchOutcome.TransientError)
        assertEquals(0, pluginCalls.get())
        assertEquals(1, requestCount.get())

        val disabled = DefaultNativeLyricFetcher(
            neteaseClient = NeteaseEapiClient(client, { emptyMap() }),
            resolveConfigProvider = { NativeResolveConfig(enabled = false) },
            pluginLyricResolver = { _, _ ->
                pluginCalls.incrementAndGet()
                NativePluginLyricOutcome.Success(payload("must-not-run"))
            },
        )
        val disabledResult = disabled.fetch(stub(1), { false })
        assertTrue(disabledResult is NativeLyricFetchOutcome.Empty)
        assertEquals(0, pluginCalls.get())
        assertEquals(1, requestCount.get())
    }

    @Test
    fun defaultFetcherMapsPluginEmptyAndCancellationWithoutWritingTimeline() {
        val client = OkHttpClient.Builder()
            .addInterceptor { chain ->
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .body("""{"code":200,"lrc":{"lyric":""}}""".toResponseBody("application/json".toMediaType()))
                    .build()
            }
            .build()
        val emptyFetcher = DefaultNativeLyricFetcher(
            neteaseClient = NeteaseEapiClient(client, { emptyMap() }),
            resolveConfigProvider = { NativeResolveConfig(enabled = true) },
            pluginLyricResolver = { _, _ -> NativePluginLyricOutcome.NeedPluginFallback("no_plugin") },
        )
        val empty = emptyFetcher.fetch(stub(0), { false })
        assertTrue(empty is NativeLyricFetchOutcome.Empty)
        assertEquals("plugin:no_plugin", (empty as NativeLyricFetchOutcome.Empty).reason)

        val cancelledFetcher = DefaultNativeLyricFetcher(
            neteaseClient = NeteaseEapiClient(client, { emptyMap() }),
            resolveConfigProvider = { NativeResolveConfig(enabled = true) },
        )
        val cancelled = cancelledFetcher.fetch(stub(1), { true })
        assertTrue(cancelled is NativeLyricFetchOutcome.Cancelled)
    }
}

private class FakeLyricBridge(
    var targets: List<Pair<String, String>>,
    var foreground: Boolean = false,
) : NativeLyricPrefetchBridge {
    val preexisting = HashSet<String>()
    var preexistingPreferenceVersion: Long = Long.MAX_VALUE
    val appliedKeys = HashSet<String>()
    private val appliedPreferenceVersions = HashMap<String, Long>()
    val applied = ArrayList<Triple<String, List<NotificationLyricMark>, Long>>()

    override fun isAppInForeground(): Boolean = foreground
    override fun lyricTargets(): List<Pair<String, String>> = targets
    override fun hasTimeline(itemKey: String, preferenceVersion: Long): Boolean =
        (itemKey in preexisting && preexistingPreferenceVersion >= preferenceVersion) ||
            (appliedKeys.contains(itemKey) &&
                (appliedPreferenceVersions[itemKey] ?: 0L) >= preferenceVersion)

    override fun applyPrefetchedTimeline(
        itemKey: String,
        marks: List<NotificationLyricMark>,
        preferenceVersion: Long,
    ): Boolean {
        applied.add(Triple(itemKey, marks, preferenceVersion))
        appliedKeys.add(itemKey)
        appliedPreferenceVersions[itemKey] = preferenceVersion
        return true
    }

    override fun logNote(message: String) = Unit
}

private class FakeLyricFetcher(
    private val handler: (NativeTrackStub, () -> Boolean) -> NativeLyricFetchOutcome,
) : NativeLyricFetcher {
    val calls = ArrayList<NativeTrackStub>()
    override fun fetch(stub: NativeTrackStub, cancelled: () -> Boolean): NativeLyricFetchOutcome {
        calls.add(stub)
        return handler(stub, cancelled)
    }
}

private class TestMainScheduler : NativeMainScheduler {
    private val immediate = ArrayDeque<Runnable>()
    override fun postDelayed(delayMs: Long, task: Runnable): NativeCancellable {
        immediate.addLast(task)
        return NativeCancellable { immediate.remove(task) }
    }
    override fun post(task: Runnable) {
        immediate.addLast(task)
    }
    fun runAllImmediate() {
        while (immediate.isNotEmpty()) immediate.removeFirst().run()
    }
}

private class TestExecutor : Executor {
    private val tasks = ArrayDeque<Runnable>()
    override fun execute(command: Runnable) {
        tasks.addLast(command)
    }
    fun runAll() {
        while (tasks.isNotEmpty()) tasks.removeFirst().run()
    }
}
