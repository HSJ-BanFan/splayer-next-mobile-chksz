package com.splayer.next.plugins

import android.content.Context
import org.json.JSONObject
import java.util.concurrent.Executor

/** 后台心动模式续推前等待渲染层先行的宽限期（毫秒） */
internal const val NATIVE_HEART_JS_GRACE_MS = 1_500L

/** ExoPlayer 当前曲之后的尾部曲目数小于等于该阈值时触发原生心动续推 */
internal const val NATIVE_HEART_REFILL_THRESHOLD = 2

/** 原生心动续推维护的尾部目标深度 */
internal const val NATIVE_HEART_TARGET_TAIL_SIZE = 3

/** 「更多推荐」主接口每批最多追加数量 */
internal const val NATIVE_HEART_MORE_RCMD_BATCH_SIZE = 3

/** 智能播放列表回退接口每批最多追加数量 */
internal const val NATIVE_HEART_FALLBACK_BATCH_SIZE = 10

/** 单轮网络请求有界尝试次数（含首次） */
internal const val NATIVE_HEART_MAX_FETCH_ATTEMPTS = 2

/** 可重试失败后的退避时长（毫秒） */
internal const val NATIVE_HEART_RETRY_BACKOFF_MS = 800L

/** 单轮解析连续遇到不可播曲目的跳过上限 */
internal const val NATIVE_HEART_MAX_CONSECUTIVE_FALLBACK_SKIPS = 5

/** 待同步 delta 缓存容量上限，超出时淘汰最早条目 */
internal const val MAX_NATIVE_QUEUE_DELTA_ENTRIES = 64

/** 心动模式接口单次携带歌曲 ID 上限 */
internal const val MAX_NATIVE_HEART_TRACK_IDS = 200

/** 单轮推荐候选中最多扫描的曲目数，去重后再按批次上限解析与追加 */
private const val NATIVE_HEART_CANDIDATE_SCAN_LIMIT = 30

/**
 * 渲染层同步到原生的心动模式续推配置
 * @param heartMode - 当前是否处于心动模式
 * @param wantMore - 用户是否开启自动追加「更多推荐」
 * @param playlistId - 喜欢歌单 ID，缺失时跳过智能播放列表回退
 * @param type - 智能播放列表类型（fromPlayAll / fromPlayOne）
 * @param count - 智能播放列表推荐批次数
 * @param startMusicId - 智能播放列表起始曲目 ID
 * @param excludedTrackIds - 本轮已手动移除的曲目 ID（有界）
 * @param queueTrackIds - 完整队列的网易云曲目 ID，按顺序去重且最多 200 首，与播放窗口分离
 */
internal data class NativeHeartModeConfig(
    val heartMode: Boolean = false,
    val wantMore: Boolean = false,
    val playlistId: String = "",
    val type: String = "fromPlayAll",
    val count: Int = 1,
    val startMusicId: String = "",
    val excludedTrackIds: Set<String> = emptySet(),
    val queueTrackIds: List<String> = emptyList(),
) {
    /** 当前是否允许原生后台续推 */
    val active: Boolean get() = heartMode && wantMore

    companion object {
        /**
         * 从桥接 JSON 参数解析续推配置，缺失或超限字段安全收敛
         * @param raw - 渲染层传入的参数对象
         * @returns 归一化后的续推配置
         */
        fun fromJson(raw: JSONObject?): NativeHeartModeConfig {
            if (raw == null) return NativeHeartModeConfig()
            val excluded = LinkedHashSet<String>()
            val array = raw.optJSONArray("excludedTrackIds")
            if (array != null) {
                val limit = minOf(array.length(), MAX_NATIVE_HEART_TRACK_IDS)
                for (index in 0 until limit) {
                    val id = array.optString(index, "").trim()
                    if (id.isNotEmpty() && id.length <= MAX_STUB_FIELD_LENGTH) excluded.add(id)
                }
            }
            val queueIds = LinkedHashSet<String>()
            val queueArray = raw.optJSONArray("queueTrackIds")
            if (queueArray != null) {
                for (index in 0 until queueArray.length()) {
                    val id = queueArray.optString(index, "").trim()
                    if (id.length <= MAX_STUB_FIELD_LENGTH && id.isDigitsId()) queueIds.add(id)
                    if (queueIds.size >= MAX_NATIVE_HEART_TRACK_IDS) break
                }
            }
            return NativeHeartModeConfig(
                heartMode = raw.optBoolean("heartMode", false),
                wantMore = raw.optBoolean("wantMore", false),
                playlistId = raw.optString("playlistId", "").trim().take(MAX_STUB_FIELD_LENGTH),
                type = raw.optString("type", "").trim().ifEmpty { "fromPlayAll" }.take(64),
                count = raw.optInt("count", 1).coerceIn(1, MAX_NATIVE_HEART_TRACK_IDS),
                startMusicId = raw.optString("startMusicId", "").trim().take(MAX_STUB_FIELD_LENGTH),
                excludedTrackIds = excluded,
                queueTrackIds = queueIds.toList(),
            )
        }
    }
}

