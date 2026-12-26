package com.splayer.next.plugins

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.Executor

/**
 * 原生元数据队列 [NativeTrackQueue] 与后台 JIT 补窗器 [NativeWindowReplenisher] 状态机单元测试
 */
class NativeWindowReplenisherTest {

    private fun stub(
        index: Int,
        platform: String = "netease",
        localUrl: String? = null,
    ): NativeTrackStub = NativeTrackStub(
        mediaId = "occ:1:$index",
        itemKey = "$platform:track-$index",
        trackId = "${10_000 + index}",
        platform = platform,
        title = "Song $index",
        artist = "Artist $index",
        album = "Album $index",
        durationMs = 210_000L,
        coverUrl = "https://cover.test/$index.jpg",
        localUrl = localUrl,
        queueIndex = index,
        source = platform,
    )

    @Test
    fun capsSnapshotAt200StubsRejectsExpiringLocalUrlAndStaleGeneration() {
        val rawStubs = JSONArray()
        for (i in 0 until 230) {
            rawStubs.put(
                JSONObject()
                    .put("mediaId", "occ:1:$i")
                    .put("itemKey", "netease:$i")
                    .put("trackId", "${1000 + i}")
                    .put("platform", "netease")
                    .put("title", "Track $i")
                    .put("artist", "Artist")
                    .put("album", "Album")
                    .put("duration", 180_000)
                    .put("queueIndex", i)
                    .put("source", "netease")
                    .put(
                        "localUrl",
                        when (i) {
                            0 -> "file:///data/user/0/cache/songs/0.flac"
                            1 -> "https://cdn.music.126.net/expiring-url.mp3"
                            else -> ""
                        },
                    ),
            )
        }
        val snapshot = NativeQueueSnapshot.fromJson(
            JSONObject()
                .put("stubs", rawStubs)
                .put("currentMediaId", "occ:1:0")
                .put("currentIndex", 0)
                .put("playMode", "list")
                .put("loopWindow", false)
                .put("generation", 5L),
        )
        assertEquals(MAX_NATIVE_QUEUE_STUBS, snapshot.stubs.size)
        assertEquals("file:///data/user/0/cache/songs/0.flac", snapshot.stubs[0].localUrl)
        // 公网带时效链接绝不能落入 localUrl
        assertNull(snapshot.stubs[1].localUrl)

        val queue = NativeTrackQueue()
        assertTrue(queue.update(snapshot))
        // 旧代次快照被拒绝
        val older = snapshot.copy(generation = 3L, stubs = emptyList())
        assertFalse(queue.update(older))
        assertEquals(MAX_NATIVE_QUEUE_STUBS, queue.snapshot().stubs.size)
    }

    @Test
    fun doesNothingInForegroundAndArmsAfterBackgroundGraceTimeout() {
        val queue = NativeTrackQueue()
        val stubs = (0 until 10).map { stub(it) }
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

        val bridge = FakePlayerBridge(
            foreground = true,
            current = "occ:1:0",
            tail = mutableListOf("occ:1:1"),
        )
        val scheduler = ManualMainScheduler()
        val io = ManualExecutor()
        val resolveCalls = mutableListOf<String>()
        val replenisher = NativeWindowReplenisher(
            queue = queue,
            bridge = bridge,
            scheduler = scheduler,
            ioExecutor = io,
            resolver = { s, _ ->
                resolveCalls.add(s.mediaId)
                NeteaseResolveResult.Playable("https://m801.music.126.net/${s.trackId}.flac")
            },
        )

        // 前台时绝不抢占 JS
        assertFalse(replenisher.maybeSchedule("transition"))
        assertEquals(0, scheduler.pendingDelayedCount())

        // 切后台且尾部仅剩 1 首（<= 2）-> 挂起 1500ms 宽限期
        bridge.foreground = false
        assertTrue(replenisher.maybeSchedule("transition"))
        assertEquals(1, scheduler.pendingDelayedCount())
        assertEquals(NATIVE_JIT_JS_GRACE_MS, scheduler.lastDelayMs)
        assertEquals(0, resolveCalls.size)

        // 1500ms 后 JS 未补窗 -> 后台 IO 解析 2 首把尾部补齐到 3 首（保留原始 mediaId/itemKey/trackId/queueIndex）
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(listOf("occ:1:2", "occ:1:3"), resolveCalls)
        assertEquals(listOf("occ:1:1", "occ:1:2", "occ:1:3"), bridge.tail)
        val appended = bridge.appendedHistory.single()
        assertEquals(2, appended.size)
        assertEquals("occ:1:2", appended[0].stub.mediaId)
        assertEquals("netease:track-2", appended[0].stub.itemKey)
        assertEquals("10002", appended[0].stub.trackId)
        assertEquals(2, appended[0].stub.queueIndex)
        assertEquals("https://m801.music.126.net/10002.flac", appended[0].resolvedUrl)
    }

