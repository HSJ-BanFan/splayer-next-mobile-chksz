package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executor

/**
 * 原生心动模式后台续推的调度、去重、回退、重试退避、取消与 delta 登记测试
 */
class NativeHeartModeReplenisherTest {
    private fun heartTrack(
        id: String,
        algorithm: String? = null,
        recommended: Boolean? = null,
        moreRcmd: Boolean = true,
    ): NativeHeartTrack = NativeHeartTrack(
        id = id,
        title = "Heart $id",
        artists = listOf(NativeHeartArtist(id = "1", name = "歌手")),
        album = NativeHeartAlbum(id = "2", name = "专辑", coverUrl = null),
        durationMs = 200_000L,
        coverUrl = null,
        algorithm = algorithm,
        recommended = recommended,
        moreRcmd = moreRcmd,
    )

    private fun queueSnapshot(
        vararg ids: String,
        queueLength: Int = ids.size,
        playMode: String = "heart",
        generation: Long = 1L,
    ): NativeQueueSnapshot {
        val stubs = ids.mapIndexed { index, id ->
            NativeTrackStub(
                mediaId = "occ:1:$index",
                itemKey = "netease||0|||$id",
                trackId = id,
                platform = "netease",
                title = "Song $id",
                artist = "Artist",
                album = "Album",
                durationMs = 200_000L,
                coverUrl = null,
                localUrl = null,
                queueIndex = index,
                source = "netease",
            )
        }
        return NativeQueueSnapshot(
            stubs = stubs,
            currentMediaId = stubs.firstOrNull()?.mediaId.orEmpty(),
            currentIndex = if (stubs.isEmpty()) -1 else 0,
            playMode = playMode,
            loopWindow = false,
            generation = generation,
            queueLength = queueLength,
        )
    }

    private val defaultConfig = NativeHeartModeConfig(
        heartMode = true,
        wantMore = true,
        playlistId = "pl-1",
        type = "fromPlayAll",
        count = 2,
        startMusicId = "1001",
    )

    private fun createReplenisher(
        queue: NativeTrackQueue,
        bridge: HeartFakeBridge,
        scheduler: HeartManualScheduler,
        io: HeartManualExecutor,
        source: FakeHeartSource,
        store: NativeQueueDeltaStore = NativeQueueDeltaStore(),
        config: NativeHeartModeConfig = defaultConfig,
        resolver: NativeStubResolver = NativeStubResolver { stub, _ ->
            NeteaseResolveResult.Playable("https://cdn.test/${stub.trackId}.flac")
        },
        maxFetchAttempts: Int = NATIVE_HEART_MAX_FETCH_ATTEMPTS,
        retryBackoffMs: Long = 0L,
        retrySleeper: (Long) -> Unit = {},
        resolveConfig: NativeResolveConfig = NativeResolveConfig(enabled = true),
    ): NativeHeartModeReplenisher = NativeHeartModeReplenisher(
        queue = queue,
        bridge = bridge,
        scheduler = scheduler,
        ioExecutor = io,
        resolver = resolver,
        recommendationSource = source,
        deltaStore = store,
        initialConfig = config,
        initialResolveConfig = resolveConfig,
        maxFetchAttempts = maxFetchAttempts,
        retryBackoffMs = retryBackoffMs,
        retrySleeper = retrySleeper,
        clock = { 1_700_000_000_000L },
    )