/**
 * 原生后台追加曲目的待同步增量
 * @param revision - 单调递增的确认版本（append 时分配）
 * @param mediaId - 与 ExoPlayer 媒体项一致的播放身份
 * @param itemKey - 规范曲目身份键
 * @param trackId - 网易云曲目业务 ID
 * @param queueIndex - 追加后的队列下标
 * @param track - 完整推荐曲目元数据
 * @param moreRcmd - 是否为「更多推荐」续推曲目
 * @param algorithm - 推荐算法标记
 * @param recommended - 是否为 AI 推荐曲目
 */
internal data class NativeAppendedTrackDelta(
    val revision: Long = 0L,
    val mediaId: String,
    val itemKey: String,
    val trackId: String,
    val queueIndex: Int,
    val track: NativeHeartTrack,
    val moreRcmd: Boolean,
    val algorithm: String? = null,
    val recommended: Boolean? = null,
) {
    /**
     * 序列化为桥接层 `nativeAppendedTracks` 单条增量对象
     * @returns 增量 JSON
     */
    fun toBridgeJson(): JSONObject = JSONObject().apply {
        put("revision", revision)
        put("mediaId", mediaId)
        put("itemKey", itemKey)
        put("trackId", trackId)
        put("queueIndex", queueIndex)
        if (moreRcmd) put("moreRcmd", true)
        algorithm?.takeIf { it.isNotBlank() }?.let { put("algorithm", it) }
        recommended?.let { put("recommended", it) }
        put("track", track.toTrackJson())
    }
}

/**
 * 待确认原生追加增量的不可变快照
 * @param revision - 当前最新单调版本
 * @param tracks - 未确认增量，按 revision 升序排列
 */
internal data class NativeQueueDeltaSnapshot(
    val revision: Long,
    val tracks: List<NativeAppendedTrackDelta>,
)

/**
 * 有界、单调版本的原生追加曲目 delta 存储
 *
 * 渲染层确认前保留以便回前台或 WebView 重建后按顺序重放；
 * 超出容量时淘汰最早条目，已确认条目立即移除
 */
internal class NativeQueueDeltaStore(
    private val maxEntries: Int = MAX_NATIVE_QUEUE_DELTA_ENTRIES,
) {
    private val lock = Any()
    private var lastRevision: Long = 0L
    private val pending = ArrayDeque<NativeAppendedTrackDelta>()

    /**
     * 读取当前最新单调版本
     * @returns 最新 revision，从未追加时为 0
     */
    fun revision(): Long = synchronized(lock) { lastRevision }

    /**
     * 追加一批待同步增量并分配单调递增 revision
     * @param deltas - 待登记的增量列表
     * @returns 已分配 revision 的增量列表
     */
    fun appendAll(deltas: List<NativeAppendedTrackDelta>): List<NativeAppendedTrackDelta> =
        synchronized(lock) {
            if (deltas.isEmpty()) return emptyList()
            val assigned = ArrayList<NativeAppendedTrackDelta>(deltas.size)
            for (delta in deltas) {
                lastRevision += 1L
                val next = delta.copy(revision = lastRevision)
                pending.addLast(next)
                assigned.add(next)
                while (pending.size > maxEntries) {
                    pending.removeFirst()
                }
            }
            assigned
        }

    /**
     * 读取全部未确认增量快照
     * @returns 最新版本与按顺序排列的待同步增量
     */
    fun snapshot(): NativeQueueDeltaSnapshot = synchronized(lock) {
        NativeQueueDeltaSnapshot(revision = lastRevision, tracks = pending.toList())
    }

    /**
     * 确认并移除指定版本及之前的增量，重复确认幂等
     * @param revision - 渲染层已落地的最高 revision，<=0 时忽略
     * @param mediaIds - 可选按 mediaId 精确确认
     * @returns 本次移除的条目数
     */
    fun ack(revision: Long, mediaIds: Collection<String> = emptyList()): Int =
        synchronized(lock) {
            val mediaIdSet = mediaIds.asSequence().map { it.trim() }.filter { it.isNotEmpty() }.toSet()
            if (revision <= 0L && mediaIdSet.isEmpty()) return 0
            var removed = 0
            val iterator = pending.iterator()
            while (iterator.hasNext()) {
                val item = iterator.next()
                if ((revision > 0L && item.revision <= revision) || item.mediaId in mediaIdSet) {
                    iterator.remove()
                    removed += 1
                }
            }
            removed
        }

    /** 读取当前待确认条目数 */
    fun pendingCount(): Int = synchronized(lock) { pending.size }

    /** 清空全部待确认增量（保持 revision 单调不回退） */
    fun clear() {
        synchronized(lock) { pending.clear() }
    }
}