    @Test
    fun jsWindowRefillCancelsPendingGraceAndStaleAsyncWorkIsDiscarded() {
        val queue = NativeTrackQueue()
        val stubs = (0 until 10).map { stub(it) }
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
        val bridge = FakePlayerBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf("occ:1:1"),
        )
        val scheduler = ManualMainScheduler()
        val io = ManualExecutor()
        val resolveCalls = mutableListOf<String>()
        val replenisher = NativeWindowReplenisher(
            queue = queue,
            bridge = bridge,
            scheduler = scheduler,
            ioExecutor = io,
            resolver = { s, _ ->
                resolveCalls.add(s.mediaId)
                NeteaseResolveResult.Playable("https://m801.music.126.net/${s.trackId}.flac")
            },
        )

        // 1. 宽限期内 JS 抢先调用 setNextItems -> 立即取消原生补窗，0 次网络请求
        assertTrue(replenisher.maybeSchedule("transition"))
        replenisher.onJsWindowRefilled()
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()
        assertTrue(resolveCalls.isEmpty())
        assertTrue(bridge.appendedHistory.isEmpty())

        // 2. 宽限期结束已派发后台 IO，但在 IO 返回前发生队列重置/load -> 过期结果直接丢弃
        assertTrue(replenisher.maybeSchedule("transition"))
        scheduler.runAllDelayed()
        assertEquals(1, io.pendingCount())
        io.runAll()
        assertEquals(2, resolveCalls.size)
        // 回主线程前发生 load()/clear() 重置
        replenisher.onQueueReset()
        scheduler.runAllImmediate()
        assertTrue("过期异步结果绝不能写回 ExoPlayer", bridge.appendedHistory.isEmpty())
        assertEquals(listOf("occ:1:1"), bridge.tail)
    }

    @Test
    fun discardsResolvedWindowWhenPlaybackWasPausedBeforeMainThreadApply() {
        val queue = NativeTrackQueue()
        val stubs = (0 until 10).map { stub(it) }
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
        val bridge = FakePlayerBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf("occ:1:1"),
        )
        val scheduler = ManualMainScheduler()
        val io = ManualExecutor()
        val replenisher = NativeWindowReplenisher(
            queue = queue,
            bridge = bridge,
            scheduler = scheduler,
            ioExecutor = io,
            resolver = { s, _ ->
                NeteaseResolveResult.Playable("https://m801.music.126.net/${s.trackId}.flac")
            },
        )

        assertTrue(replenisher.maybeSchedule("transition"))
        scheduler.runAllDelayed()
        io.runAll()
        bridge.wantsPlayFlag = false
        scheduler.runAllImmediate()

        assertTrue(bridge.appendedHistory.isEmpty())
        assertEquals(listOf("occ:1:1"), bridge.tail)
    }

    @Test
    fun bypassesNetworkForLocalUriWrapsAroundLoopWindowAndCapsConsecutiveFallbacks() {
        val queue = NativeTrackQueue()
        val stubs = listOf(
            stub(0, platform = "netease"),
            stub(1, platform = "local", localUrl = "file:///storage/emulated/0/Music/1.flac"),
            stub(2, platform = "netease", localUrl = "file:///data/user/0/cache/songs/2.mp3"),
            stub(3, platform = "netease"), // 模拟 30s 试听 -> NeedPluginFallback
            stub(4, platform = "qqmusic"), // 暂不支持原生解析 -> NeedPluginFallback
            stub(5, platform = "netease"), // 正常可播
        )
        queue.update(
            NativeQueueSnapshot(
                stubs = stubs,
                currentMediaId = "occ:1:0",
                currentIndex = 0,
                playMode = "list",
                loopWindow = true,
                generation = 1L,
            ),
        )
        val bridge = FakePlayerBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf(),
        )
        val scheduler = ManualMainScheduler()
        val io = ManualExecutor()
        val networkCalls = mutableListOf<String>()
        val replenisher = NativeWindowReplenisher(
            queue = queue,
            bridge = bridge,
            scheduler = scheduler,
            ioExecutor = io,
            resolver = { s, _ ->
                networkCalls.add(s.mediaId)
                when (s.mediaId) {
                    "occ:1:3" -> NeteaseResolveResult.NeedPluginFallback("trial_clip")
                    else -> NeteaseResolveResult.Playable("https://m801.music.126.net/${s.trackId}.flac")
                }
            },
        )

        // 第一轮：本地 #1、缓存 #2 零网络直通；试听 #3 与 QQ #4 跳过；可播 #5 通过网络补齐到尾部 3 首
        assertTrue(replenisher.maybeSchedule("transition"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(listOf("occ:1:3", "occ:1:5"), networkCalls)
        assertEquals(listOf("occ:1:1", "occ:1:2", "occ:1:5"), bridge.tail)

        // 第二轮：推进到 #5 且尾部为空，loopWindow=true 绕回队首解析 #0（并跳过已不可播的 #3/#4）
        networkCalls.clear()
        bridge.current = "occ:1:5"
        bridge.tail.clear()
        assertTrue(replenisher.maybeSchedule("transition"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(listOf("occ:1:0"), networkCalls)
        assertEquals(listOf("occ:1:0", "occ:1:1", "occ:1:2"), bridge.tail)
    }

    @Test
    fun respectsKillSwitchLoopWindowGuardAndFallbackSkipCap() {
        val queue = NativeTrackQueue()
        val stubs = (0 until 15).map { stub(it, platform = "netease") }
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
        val bridge = FakePlayerBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf(),
        )
        val scheduler = ManualMainScheduler()
        val io = ManualExecutor()
        val calls = mutableListOf<String>()
        val replenisher = NativeWindowReplenisher(
            queue = queue,
            bridge = bridge,
            scheduler = scheduler,
            ioExecutor = io,
            resolver = { s, _ ->
                calls.add(s.mediaId)
                NeteaseResolveResult.NeedPluginFallback("trial_clip")
            },
        )

        // 1. 总开关关闭时禁止调度
        replenisher.updateConfig(NativeResolveConfig(enabled = false))
        assertFalse(replenisher.maybeSchedule("transition"))

        // 2. ExoPlayer 已装入完整 REPEAT_MODE_ALL 环时不重复追加破坏环结构
        replenisher.updateConfig(NativeResolveConfig(enabled = true))
        bridge.loopWindowArmed = true
        assertFalse(replenisher.maybeSchedule("transition"))
        bridge.loopWindowArmed = false

        // 3. 连续全部为 NeedPluginFallback 时受限于 MAX_CONSECUTIVE_FALLBACK_SKIPS (5) 不无限扫描
        assertTrue(replenisher.maybeSchedule("transition"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()
        assertEquals(NATIVE_JIT_MAX_CONSECUTIVE_FALLBACK_SKIPS, calls.size)
        assertTrue(bridge.tail.isEmpty())
    }
}

private class FakePlayerBridge(
    var foreground: Boolean,
    var current: String,
    val tail: MutableList<String>,
    var wantsPlayFlag: Boolean = true,
    var repeatOneFlag: Boolean = false,
    var loopWindowArmed: Boolean = false,
) : NativeReplenishPlayerBridge {
    val appendedHistory = mutableListOf<List<NativeResolvedWindowItem>>()

    override fun isAppInForeground(): Boolean = foreground
    override fun wantsPlay(): Boolean = wantsPlayFlag
    override fun isRepeatOne(): Boolean = repeatOneFlag
    override fun isLoopWindowArmed(): Boolean = loopWindowArmed
    override fun currentMediaId(): String = current
    override fun tailMediaIds(): List<String> = tail.toList()
    override fun appendResolvedItems(items: List<NativeResolvedWindowItem>) {
        appendedHistory.add(items)
        items.forEach { tail.add(it.stub.mediaId) }
    }
}

private class ManualMainScheduler : NativeMainScheduler {
    private data class DelayedEntry(val task: Runnable, var cancelled: Boolean = false)

    private val delayed = mutableListOf<DelayedEntry>()
    private val immediate = ArrayDeque<Runnable>()
    var lastDelayMs: Long = -1L

    override fun postDelayed(delayMs: Long, task: Runnable): NativeCancellable {
        lastDelayMs = delayMs
        val entry = DelayedEntry(task)
        delayed.add(entry)
        return NativeCancellable { entry.cancelled = true }
    }

    override fun post(task: Runnable) {
        immediate.addLast(task)
    }

    fun pendingDelayedCount(): Int = delayed.count { !it.cancelled }

    fun runAllDelayed() {
        val snapshot = delayed.toList()
        delayed.clear()
        for (entry in snapshot) {
            if (!entry.cancelled) entry.task.run()
        }
    }

    fun runAllImmediate() {
        while (immediate.isNotEmpty()) {
            immediate.removeFirst().run()
        }
    }
}

private class ManualExecutor : Executor {
    private val tasks = ArrayDeque<Runnable>()

    override fun execute(command: Runnable) {
        tasks.addLast(command)
    }

    fun pendingCount(): Int = tasks.size

    fun runAll() {
        while (tasks.isNotEmpty()) {
            tasks.removeFirst().run()
        }
    }
}