    @Test
    fun waitsJsGraceThenAppendsMoreRcmdBatchAndRegistersDelta() {
        val queue = NativeTrackQueue()
        queue.update(queueSnapshot("1000", "1001", "1002"))
        val bridge = HeartFakeBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf("occ:1:1"),
            currentTrackIdValue = "1000",
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val source = FakeHeartSource().apply {
            moreHandler = { _, _ ->
                HeartRcmdResult.Tracks(
                    listOf(
                        heartTrack("2001"),
                        heartTrack("2002", algorithm = "Alg2"),
                        heartTrack("2003", algorithm = "Alg3"),
                        heartTrack("2004"),
                    ),
                )
            }
        }
        val store = NativeQueueDeltaStore()
        val replenisher = createReplenisher(queue, bridge, scheduler, io, source, store = store)

        assertTrue(replenisher.maybeSchedule("app_background"))
        assertEquals(NATIVE_HEART_JS_GRACE_MS, scheduler.lastDelayMs)
        assertTrue(source.moreCalls.isEmpty())

        // 宽限期结束前 JS 未补窗 -> 派发后台 IO
        scheduler.runAllDelayed()
        assertEquals(1, io.pendingCount())
        assertTrue(source.moreCalls.isEmpty())

        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(listOf(listOf("1000", "1001", "1002") to "1000"), source.moreCalls)
        val appended = bridge.appendedHistory.single()
        assertEquals(3, appended.size)
        assertEquals(listOf("2001", "2002", "2003"), appended.map { it.stub.trackId })
        assertEquals(listOf(3, 4, 5), appended.map { it.stub.queueIndex })
        assertEquals("netease||0|||2001", appended[0].stub.itemKey)
        assertEquals("netease", appended[0].stub.source)
        assertEquals("https://cdn.test/2001.flac", appended[0].resolvedUrl)
        assertTrue(appended[0].stub.mediaId.startsWith("occ:nh"))
        assertEquals(3, appended.map { it.stub.mediaId }.toSet().size)

        val deltaSnapshot = store.snapshot()
        assertEquals(3L, deltaSnapshot.revision)
        assertEquals(listOf("2001", "2002", "2003"), deltaSnapshot.tracks.map { it.trackId })
        assertEquals(listOf(3, 4, 5), deltaSnapshot.tracks.map { it.queueIndex })
        assertEquals(listOf("2001", "2002", "2003"), deltaSnapshot.tracks.map { it.mediaId }.map { media ->
            appended.first { it.stub.mediaId == media }.stub.trackId
        })
        assertTrue(deltaSnapshot.tracks.all { it.moreRcmd })
        assertEquals("Alg2", deltaSnapshot.tracks[1].algorithm)
        assertEquals(1, bridge.deltaNotifications.size)
        assertEquals(3, bridge.deltaNotifications.single().size)
        assertTrue(bridge.logs.any { it.contains("heart_mode action=apply") && it.contains("appended=3") })

        // 追加后尾部已超过阈值，不再重复调度
        assertFalse(replenisher.maybeSchedule("transition"))
    }