/** 心动模式推荐接口抽象，生产环境走 NeteaseHeartModeApi，单测可注入假实现 */
internal interface NativeHeartRecommendationSource {
    /**
     * 请求「更多推荐」主接口
     * @param songIds - 当前队列中的网易云曲目 ID
     * @param currentSongId - 当前播放曲目 ID
     * @returns 严格解析后的推荐结果
     */
    fun fetchMoreRcmd(songIds: List<String>, currentSongId: String): HeartRcmdResult

    /**
     * 请求智能播放列表回退接口
     * @param songId - 当前播放曲目 ID
     * @param type - 推荐类型
     * @param playlistId - 喜欢歌单 ID
     * @param startMusicId - 起始曲目 ID
     * @param count - 推荐批次数
     * @returns 严格解析后的推荐结果
     */
    fun fetchIntelligenceList(
        songId: String,
        type: String,
        playlistId: String,
        startMusicId: String,
        count: Int,
    ): HeartRcmdResult
}

/** 基于 NeteaseHeartModeApi 的生产推荐源 */
internal class NeteaseHeartRecommendationSource(
    private val api: NeteaseHeartModeApi,
) : NativeHeartRecommendationSource {
    override fun fetchMoreRcmd(songIds: List<String>, currentSongId: String): HeartRcmdResult =
        api.fetchMoreRcmd(songIds, currentSongId)

    override fun fetchIntelligenceList(
        songId: String,
        type: String,
        playlistId: String,
        startMusicId: String,
        count: Int,
    ): HeartRcmdResult = api.fetchIntelligenceList(songId, type, playlistId, startMusicId, count)

    companion object {
        /**
         * 基于共享 CookieJar 创建生产推荐源
         * @param context - 任意 Android Context
         * @returns 生产推荐源
         */
        fun forContext(context: Context): NeteaseHeartRecommendationSource =
            NeteaseHeartRecommendationSource(NeteaseHeartModeApi.forContext(context))
    }
}

/**
 * 后台心动模式续推器
 *
 * 应用在后台且心动模式尾部不足时，先等 JS 1500ms 宽限期，超时后在后台 IO 线程拉取推荐、
 * 去重并解析可播地址，回到主线程二次校验 wantsPlay / 代次后再追加到 ExoPlayer 尾部，
 * 同时登记待同步 delta 供渲染层回前台或重建后落地 Pinia 队列
 */
internal class NativeHeartModeReplenisher(
    private val queue: NativeTrackQueue,
    private val bridge: NativeReplenishPlayerBridge,
    private val scheduler: NativeMainScheduler,
    private val ioExecutor: Executor,
    private val resolver: NativeStubResolver,
    private val recommendationSource: NativeHeartRecommendationSource,
    private val deltaStore: NativeQueueDeltaStore,
    private val pluginFallbackResolver: NativePluginFallbackResolver? = null,
    initialConfig: NativeHeartModeConfig = NativeHeartModeConfig(),
    initialResolveConfig: NativeResolveConfig = NativeResolveConfig(),
    private val graceDelayMs: Long = NATIVE_HEART_JS_GRACE_MS,
    private val refillThreshold: Int = NATIVE_HEART_REFILL_THRESHOLD,
    private val targetTailSize: Int = NATIVE_HEART_TARGET_TAIL_SIZE,
    private val maxFetchAttempts: Int = NATIVE_HEART_MAX_FETCH_ATTEMPTS,
    private val retryBackoffMs: Long = NATIVE_HEART_RETRY_BACKOFF_MS,
    private val retrySleeper: (Long) -> Unit = { Thread.sleep(it) },
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val maxConsecutiveSkips: Int = NATIVE_HEART_MAX_CONSECUTIVE_FALLBACK_SKIPS,
) {
    @Volatile
    private var config: NativeHeartModeConfig = initialConfig

    @Volatile
    private var resolveConfig: NativeResolveConfig = initialResolveConfig

    /** 单调递增的代次，用于丢弃过期宽限回调与迟到的异步结果 */
    @Volatile
    private var epoch: Long = 0L

    /** 挂起中的 JS 宽限期定时器 */
    private var pendingGrace: NativeCancellable? = null

    /** 当前是否已有后台 IO 任务在途（单飞保护） */
    private var inFlight: Boolean = false

    /** 在途任务对应的代次 */
    private var inFlightEpoch: Long = -1L

    /** 本会话单调递增的原生追加身份序号 */
    private var occurrenceSerial: Long = 0L

    /** 本轮已跳过（不可播/失败）的曲目 ID，避免重复解析 */
    private val skippedTrackIds = LinkedHashSet<String>()

    /** 本轮已原生追加的曲目 ID，避免续推重复 */
    private val appendedTrackIds = LinkedHashSet<String>()

    /**
     * 更新心动模式续推配置，退出心动模式时清空待同步 delta
     * @param next - 新的续推配置
     */
    fun updateConfig(next: NativeHeartModeConfig) {
        config = next
        if (!next.heartMode) {
            deltaStore.clear()
            cancelAll("heart_mode_exit")
            return
        }
        if (!next.active) cancelAll("want_more_disabled")
    }

    /**
     * 更新取址配置（含运行时总开关）
     * @param next - 新的取址配置
     */
    fun updateResolveConfig(next: NativeResolveConfig) {
        resolveConfig = next
        if (!next.enabled) cancelAll("config_disabled")
    }

    /** 应用回到前台时取消待执行与在途续推，把控制权交还 JS */
    fun onAppForeground() {
        cancelAll("app_foreground")
    }

    /** JS 成功下发播放窗口时取消原生续推 */
    fun onJsWindowRefilled() {
        cancelAll("js_set_next_items")
    }

    /** 播放暂停、停止或焦点中断时取消在途续推 */
    fun onPlaybackPaused() {
        cancelAll("playback_paused")
    }

    /** 队列整体替换（装载新曲）时作废旧会话与待同步 delta */
    fun onPlaybackReplaced() {
        skippedTrackIds.clear()
        appendedTrackIds.clear()
        deltaStore.clear()
        cancelAll("playback_replaced")
    }

    /** 队列被清空或退出心动模式时作废在途任务 */
    fun onQueueReset() {
        skippedTrackIds.clear()
        cancelAll("queue_reset")
    }

    /**
     * 渲染层同步队列快照后调用：非心动模式或空队列时清空待同步 delta
     * @param snapshot - 最新原生队列快照
     */
    fun onQueueSnapshotUpdated(snapshot: NativeQueueSnapshot) {
        if (snapshot.stubs.isEmpty() || snapshot.playMode != "heart") {
            skippedTrackIds.clear()
            appendedTrackIds.clear()
            deltaStore.clear()
            cancelAll("heart_queue_cleared")
            return
        }
        cancelAll("queue_snapshot_updated")
    }

    /** 服务销毁时释放定时任务与在途任务 */
    fun release() {
        skippedTrackIds.clear()
        appendedTrackIds.clear()
        cancelAll("service_destroy")
    }

    /**
     * 在主线程评估是否安排一次后台心动续推
     * @param trigger - 触发来源标识
     * @returns 是否进入宽限期或已有同代次任务在途
     */
    fun maybeSchedule(trigger: String): Boolean {
        if (!canTriggerReplenish()) return false
        if (pendingGrace != null || inFlight) return true
        val scheduledEpoch = epoch
        pendingGrace = scheduler.postDelayed(graceDelayMs) {
            onGraceElapsed(scheduledEpoch, trigger)
        }
        bridge.logNote("heart_mode action=schedule trigger=$trigger epoch=$scheduledEpoch")
        return true
    }

    private fun canTriggerReplenish(): Boolean {
        val activeConfig = config
        if (!activeConfig.active) return false
        if (!resolveConfig.enabled) return false
        if (bridge.isAppInForeground()) return false
        if (!bridge.wantsPlay()) return false
        if (bridge.isRepeatOne()) return false
        val currentMediaId = bridge.currentMediaId()
        if (currentMediaId.isEmpty()) return false
        if (bridge.tailMediaIds().size > refillThreshold) return false
        val snapshot = queue.snapshot()
        if (snapshot.stubs.isEmpty()) return false
        return currentSongId(snapshot, currentMediaId, bridge.currentTrackId()).isNotEmpty()
    }

    private fun cancelAll(reason: String) {
        pendingGrace?.cancel()
        pendingGrace = null
        epoch += 1L
        inFlight = false
        inFlightEpoch = -1L
        pluginFallbackResolver?.cancelAll()
        bridge.logNote("heart_mode action=cancel reason=$reason epoch=$epoch")
    }

    /**
     * 宽限期结束后捕获本轮配置与队列，派发后台续推
     * @param expectedEpoch - 调度时的取消代次
     * @param trigger - 本轮续推触发来源
     */
    private fun onGraceElapsed(expectedEpoch: Long, trigger: String) {
        pendingGrace = null
        if (expectedEpoch != epoch || inFlight) return
        if (!canTriggerReplenish()) return
        val currentMediaId = bridge.currentMediaId()
        val snapshot = queue.snapshot()
        val currentId = currentSongId(snapshot, currentMediaId, bridge.currentTrackId())
        if (currentId.isEmpty()) return
        val queueGeneration = queue.generation()
        val activeConfig = config
        val activeResolveConfig = resolveConfig
        val songIds = collectSongIds(snapshot, currentId, activeConfig)
        val needed = (targetTailSize - bridge.tailMediaIds().size).coerceAtLeast(1)
        val skippedSnapshot = skippedTrackIds.toSet()
        val appendedSnapshot = appendedTrackIds.toSet()

        inFlight = true
        inFlightEpoch = expectedEpoch
        bridge.logNote(
            "heart_mode action=dispatch trigger=$trigger epoch=$expectedEpoch currentSongId=$currentId " +
                "songs=${songIds.size} needed=$needed",
        )
        ioExecutor.execute {
            runBackgroundFetch(
                expectedEpoch = expectedEpoch,
                expectedQueueGeneration = queueGeneration,
                trigger = trigger,
                currentSongId = currentId,
                songIds = songIds,
                activeConfig = activeConfig,
                activeResolveConfig = activeResolveConfig,
                snapshot = snapshot,
                skippedSnapshot = skippedSnapshot,
                appendedSnapshot = appendedSnapshot,
            )
        }
    }

    private fun currentSongId(
        snapshot: NativeQueueSnapshot,
        currentMediaId: String,
        bridgeTrackId: String,
    ): String {
        val matchedStub = snapshot.stubs.firstOrNull { it.mediaId == currentMediaId }
        if (matchedStub != null) {
            return if (matchedStub.source.equals("netease", ignoreCase = true)) {
                matchedStub.trackId.takeIf { it.isDigitsId() }.orEmpty()
            } else {
                ""
            }
        }
        return bridgeTrackId.trim().takeIf { it.isDigitsId() }.orEmpty()
    }

    /**
     * 以当前曲目开头合并完整队列身份与队尾存根，限制接口上下文为 200 首
     * @param snapshot - 本轮队尾播放窗口快照
     * @param currentSongId - 当前网易云曲目 ID
     * @param activeConfig - 派发时捕获的完整队列配置
     * @returns 按顺序去重的推荐接口歌曲上下文
     */
    private fun collectSongIds(
        snapshot: NativeQueueSnapshot,
        currentSongId: String,
        activeConfig: NativeHeartModeConfig,
    ): List<String> {
        val ids = LinkedHashSet<String>()
        ids.add(currentSongId)
        for (id in activeConfig.queueTrackIds) {
            if (ids.size >= MAX_NATIVE_HEART_TRACK_IDS) break
            ids.add(id)
        }
        for (stub in snapshot.stubs) {
            if (ids.size >= MAX_NATIVE_HEART_TRACK_IDS) break
            if (!stub.source.equals("netease", ignoreCase = true)) continue
            if (!stub.trackId.isDigitsId()) continue
            ids.add(stub.trackId)
        }
        return ids.toList()
    }

    /**
     * 使用本轮配置取推荐并过滤完整队列中已有的曲目，解析后交回主线程追加
     * @param expectedEpoch - 派发时的取消代次
     * @param expectedQueueGeneration - 派发时的队列代次
     * @param trigger - 本轮续推触发来源
     * @param currentSongId - 当前网易云曲目 ID
     * @param songIds - 当前曲目优先的有界歌曲上下文
     * @param activeConfig - 派发时捕获的心动配置
     * @param activeResolveConfig - 派发时捕获的取址配置
     * @param snapshot - 派发时的队尾播放窗口快照
     * @param skippedSnapshot - 已跳过的不可播曲目
     * @param appendedSnapshot - 已原生追加的曲目
     */
    private fun runBackgroundFetch(
        expectedEpoch: Long,
        expectedQueueGeneration: Long,
        trigger: String,
        currentSongId: String,
        songIds: List<String>,
        activeConfig: NativeHeartModeConfig,
        activeResolveConfig: NativeResolveConfig,
        snapshot: NativeQueueSnapshot,
        skippedSnapshot: Set<String>,
        appendedSnapshot: Set<String>,
    ) {
        val mainResult = fetchWithRetry(
            endpoint = "more_rcmd",
            expectedEpoch = expectedEpoch,
            expectedQueueGeneration = expectedQueueGeneration,
            resolveCfg = activeResolveConfig,
            trigger = trigger,
        ) {
            recommendationSource.fetchMoreRcmd(songIds, currentSongId)
        }
        var candidates: List<NativeHeartTrack> = emptyList()
        when (mainResult) {
            is HeartRcmdResult.Tracks -> {
                candidates = mainResult.tracks.take(NATIVE_HEART_CANDIDATE_SCAN_LIMIT)
            }
            is HeartRcmdResult.Empty -> {
                bridge.logNote("heart_mode action=result endpoint=more_rcmd outcome=empty trigger=$trigger")
            }
            is HeartRcmdResult.Failure -> {
                bridge.logNote(
                    "heart_mode action=result endpoint=more_rcmd outcome=failure reason=${mainResult.reason} " +
                        "retryable=${mainResult.retryable} trigger=$trigger",
                )
            }
        }

        var isFallback = false
        if (candidates.isEmpty() && !isStaleWorker(expectedEpoch, expectedQueueGeneration, activeResolveConfig)) {
            if (activeConfig.playlistId.isBlank()) {
                bridge.logNote("heart_mode action=skip_fallback reason=missing_playlist_id trigger=$trigger")
            } else {
                val fallbackResult = fetchWithRetry(
                    endpoint = "intelligence",
                    expectedEpoch = expectedEpoch,
                    expectedQueueGeneration = expectedQueueGeneration,
                    resolveCfg = activeResolveConfig,
                    trigger = trigger,
                ) {
                    recommendationSource.fetchIntelligenceList(
                        songId = currentSongId,
                        type = activeConfig.type,
                        playlistId = activeConfig.playlistId,
                        startMusicId = activeConfig.startMusicId.ifBlank { currentSongId },
                        count = activeConfig.count,
                    )
                }
                when (fallbackResult) {
                    is HeartRcmdResult.Tracks -> {
                        candidates = fallbackResult.tracks.take(NATIVE_HEART_CANDIDATE_SCAN_LIMIT)
                        isFallback = true
                    }
                    is HeartRcmdResult.Empty -> {
                        bridge.logNote("heart_mode action=result endpoint=intelligence outcome=empty trigger=$trigger")
                    }
                    is HeartRcmdResult.Failure -> {
                        bridge.logNote(
                            "heart_mode action=result endpoint=intelligence outcome=failure " +
                                "reason=${fallbackResult.reason} retryable=${fallbackResult.retryable} trigger=$trigger",
                        )
                    }
                }
            }
        }

        val resolved = ArrayList<PlannedHeartAppend>(
            if (isFallback) NATIVE_HEART_FALLBACK_BATCH_SIZE else NATIVE_HEART_MORE_RCMD_BATCH_SIZE,
        )
        val newlySkipped = ArrayList<String>()
        var consecutiveSkips = 0
        var stoppedByTransientError = false

        if (candidates.isNotEmpty() && !isStaleWorker(expectedEpoch, expectedQueueGeneration, activeResolveConfig)) {
            val existingTrackIds = LinkedHashSet<String>()
            existingTrackIds.addAll(activeConfig.queueTrackIds)
            for (stub in snapshot.stubs) {
                if (stub.trackId.isNotEmpty()) existingTrackIds.add(stub.trackId)
            }
            existingTrackIds.addAll(activeConfig.excludedTrackIds)
            existingTrackIds.addAll(skippedSnapshot)
            existingTrackIds.addAll(appendedSnapshot)
            for (pendingDelta in deltaStore.snapshot().tracks) {
                existingTrackIds.add(pendingDelta.trackId)
            }
            val seen = LinkedHashSet<String>()
            val freshCandidates = candidates.filter { track ->
                track.id !in existingTrackIds && seen.add(track.id)
            }
            if (freshCandidates.isEmpty()) {
                bridge.logNote(
                    "heart_mode action=skip reason=all_duplicate candidates=${candidates.size} trigger=$trigger",
                )
            } else {
                val queueBase = maxOf(
                    snapshot.queueLength,
                    (snapshot.stubs.maxOfOrNull { it.queueIndex } ?: -1) + 1,
                ) + deltaStore.pendingCount()
                val batchLimit =
                    if (isFallback) NATIVE_HEART_FALLBACK_BATCH_SIZE else NATIVE_HEART_MORE_RCMD_BATCH_SIZE
                for (track in freshCandidates) {
                    if (resolved.size >= batchLimit) break
                    if (isStaleWorker(expectedEpoch, expectedQueueGeneration, activeResolveConfig)) break
                    val queueIndex = queueBase + resolved.size
                    val mediaId = nextNativeMediaId(queueIndex)
                    val stub = track.toStub(mediaId, queueIndex)
                    val result = runCatching { resolver.resolve(stub, activeResolveConfig) }.getOrElse { error ->
                        NeteaseResolveResult.TransientError(error.message ?: "resolve_exception")
                    }
                    when (result) {
                        is NeteaseResolveResult.Playable -> {
                            resolved.add(PlannedHeartAppend(stub = stub, resolvedUrl = result.url, track = track))
                            consecutiveSkips = 0
                        }
                        is NeteaseResolveResult.NeedPluginFallback -> {
                            val pluginResult = resolveWithPlugin(
                                stub = stub,
                                resolveCfg = activeResolveConfig,
                                fallbackReason = result.reason,
                                expectedEpoch = expectedEpoch,
                                expectedQueueGeneration = expectedQueueGeneration,
                            )
                            when (pluginResult) {
                                is NeteaseResolveResult.Playable -> {
                                    resolved.add(
                                        PlannedHeartAppend(
                                            stub = stub,
                                            resolvedUrl = pluginResult.url,
                                            track = track,
                                        ),
                                    )
                                    consecutiveSkips = 0
                                }
                                is NeteaseResolveResult.NeedPluginFallback -> {
                                    newlySkipped.add(track.id)
                                    consecutiveSkips += 1
                                    bridge.logNote(
                                        "heart_mode action=skip trackId=${track.id} " +
                                            "reason=${result.reason}:${pluginResult.reason}",
                                    )
                                    if (consecutiveSkips >= maxConsecutiveSkips) break
                                }
                                is NeteaseResolveResult.TransientError -> {
                                    stoppedByTransientError = true
                                    bridge.logNote(
                                        "heart_mode action=stop trackId=${track.id} " +
                                            "reason=transient_resolve msg=${pluginResult.message}",
                                    )
                                    break
                                }
                            }
                        }
                        is NeteaseResolveResult.TransientError -> {
                            stoppedByTransientError = true
                            bridge.logNote(
                                "heart_mode action=stop trackId=${track.id} " +
                                    "reason=transient_resolve msg=${result.message}",
                            )
                            break
                        }
                    }
                }
            }
        }

        scheduler.post {
            applyBackgroundResult(
                expectedEpoch = expectedEpoch,
                expectedQueueGeneration = expectedQueueGeneration,
                trigger = trigger,
                resolved = resolved,
                newlySkipped = newlySkipped,
                stoppedByTransientError = stoppedByTransientError,
            )
        }
    }

    private fun resolveWithPlugin(
        stub: NativeTrackStub,
        resolveCfg: NativeResolveConfig,
        fallbackReason: String,
        expectedEpoch: Long,
        expectedQueueGeneration: Long,
    ): NeteaseResolveResult {
        val fallback = pluginFallbackResolver
            ?: return NeteaseResolveResult.NeedPluginFallback("no_plugin_fallback")
        if (isStaleWorker(expectedEpoch, expectedQueueGeneration, resolveCfg)) {
            return NeteaseResolveResult.TransientError("stale")
        }
        return runCatching { fallback.resolve(stub, resolveCfg, fallbackReason) }.getOrElse { error ->
            NeteaseResolveResult.TransientError(error.message ?: "plugin_resolve_exception")
        }
    }

    private fun fetchWithRetry(
        endpoint: String,
        expectedEpoch: Long,
        expectedQueueGeneration: Long,
        resolveCfg: NativeResolveConfig,
        trigger: String,
        call: () -> HeartRcmdResult,
    ): HeartRcmdResult {
        var attempt = 0
        var last: HeartRcmdResult = HeartRcmdResult.Empty
        while (attempt < maxFetchAttempts && !isStaleWorker(
                expectedEpoch,
                expectedQueueGeneration,
                resolveCfg,
            )
        ) {
            attempt += 1
            val result = try {
                call()
            } catch (error: Exception) {
                HeartRcmdResult.Failure("exception:${error.message.orEmpty()}", retryable = true)
            }
            bridge.logNote(
                "heart_mode action=fetch endpoint=$endpoint attempt=$attempt trigger=$trigger outcome=${describeOutcome(result)}",
            )
            when (result) {
                is HeartRcmdResult.Tracks -> return result
                is HeartRcmdResult.Empty -> return result
                is HeartRcmdResult.Failure -> {
                    last = result
                    if (!result.retryable || attempt >= maxFetchAttempts) break
                    bridge.logNote(
                        "heart_mode action=retry endpoint=$endpoint attempt=$attempt " +
                            "reason=${result.reason} backoffMs=$retryBackoffMs trigger=$trigger",
                    )
                    if (retryBackoffMs > 0L) retrySleeper(retryBackoffMs)
                }
            }
        }
        return last
    }

    private fun describeOutcome(result: HeartRcmdResult): String = when (result) {
        is HeartRcmdResult.Tracks -> "tracks_${result.tracks.size}"
        is HeartRcmdResult.Empty -> "empty"
        is HeartRcmdResult.Failure -> "failure_${result.reason}"
    }

    private fun applyBackgroundResult(
        expectedEpoch: Long,
        expectedQueueGeneration: Long,
        trigger: String,
        resolved: List<PlannedHeartAppend>,
        newlySkipped: List<String>,
        stoppedByTransientError: Boolean,
    ) {
        if (inFlightEpoch == expectedEpoch) {
            inFlight = false
            inFlightEpoch = -1L
        }
        if (expectedEpoch != epoch) return
        if (expectedQueueGeneration != queue.generation()) return
        if (!config.active || !resolveConfig.enabled) return
        if (bridge.isAppInForeground()) return
        if (!bridge.wantsPlay()) return
        if (bridge.isRepeatOne()) return

        for (trackId in newlySkipped) {
            recordSkipped(trackId)
        }
        if (resolved.isEmpty()) {
            bridge.logNote(
                "heart_mode action=apply trigger=$trigger appended=0 skipped=${newlySkipped.size} " +
                    "transient=$stoppedByTransientError",
            )
            return
        }

        val currentMediaId = bridge.currentMediaId()
        val existingTail = bridge.tailMediaIds().toSet()
        val liveSnapshot = queue.snapshot()
        val occupiedTrackIds = LinkedHashSet<String>()
        for (stub in liveSnapshot.stubs) {
            if (stub.trackId.isNotEmpty()) occupiedTrackIds.add(stub.trackId)
        }
        occupiedTrackIds.addAll(config.excludedTrackIds)
        occupiedTrackIds.addAll(skippedTrackIds)
        occupiedTrackIds.addAll(appendedTrackIds)
        for (pendingDelta in deltaStore.snapshot().tracks) {
            occupiedTrackIds.add(pendingDelta.trackId)
        }

        val fresh = resolved.filter { item ->
            item.stub.mediaId != currentMediaId &&
                item.stub.mediaId !in existingTail &&
                item.track.id !in occupiedTrackIds &&
                occupiedTrackIds.add(item.track.id)
        }
        if (fresh.isEmpty()) {
            bridge.logNote("heart_mode action=apply trigger=$trigger appended=0 skipped=${newlySkipped.size} fresh=0")
            return
        }

        // 整窗循环会把新追加曲目裹进旧队列循环，追加前必须先切回 REPEAT_MODE_OFF
        if (bridge.isLoopWindowArmed()) {
            if (!bridge.breakLoopWindowForHeartAppend()) {
                bridge.logNote("heart_mode action=abort reason=loop_window_break_failed trigger=$trigger")
                return
            }
            bridge.logNote("heart_mode action=break_loop_window trigger=$trigger")
        }
        bridge.appendResolvedItems(fresh.map { NativeResolvedWindowItem(it.stub, it.resolvedUrl) })
        val deltas = fresh.map { item ->
            NativeAppendedTrackDelta(
                mediaId = item.stub.mediaId,
                itemKey = item.stub.itemKey,
                trackId = item.stub.trackId,
                queueIndex = item.stub.queueIndex,
                track = item.track,
                moreRcmd = item.track.moreRcmd,
                algorithm = item.track.algorithm,
                recommended = item.track.recommended,
            )
        }
        val stored = deltaStore.appendAll(deltas)
        for (delta in stored) {
            recordAppended(delta.trackId)
        }
        bridge.onNativeAppendedTracks(stored)
        bridge.logNote(
            "heart_mode action=apply trigger=$trigger appended=${stored.size} skipped=${newlySkipped.size} " +
                "transient=$stoppedByTransientError revision=${stored.lastOrNull()?.revision ?: 0}",
        )
    }

    private fun isStaleWorker(
        expectedEpoch: Long,
        expectedQueueGeneration: Long,
        resolveCfg: NativeResolveConfig,
    ): Boolean =
        expectedEpoch != epoch ||
            expectedQueueGeneration != queue.generation() ||
            !config.active ||
            !resolveCfg.enabled ||
            bridge.isAppInForeground()

    private fun nextNativeMediaId(queueIndex: Int): String {
        occurrenceSerial += 1L
        return "occ:nh${clock().toString(36)}-${occurrenceSerial.toString(36)}:$queueIndex"
    }

    private fun recordSkipped(trackId: String) {
        skippedTrackIds.add(trackId)
        while (skippedTrackIds.size > MAX_NATIVE_HEART_TRACK_IDS) {
            val iterator = skippedTrackIds.iterator()
            if (!iterator.hasNext()) break
            iterator.next()
            iterator.remove()
        }
    }

    private fun recordAppended(trackId: String) {
        appendedTrackIds.add(trackId)
        while (appendedTrackIds.size > MAX_NATIVE_HEART_TRACK_IDS) {
            val iterator = appendedTrackIds.iterator()
            if (!iterator.hasNext()) break
            iterator.next()
            iterator.remove()
        }
    }

    private data class PlannedHeartAppend(
        val stub: NativeTrackStub,
        val resolvedUrl: String,
        val track: NativeHeartTrack,
    )
}

/**
 * 校验网易云歌曲 ID 为非空十进制数字，保持与渲染层桥接校验一致
 * @returns 是否为有效的歌曲数字 ID
 */
private fun String.isDigitsId(): Boolean = isNotEmpty() && all { it in '0'..'9' }