    /** 验证 151 首完整队列上下文过滤队首和中段重复曲目，并保留队尾存根与新曲 delta */
    @Test
    fun fullQueueContextFiltersHeadAndMiddleDuplicatesWithOnlyThreeTailStubs() {
        val fullIds = (1000..1150).map { it.toString() }
        val tailSnapshot = queueSnapshot("1148", "1149", "1150", queueLength = 151)
        val queue = NativeTrackQueue().apply {
            update(tailSnapshot.copy(
                stubs = tailSnapshot.stubs.mapIndexed { index, stub -> stub.copy(queueIndex = 148 + index) },
                currentIndex = 148,
            ))
        }
        val bridge = HeartFakeBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf("occ:1:1", "occ:1:2"),
            currentTrackIdValue = "1148",
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val source = FakeHeartSource().apply {
            moreHandler = { _, _ -> HeartRcmdResult.Tracks(
                listOf("1000", "1075", "1149", "2001", "2002", "2003").map { heartTrack(it) },
            ) }
        }
        val config = NativeHeartModeConfig.fromJson(JSONObject()
            .put("heartMode", true)
            .put("wantMore", true)
            .put("queueTrackIds", JSONArray(fullIds)))
        val store = NativeQueueDeltaStore()
        val replenisher = createReplenisher(queue, bridge, scheduler, io, source, store = store, config = config)

        assertTrue(replenisher.maybeSchedule("app_background"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(listOf("1148") + fullIds.filter { it != "1148" }, source.moreCalls.single().first)
        assertEquals("1148", source.moreCalls.single().second)
        val appended = bridge.appendedHistory.single()
        assertEquals(listOf("2001", "2002", "2003"), appended.map { it.stub.trackId })
        assertEquals(listOf(151, 152, 153), appended.map { it.stub.queueIndex })
        assertEquals(3L, store.snapshot().revision)
        assertEquals(listOf(1L, 2L, 3L), store.snapshot().tracks.map { it.revision })
        assertEquals(appended.map { it.stub.mediaId }, store.snapshot().tracks.map { it.mediaId })
        assertEquals(listOf("2001", "2002", "2003"), store.snapshot().tracks.map { it.trackId })
        assertEquals(3, queue.snapshot().stubs.size)
    }

    /** 验证桥接 ID 归一化后与队尾取并集，当前曲目保持首位且旧配置默认可用 */
    @Test
    fun normalizesQueueConfigAndUnionsTailIdsWithCurrentFirst() {
        val queue = NativeTrackQueue().apply { update(queueSnapshot("1002", "1003")) }
        val bridge = HeartFakeBridge(
            foreground = false, current = "occ:1:0", tail = mutableListOf(), currentTrackIdValue = "1002",
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val source = FakeHeartSource()
        val config = NativeHeartModeConfig.fromJson(JSONObject()
            .put("heartMode", true)
            .put("wantMore", true)
            .put("queueTrackIds", JSONArray(listOf(" 1000 ", "1000", "", "bad", "-1", "1.5", "1001"))))
        val replenisher = createReplenisher(queue, bridge, scheduler, io, source, config = config)

        assertTrue(replenisher.maybeSchedule("app_background"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(listOf("1002", "1000", "1001", "1003"), source.moreCalls.single().first)
        assertEquals(NativeHeartModeConfig(), NativeHeartModeConfig.fromJson(null))
        assertEquals(NativeHeartModeConfig(), NativeHeartModeConfig.fromJson(JSONObject()))
    }

    /** 验证有效去重 ID 达到 200 首时截断，当前曲目优先且完整配置末项仍参与去重 */
    @Test
    fun boundsNormalizedQueueIdsAndKeepsCurrentFirstOutsideTheConfigLimit() {
        val queue = NativeTrackQueue().apply { update(queueSnapshot("9000", "9001")) }
        val bridge = HeartFakeBridge(
            foreground = false, current = "occ:1:0", tail = mutableListOf(), currentTrackIdValue = "9000",
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val source = FakeHeartSource().apply {
            moreHandler = { _, _ -> HeartRcmdResult.Tracks(listOf(heartTrack("1199"), heartTrack("2001"))) }
        }
        val rawIds = JSONArray()
        repeat(220) { rawIds.put("invalid") }
        (1000..1219).forEach { rawIds.put(it.toString()).put(it.toString()) }
        val config = NativeHeartModeConfig.fromJson(JSONObject()
            .put("heartMode", true)
            .put("wantMore", true)
            .put("queueTrackIds", rawIds))
        val replenisher = createReplenisher(queue, bridge, scheduler, io, source, config = config)

        assertTrue(replenisher.maybeSchedule("app_background"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(listOf("9000") + (1000..1198).map { it.toString() }, source.moreCalls.single().first)
        assertEquals(listOf("2001"), bridge.appendedHistory.single().map { it.stub.trackId })
    }

    /** 验证派发后的配置更新不会改变本轮请求上下文和重复曲目过滤 */
    @Test
    fun dispatchUsesCapturedQueueConfigForContextAndDuplicateFiltering() {
        val queue = NativeTrackQueue().apply { update(queueSnapshot("1002")) }
        val bridge = HeartFakeBridge(
            foreground = false, current = "occ:1:0", tail = mutableListOf(), currentTrackIdValue = "1002",
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val source = FakeHeartSource().apply {
            moreHandler = { _, _ -> HeartRcmdResult.Tracks(listOf(heartTrack("1000"), heartTrack("2001"))) }
        }
        val initial = NativeHeartModeConfig.fromJson(JSONObject()
            .put("heartMode", true)
            .put("wantMore", true)
            .put("queueTrackIds", JSONArray(listOf("1000", "1001", "1002"))))
        val replenisher = createReplenisher(queue, bridge, scheduler, io, source, config = initial)

        assertTrue(replenisher.maybeSchedule("app_background"))
        scheduler.runAllDelayed()
        replenisher.updateConfig(defaultConfig)
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(listOf("1002", "1000", "1001"), source.moreCalls.single().first)
        assertEquals(listOf("2001"), bridge.appendedHistory.single().map { it.stub.trackId })
    }

    @Test
    fun fallsBackToIntelligenceListWithAlignedParamsAndBatchLimit() {
        val queue = NativeTrackQueue()
        queue.update(queueSnapshot("1000", "1001"))
        val bridge = HeartFakeBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf(),
            currentTrackIdValue = "1000",
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val fallbackTracks = (1..12).map { index ->
            heartTrack("${3000 + index}", recommended = true, moreRcmd = false)
        }
        val source = FakeHeartSource().apply {
            moreHandler = { _, _ -> HeartRcmdResult.Empty }
            fallbackHandler = { _, _, _, _, _ -> HeartRcmdResult.Tracks(fallbackTracks) }
        }
        val store = NativeQueueDeltaStore()
        val config = defaultConfig.copy(playlistId = "pl-456", count = 5, startMusicId = "1001")
        val replenisher = createReplenisher(queue, bridge, scheduler, io, source, store = store, config = config)

        assertTrue(replenisher.maybeSchedule("app_background"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(1, source.moreCalls.size)
        assertEquals(1, source.fallbackCalls.size)
        val fallbackCall = source.fallbackCalls.single()
        assertEquals("1000", fallbackCall.songId)
        assertEquals("fromPlayAll", fallbackCall.type)
        assertEquals("pl-456", fallbackCall.playlistId)
        assertEquals("1001", fallbackCall.startMusicId)
        assertEquals(5, fallbackCall.count)

        // 回退批次上限 10
        val appended = bridge.appendedHistory.single()
        assertEquals(10, appended.size)
        assertEquals("3001", appended.first().stub.trackId)
        assertEquals("3010", appended.last().stub.trackId)
        assertEquals(10, store.snapshot().tracks.size)
        assertTrue(store.snapshot().tracks.all { it.recommended == true && !it.moreRcmd })

        // playlistId 缺失时安全跳过回退
        val skipQueue = NativeTrackQueue()
        skipQueue.update(queueSnapshot("1000"))
        val skipBridge = HeartFakeBridge(foreground = false, current = "occ:1:0", tail = mutableListOf(), currentTrackIdValue = "1000")
        val skipScheduler = HeartManualScheduler()
        val skipIo = HeartManualExecutor()
        val skipSource = FakeHeartSource().apply { moreHandler = { _, _ -> HeartRcmdResult.Empty } }
        val skipReplenisher = createReplenisher(
            skipQueue,
            skipBridge,
            skipScheduler,
            skipIo,
            skipSource,
            config = defaultConfig.copy(playlistId = ""),
        )
        assertTrue(skipReplenisher.maybeSchedule("app_background"))
        skipScheduler.runAllDelayed()
        skipIo.runAll()
        skipScheduler.runAllImmediate()
        assertTrue(skipSource.fallbackCalls.isEmpty())
        assertTrue(skipBridge.appendedHistory.isEmpty())
        assertTrue(skipBridge.logs.any { it.contains("reason=missing_playlist_id") })
    }

    @Test
    fun dedupesExistingSkippedRemovedAndPendingTracksAcrossCycles() {
        val queue = NativeTrackQueue()
        queue.update(queueSnapshot("1000", "1001"))
        val bridge = HeartFakeBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf(),
            currentTrackIdValue = "1000",
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val resolverCalls = mutableListOf<String>()
        val source = FakeHeartSource().apply {
            moreHandler = { _, _ ->
                HeartRcmdResult.Tracks(
                    listOf(
                        heartTrack("1001"), // 已在队列
                        heartTrack("2002"), // 已手动移除
                        heartTrack("2003"), // 试听不可播 -> 跳过
                        heartTrack("2003"), // 批次内重复
                        heartTrack("2004"),
                        heartTrack("2005"),
                        heartTrack("2006"),
                    ),
                )
            }
        }
        val store = NativeQueueDeltaStore()
        val config = defaultConfig.copy(excludedTrackIds = setOf("2002"))
        val replenisher = createReplenisher(
            queue = queue,
            bridge = bridge,
            scheduler = scheduler,
            io = io,
            source = source,
            store = store,
            config = config,
            resolver = { stub, _ ->
                resolverCalls.add(stub.trackId)
                if (stub.trackId == "2003") {
                    NeteaseResolveResult.NeedPluginFallback("trial_clip")
                } else {
                    NeteaseResolveResult.Playable("https://cdn.test/${stub.trackId}.flac")
                }
            },
        )

        assertTrue(replenisher.maybeSchedule("app_background"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        // 1001 已在队列、2002 已移除，2003 跳过，批次内重复 2003 只解析一次，最终追加 2004/2005/2006
        assertEquals(listOf("2003", "2004", "2005", "2006"), resolverCalls)
        assertEquals(listOf("2004", "2005", "2006"), bridge.appendedHistory.single().map { it.stub.trackId })
        assertTrue(bridge.logs.any { it.contains("action=skip trackId=2003") })
        assertEquals(3, store.snapshot().tracks.size)

        // 第二轮：跳过集与已追加集、pending delta 一并参与去重
        resolverCalls.clear()
        bridge.current = "occ:1:0"
        bridge.tail.clear()
        source.moreHandler = { _, _ ->
            HeartRcmdResult.Tracks(
                listOf(
                    heartTrack("2003"),
                    heartTrack("2004"),
                    heartTrack("2007"),
                ),
            )
        }
        assertTrue(replenisher.maybeSchedule("transition"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(listOf("2007"), resolverCalls)
        assertEquals(
            listOf("2004", "2005", "2006", "2007"),
            bridge.appendedHistory.flatMap { batch -> batch.map { it.stub.trackId } },
        )
        assertEquals(4L, store.snapshot().revision)
    }

    @Test
    fun boundedRetryAndBackoffDoNotLoopForever() {
        val queue = NativeTrackQueue()
        queue.update(queueSnapshot("1000"))
        val bridge = HeartFakeBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf(),
            currentTrackIdValue = "1000",
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val sleeps = mutableListOf<Long>()
        val source = FakeHeartSource().apply {
            moreHandler = { _, _ -> HeartRcmdResult.Failure("rate_limited_509", retryable = true, statusCode = 509) }
            fallbackHandler = { _, _, _, _, _ -> HeartRcmdResult.Failure("transient:http_503", retryable = true, statusCode = 503) }
        }
        val replenisher = createReplenisher(
            queue = queue,
            bridge = bridge,
            scheduler = scheduler,
            io = io,
            source = source,
            maxFetchAttempts = 2,
            retryBackoffMs = 250L,
            retrySleeper = { sleeps.add(it) },
        )

        assertTrue(replenisher.maybeSchedule("app_background"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(2, source.moreCalls.size)
        assertEquals(2, source.fallbackCalls.size)
        assertEquals(listOf(250L, 250L), sleeps)
        assertTrue(bridge.appendedHistory.isEmpty())
        assertTrue(bridge.logs.any { it.contains("action=retry endpoint=more_rcmd") })
        assertTrue(bridge.logs.any { it.contains("action=retry endpoint=intelligence") })
        assertTrue(bridge.logs.any { it.contains("endpoint=more_rcmd outcome=failure") })

        // 非可重试失败各只尝试一次
        val nonRetrySource = FakeHeartSource().apply {
            moreHandler = { _, _ -> HeartRcmdResult.Failure("not_logged_in_301", retryable = false, statusCode = 301) }
            fallbackHandler = { _, _, _, _, _ -> HeartRcmdResult.Failure("not_logged_in_301", retryable = false, statusCode = 301) }
        }
        val nonRetryQueue = NativeTrackQueue()
        nonRetryQueue.update(queueSnapshot("1000"))
        val nonRetryBridge = HeartFakeBridge(foreground = false, current = "occ:1:0", tail = mutableListOf(), currentTrackIdValue = "1000")
        val nonRetryScheduler = HeartManualScheduler()
        val nonRetryIo = HeartManualExecutor()
        val nonRetryReplenisher = createReplenisher(
            nonRetryQueue,
            nonRetryBridge,
            nonRetryScheduler,
            nonRetryIo,
            nonRetrySource,
            maxFetchAttempts = 3,
        )
        assertTrue(nonRetryReplenisher.maybeSchedule("app_background"))
        nonRetryScheduler.runAllDelayed()
        nonRetryIo.runAll()
        nonRetryScheduler.runAllImmediate()
        assertEquals(1, nonRetrySource.moreCalls.size)
        assertEquals(1, nonRetrySource.fallbackCalls.size)
        assertTrue(nonRetryBridge.appendedHistory.isEmpty())
    }

    @Test
    fun cancelsOnForegroundPauseQueueResetAndDropsStaleResults() {
        data class Fixture(
            val bridge: HeartFakeBridge,
            val source: FakeHeartSource,
            val replenisher: NativeHeartModeReplenisher,
            val scheduler: HeartManualScheduler,
            val io: HeartManualExecutor,
        )

        fun newFixture(): Fixture {
            val queue = NativeTrackQueue()
            queue.update(queueSnapshot("1000"))
            val bridge = HeartFakeBridge(
                foreground = false,
                current = "occ:1:0",
                tail = mutableListOf(),
                currentTrackIdValue = "1000",
            )
            val source = FakeHeartSource().apply {
                moreHandler = { _, _ -> HeartRcmdResult.Tracks(listOf(heartTrack("2001"))) }
            }
            val scheduler = HeartManualScheduler()
            val io = HeartManualExecutor()
            val replenisher = createReplenisher(
                queue,
                bridge,
                scheduler,
                io,
                source,
            )
            return Fixture(bridge, source, replenisher, scheduler, io)
        }

        // 1. 宽限期后派发 IO，但回前台取消 epoch -> 后台任务不发起网络
        var fixture = newFixture()
        assertTrue(fixture.replenisher.maybeSchedule("app_background"))
        fixture.scheduler.runAllDelayed()
        fixture.replenisher.onAppForeground()
        fixture.io.runAll()
        fixture.scheduler.runAllImmediate()
        assertTrue(fixture.source.moreCalls.isEmpty())
        assertTrue(fixture.bridge.appendedHistory.isEmpty())

        // 2. IO 完成并回投主线程前队列重置 -> 丢弃结果
        fixture = newFixture()
        assertTrue(fixture.replenisher.maybeSchedule("app_background"))
        fixture.scheduler.runAllDelayed()
        fixture.io.runAll()
        fixture.replenisher.onQueueReset()
        fixture.scheduler.runAllImmediate()
        assertTrue(fixture.bridge.appendedHistory.isEmpty())

        // 3. 主线程应用前暂停 -> wantsPlay=false 丢弃
        fixture = newFixture()
        assertTrue(fixture.replenisher.maybeSchedule("app_background"))
        fixture.scheduler.runAllDelayed()
        fixture.io.runAll()
        fixture.bridge.wantsPlayFlag = false
        fixture.scheduler.runAllImmediate()
        assertTrue(fixture.bridge.appendedHistory.isEmpty())
    }

    @Test
    fun respectsKillSwitchGuardsAndClearsDeltaOnHeartExit() {
        val queue = NativeTrackQueue()
        queue.update(queueSnapshot("1000"))
        val bridge = HeartFakeBridge(
            foreground = true,
            current = "occ:1:0",
            tail = mutableListOf(),
            currentTrackIdValue = "1000",
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val source = FakeHeartSource()
        val store = NativeQueueDeltaStore()
        val replenisher = createReplenisher(queue, bridge, scheduler, io, source, store = store)

        // 前台、单曲循环、暂停、尾部充足时均不调度；整窗循环不再阻断心动续推
        assertFalse(replenisher.maybeSchedule("foreground"))
        bridge.foreground = false
        bridge.loopWindowArmed = true
        assertTrue(replenisher.maybeSchedule("loop_window_armed"))
        replenisher.onPlaybackPaused()
        bridge.repeatOneFlag = true
        assertFalse(replenisher.maybeSchedule("repeat_one"))
        bridge.repeatOneFlag = false
        bridge.wantsPlayFlag = false
        assertFalse(replenisher.maybeSchedule("paused"))
        bridge.wantsPlayFlag = true
        bridge.tail.addAll(listOf("a", "b", "c"))
        assertFalse(replenisher.maybeSchedule("tail_ok"))
        bridge.tail.clear()

        // 运行时总开关关闭时禁止调度
        replenisher.updateResolveConfig(NativeResolveConfig(enabled = false))
        assertFalse(replenisher.maybeSchedule("disabled"))
        replenisher.updateResolveConfig(NativeResolveConfig(enabled = true))
        assertTrue(replenisher.maybeSchedule("enabled"))
        replenisher.onPlaybackPaused()

        // 关闭自动续推只取消调度，不丢弃已追加 delta
        val seeded = store.appendAll(
            listOf(
                NativeAppendedTrackDelta(
                    mediaId = "occ:nh-1:1",
                    itemKey = "netease||0|||2001",
                    trackId = "2001",
                    queueIndex = 1,
                    track = heartTrack("2001"),
                    moreRcmd = true,
                ),
            ),
        ).single()
        replenisher.updateConfig(defaultConfig.copy(wantMore = false))
        assertEquals(1, store.pendingCount())
        assertFalse(replenisher.maybeSchedule("want_more_off"))

        // 快照切回普通列表或空队列时清空待同步 delta
        replenisher.updateConfig(defaultConfig)
        replenisher.onQueueSnapshotUpdated(queueSnapshot("1000", playMode = "list"))
        assertEquals(0, store.pendingCount())
        assertTrue(store.revision() >= seeded.revision)

        // 退出心动模式清空 delta 且不再调度
        store.appendAll(
            listOf(
                NativeAppendedTrackDelta(
                    mediaId = "occ:nh-2:1",
                    itemKey = "netease||0|||2002",
                    trackId = "2002",
                    queueIndex = 1,
                    track = heartTrack("2002"),
                    moreRcmd = true,
                ),
            ),
        )
        replenisher.updateConfig(defaultConfig.copy(heartMode = false))
        assertEquals(0, store.pendingCount())
        assertFalse(replenisher.maybeSchedule("heart_exit"))
    }

    @Test
    fun allowsReplenishWhenLoopWindowArmedBreaksRepeatAllBeforeAppendAndReschedulesAfterTailDrains() {
        val queue = NativeTrackQueue()
        queue.update(queueSnapshot("1000", "1001"))
        val bridge = HeartFakeBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf(),
            currentTrackIdValue = "1000",
            loopWindowArmed = true,
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val source = FakeHeartSource().apply {
            moreHandler = { _, _ ->
                HeartRcmdResult.Tracks(
                    listOf(
                        heartTrack("2001"),
                        heartTrack("2002"),
                        heartTrack("2003"),
                        heartTrack("2004"),
                    ),
                )
            }
        }
        val store = NativeQueueDeltaStore()
        val replenisher = createReplenisher(queue, bridge, scheduler, io, source, store = store)

        // 整窗循环期间仍允许调度，主线程应用前先解除 REPEAT_MODE_ALL 再追加
        assertTrue(replenisher.maybeSchedule("transition"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(1, bridge.loopBreakCalls)
        assertFalse(bridge.loopWindowArmed)
        assertTrue(bridge.appendObservedLoopArmed.isNotEmpty())
        assertTrue(bridge.appendObservedLoopArmed.all { !it })
        assertTrue(bridge.logs.any { it.contains("heart_mode action=break_loop_window") })
        assertEquals(listOf("2001", "2002", "2003"), bridge.appendedHistory.single().map { it.stub.trackId })
        assertEquals(listOf("2001", "2002", "2003"), store.snapshot().tracks.map { it.trackId })

        // 补歌后尾部充足不重复调度；尾部再次耗尽后可继续下一轮续推
        assertFalse(replenisher.maybeSchedule("transition"))
        bridge.tail.clear()
        source.moreHandler = { _, _ ->
            HeartRcmdResult.Tracks(
                listOf(
                    heartTrack("2004"),
                    heartTrack("2005"),
                    heartTrack("2006"),
                    heartTrack("2007"),
                ),
            )
        }
        assertTrue(replenisher.maybeSchedule("transition"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertEquals(
            listOf("2001", "2002", "2003", "2004", "2005", "2006"),
            bridge.appendedHistory.flatMap { batch -> batch.map { it.stub.trackId } },
        )
        assertEquals(6L, store.snapshot().revision)
        assertEquals(1, bridge.loopBreakCalls)
        assertFalse(bridge.loopWindowArmed)
    }

    @Test
    fun abortsHeartAppendWhenLoopWindowBreakFails() {
        val queue = NativeTrackQueue()
        queue.update(queueSnapshot("1000"))
        val bridge = HeartFakeBridge(
            foreground = false,
            current = "occ:1:0",
            tail = mutableListOf(),
            currentTrackIdValue = "1000",
            loopWindowArmed = true,
            canBreakLoop = false,
        )
        val scheduler = HeartManualScheduler()
        val io = HeartManualExecutor()
        val source = FakeHeartSource().apply {
            moreHandler = { _, _ -> HeartRcmdResult.Tracks(listOf(heartTrack("2001"))) }
        }
        val store = NativeQueueDeltaStore()
        val replenisher = createReplenisher(queue, bridge, scheduler, io, source, store = store)

        assertTrue(replenisher.maybeSchedule("transition"))
        scheduler.runAllDelayed()
        io.runAll()
        scheduler.runAllImmediate()

        assertTrue(bridge.appendedHistory.isEmpty())
        assertEquals(0, store.pendingCount())
        assertTrue(bridge.loopWindowArmed)
        assertTrue(bridge.logs.any { it.contains("reason=loop_window_break_failed") })
    }
}

private data class FallbackCall(
    val songId: String,
    val type: String,
    val playlistId: String,
    val startMusicId: String,
    val count: Int,
)

private class FakeHeartSource : NativeHeartRecommendationSource {
    val moreCalls = mutableListOf<Pair<List<String>, String>>()
    val fallbackCalls = mutableListOf<FallbackCall>()
    var moreHandler: (List<String>, String) -> HeartRcmdResult = { _, _ -> HeartRcmdResult.Empty }
    var fallbackHandler: (String, String, String, String, Int) -> HeartRcmdResult =
        { _, _, _, _, _ -> HeartRcmdResult.Empty }

    override fun fetchMoreRcmd(songIds: List<String>, currentSongId: String): HeartRcmdResult {
        moreCalls.add(songIds.toList() to currentSongId)
        return moreHandler(songIds, currentSongId)
    }

    override fun fetchIntelligenceList(
        songId: String,
        type: String,
        playlistId: String,
        startMusicId: String,
        count: Int,
    ): HeartRcmdResult {
        fallbackCalls.add(FallbackCall(songId, type, playlistId, startMusicId, count))
        return fallbackHandler(songId, type, playlistId, startMusicId, count)
    }
}

private class HeartFakeBridge(
    var foreground: Boolean,
    var current: String,
    val tail: MutableList<String>,
    var currentTrackIdValue: String = "",
    var wantsPlayFlag: Boolean = true,
    var repeatOneFlag: Boolean = false,
    var loopWindowArmed: Boolean = false,
    var canBreakLoop: Boolean = true,
) : NativeReplenishPlayerBridge {
    val appendedHistory = mutableListOf<List<NativeResolvedWindowItem>>()
    val appendObservedLoopArmed = mutableListOf<Boolean>()
    val deltaNotifications = mutableListOf<List<NativeAppendedTrackDelta>>()
    val logs = mutableListOf<String>()
    var loopBreakCalls: Int = 0

    override fun isAppInForeground(): Boolean = foreground
    override fun wantsPlay(): Boolean = wantsPlayFlag
    override fun isRepeatOne(): Boolean = repeatOneFlag
    override fun isLoopWindowArmed(): Boolean = loopWindowArmed

    override fun breakLoopWindowForHeartAppend(): Boolean {
        if (!canBreakLoop || !loopWindowArmed) return false
        loopWindowArmed = false
        loopBreakCalls += 1
        return true
    }

    override fun currentMediaId(): String = current
    override fun currentTrackId(): String = currentTrackIdValue
    override fun tailMediaIds(): List<String> = tail.toList()

    override fun appendResolvedItems(items: List<NativeResolvedWindowItem>) {
        appendedHistory.add(items)
        appendObservedLoopArmed.add(loopWindowArmed)
        items.forEach { tail.add(it.stub.mediaId) }
    }

    override fun onNativeAppendedTracks(deltas: List<NativeAppendedTrackDelta>) {
        deltaNotifications.add(deltas)
    }

    override fun logNote(message: String) {
        logs.add(message)
    }
}

private class HeartManualScheduler : NativeMainScheduler {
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

private class HeartManualExecutor : Executor {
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
