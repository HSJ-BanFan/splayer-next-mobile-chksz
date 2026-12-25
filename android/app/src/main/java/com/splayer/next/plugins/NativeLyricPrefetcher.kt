package com.splayer.next.plugins

import com.splayer.next.plugins.quickjs.NativePluginUrlResolver
import com.splayer.next.plugins.quickjs.NativePluginLyricOutcome
import okhttp3.Call
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicReference

/** 原生歌词预取缓存容量，与通知栏内存时间轴上限保持一致 */
internal const val MAX_NATIVE_LYRIC_CACHE_ENTRIES = 24

/** 成功歌词时间轴缓存有效期 */
internal const val NATIVE_LYRIC_CACHE_POSITIVE_TTL_MS = 30L * 60L * 1000L

/** 无歌词负缓存有效期，避免后台反复请求同一不可用曲目 */
internal const val NATIVE_LYRIC_CACHE_NEGATIVE_TTL_MS = 60L * 1000L

/** 单份时间轴缓存文本字符上限，避免异常歌词无限占用内存 */
internal const val MAX_NATIVE_LYRIC_CACHE_ENTRY_CHARS = 64 * 1024

/** 全部歌词缓存文本字符总预算，超出后按 LRU 淘汰最早条目 */
internal const val MAX_NATIVE_LYRIC_CACHE_TOTAL_CHARS = 512 * 1024

/** 单轮原生预取最多覆盖的播放项数量 */
internal const val MAX_NATIVE_LYRIC_PREFETCH_TARGETS = 8

/**
 * 一次原生歌词预取目标
 * @param itemKey - 播放器服务使用的时间轴归属键
 * @param cacheKey - 规范曲目身份，用于跨播放位置复用解析结果
 * @param stub - 原生元数据队列存根
 */
internal data class NativeLyricTarget(
    val itemKey: String,
    val cacheKey: String,
    val stub: NativeTrackStub,
)

/** 歌词抓取结果 */
internal sealed interface NativeLyricFetchOutcome {
    /**
     * 拿到可解析的歌词载荷
     * @param payload - 主歌词与译文原文
     */
    data class Success(val payload: NativeLyricPayload) : NativeLyricFetchOutcome

    /**
     * 曲目确认没有可用歌词（纯音乐、空歌词或未找到）
     * @param reason - 结构化原因
     */
    data class Empty(val reason: String) : NativeLyricFetchOutcome

    /**
     * 瞬时网络错误，后续可重试且不写负缓存
     * @param message - 错误描述
     */
    data class TransientError(val message: String) : NativeLyricFetchOutcome

    /**
     * 任务已取消或代次过期
     * @param reason - 取消原因
     */
    data class Cancelled(val reason: String) : NativeLyricFetchOutcome
}

/**
 * 原生歌词时间轴有界缓存
 *
 * 仅缓存已解析的通知栏行（单行文本已截断到 40 字符），不保留原始歌词与 TrackDetail；
 * 采用 LRU 容量淘汰、TTL 过期与总字符预算三重约束
 * @param maxEntries - 最大缓存条目数
 * @param positiveTtlMs - 成功结果有效期
 * @param negativeTtlMs - 负缓存有效期
 * @param maxEntryChars - 单份时间轴文本字符上限
 * @param maxTotalChars - 全部缓存文本字符预算
 * @param clock - 当前时间源，便于单测确定性推进
 */
internal class NativeLyricPrefetchCache(
    private val maxEntries: Int = MAX_NATIVE_LYRIC_CACHE_ENTRIES,
    private val positiveTtlMs: Long = NATIVE_LYRIC_CACHE_POSITIVE_TTL_MS,
    private val negativeTtlMs: Long = NATIVE_LYRIC_CACHE_NEGATIVE_TTL_MS,
    private val maxEntryChars: Int = MAX_NATIVE_LYRIC_CACHE_ENTRY_CHARS,
    private val maxTotalChars: Int = MAX_NATIVE_LYRIC_CACHE_TOTAL_CHARS,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    /** 缓存项 */
    internal sealed interface Entry {
        val preferenceVersion: Long
        val fetchedAtMs: Long

        data class Hit(
            val marks: List<NotificationLyricMark>,
            override val preferenceVersion: Long,
            override val fetchedAtMs: Long,
        ) : Entry

        data class Miss(
            val reason: String,
            override val preferenceVersion: Long,
            override val fetchedAtMs: Long,
        ) : Entry
    }

    private val lock = Any()
    private val entries = object : LinkedHashMap<String, Entry>(maxEntries, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Entry>?): Boolean =
            size > maxEntries
    }

    /**
     * 按规范曲目身份读取未过期缓存项
     * @param key - 缓存键
     * @returns 命中项，缺失或过期时为 null
     */
    fun get(key: String): Entry? = synchronized(lock) {
        val entry = entries[key] ?: return null
        val ttl = if (entry is Entry.Hit) positiveTtlMs else negativeTtlMs
        if (clock() - entry.fetchedAtMs > ttl) {
            entries.remove(key)
            return null
        }
        entry
    }

    /**
     * 写入成功解析的时间轴
     * @param key - 缓存键
     * @param preferenceVersion - 解析偏好版本
     * @param marks - 已解析的通知栏歌词行
     * @returns 是否满足上限并写入缓存
     */
    fun put(key: String, preferenceVersion: Long, marks: List<NotificationLyricMark>): Boolean {
        if (marks.isEmpty() || marks.size > MAX_NATIVE_LYRIC_MARKS) return false
        if (marks.sumOf { it.text.length + it.translatedText.length } > maxEntryChars) return false
        synchronized(lock) {
            entries.remove(key)
            entries[key] = Entry.Hit(
                marks = marks.toList(),
                preferenceVersion = preferenceVersion,
                fetchedAtMs = clock(),
            )
            trimLocked()
        }
        return true
    }

    /**
     * 写入无歌词负缓存
     * @param key - 缓存键
     * @param preferenceVersion - 解析偏好版本
     * @param reason - 无歌词原因
     */
    fun putMiss(key: String, preferenceVersion: Long, reason: String) {
        synchronized(lock) {
            entries.remove(key)
            entries[key] = Entry.Miss(
                reason = reason,
                preferenceVersion = preferenceVersion,
                fetchedAtMs = clock(),
            )
            trimLocked()
        }
    }

    /**
     * 移除指定缓存项
     * @param key - 缓存键
     */
    fun remove(key: String) {
        synchronized(lock) { entries.remove(key) }
    }

    /** 清空全部缓存 */
    fun clear() {
        synchronized(lock) { entries.clear() }
    }

    /** 读取当前缓存条目数（供单测断言容量上限） */
    fun size(): Int = synchronized(lock) { entries.size }

    /** 按总字符预算淘汰最早访问的条目 */
    private fun trimLocked() {
        var total = entries.values.sumOf { entry ->
            if (entry is Entry.Hit) {
                entry.marks.sumOf { it.text.length + it.translatedText.length }
            } else {
                0
            }
        }
        val iterator = entries.entries.iterator()
        while (total > maxTotalChars && iterator.hasNext()) {
            val entry = iterator.next().value
            if (entry is Entry.Hit) {
                total -= entry.marks.sumOf { it.text.length + it.translatedText.length }
            }
            iterator.remove()
        }
    }
}

/**
 * 歌词抓取器抽象，便于 JVM 单测注入假实现
 */
internal fun interface NativeLyricFetcher {
    /**
     * 在后台线程抓取歌词原文
     * @param stub - 曲目存根
     * @param cancelled - 轮询取消状态的回调
     * @returns 抓取结果
     */
    fun fetch(stub: NativeTrackStub, cancelled: () -> Boolean): NativeLyricFetchOutcome

    /** 取消当前在途网络或插件调用，默认空实现 */
    fun cancelActive() = Unit
}

/**
 * 预取器与播放器服务之间的桥接
 */
internal interface NativeLyricPrefetchBridge {
    /** 应用是否在前台 */
    fun isAppInForeground(): Boolean

    /**
     * 返回当前项与播放器尾部项的 (mediaId, lyricKey) 列表，当前项排在最前
     * @returns 可预取目标列表
     */
    fun lyricTargets(): List<Pair<String, String>>

    /**
     * 判断指定归属键是否已有非空时间轴
     * @param itemKey - 播放项歌词归属键
     * @param preferenceVersion - 当前解析偏好版本
     * @returns 已存在有效时间轴时为 true
     */
    fun hasTimeline(itemKey: String, preferenceVersion: Long): Boolean

    /**
     * 把预取时间轴写入播放器服务
     * @param itemKey - 播放项歌词归属键
     * @param marks - 歌词时间轴行
     * @param preferenceVersion - 发起预取时的解析偏好版本
     * @returns 是否被合并策略接受
     */
    fun applyPrefetchedTimeline(
        itemKey: String,
        marks: List<NotificationLyricMark>,
        preferenceVersion: Long,
    ): Boolean

    /**
     * 记录原生预取关键日志
     * @param message - 日志文本
     */
    fun logNote(message: String)
}

/**
 * 原生歌词预取器
 *
 * 在应用后台且通知栏歌词开启时，于后台 IO 线程为当前缺失时间轴的曲目及原生 JIT 追加曲目抓取并解析歌词；
 * 切歌、队列重置、退出心动、关闭总开关、回前台或解析偏好变化都会推进代次并取消在途任务
 */
internal class NativeLyricPrefetcher(
    private val queue: NativeTrackQueue,
    private val bridge: NativeLyricPrefetchBridge,
    private val scheduler: NativeMainScheduler,
    private val ioExecutor: Executor,
    private val fetcher: NativeLyricFetcher,
    private val cache: NativeLyricPrefetchCache = NativeLyricPrefetchCache(),
) {
    @Volatile
    private var preferences: NativeLyricPreferences = NativeLyricPreferences()

    @Volatile
    private var killSwitchEnabled: Boolean = true

    @Volatile
    private var epoch: Long = 0L

    private var inFlight: Boolean = false
    private var inFlightEpoch: Long = -1L
    private var rerunRequested: Boolean = false

    /**
     * 同步渲染层歌词偏好；关闭或解析偏好版本变化时清空缓存并取消在途任务
     * @param next - 新偏好快照
     * @param reason - 触发原因
     */
    fun updatePreferences(next: NativeLyricPreferences, reason: String) {
        val previous = preferences
        if (next == previous) return
        preferences = next
        if (!next.enabled || next.preferenceVersion != previous.preferenceVersion) {
            cache.clear()
            cancelAll("preferences_$reason")
        }
    }

    /**
     * 更新原生后台总开关；关闭时立即清空缓存并取消在途任务
     * @param enabled - 是否允许原生后台网络抓取
     */
    fun updateKillSwitch(enabled: Boolean) {
        if (killSwitchEnabled == enabled) return
        killSwitchEnabled = enabled
        if (!enabled) {
            cache.clear()
            cancelAll("kill_switch")
        }
    }

    /** 应用回到前台时取消在途预取，把歌词时间轴控制权交还渲染层 */
    fun onAppForeground() {
        cancelAll("app_foreground")
    }

    /** WebView 恢复或重建时取消过期预取，等待渲染层重新同步 */
    fun onWebViewRecovered() {
        cancelAll("webview_recovered")
    }

    /**
     * 队列重置或清空时取消在途预取
     * @param reason - 触发原因
     * @param clearCache - 是否同时清空有界缓存
     */
    fun onQueueReset(reason: String, clearCache: Boolean = false) {
        if (clearCache) cache.clear()
        cancelAll(reason)
    }

    /**
     * 切歌时取消旧任务，避免旧曲结果写入新归属键
     * @param reason - 触发原因
     */
    fun onTrackChanged(reason: String) {
        cancelAll(reason)
    }

    /**
     * 插件脚本或来源策略变化时清空缓存并取消在途任务
     * @param reason - 触发原因
     */
    fun invalidateCache(reason: String) {
        cache.clear()
        cancelAll(reason)
    }

    /** 服务销毁时释放缓存并取消在途任务 */
    fun release() {
        cache.clear()
        cancelAll("service_destroy")
    }

    /**
     * 在后台评估并派发一轮歌词预取
     * @param trigger - 触发来源标签
     * @param extraStubs - 本次原生 JIT 追加的曲目存根
     * @returns 是否已派发或已有同代次任务在途
     */
    fun maybeSchedule(trigger: String, extraStubs: List<NativeTrackStub> = emptyList()): Boolean {
        if (!preferences.enabled || !killSwitchEnabled) return false
        if (bridge.isAppInForeground()) return false
        val snapshot = queue.snapshot()
        if (snapshot.stubs.isEmpty()) return false
        val expectedPreferences = preferences
        val targets = collectTargets(snapshot, extraStubs, expectedPreferences.preferenceVersion)
        if (targets.isEmpty()) return false
        if (inFlight) {
            rerunRequested = true
            return true
        }

        val expectedEpoch = epoch
        val expectedQueueGen = queue.generation()
        inFlight = true
        inFlightEpoch = expectedEpoch
        rerunRequested = false
        bridge.logNote(
            "native_lyric_prefetch dispatch trigger=$trigger epoch=$expectedEpoch targets=${targets.size}",
        )
        ioExecutor.execute {
            runBackgroundPrefetch(
                expectedEpoch = expectedEpoch,
                expectedQueueGeneration = expectedQueueGen,
                expectedPreferences = expectedPreferences,
                targets = targets,
            )
        }
        return true
    }

    /**
     * 收集当前项、尾部项及本次追加项中尚无时间轴的预取目标
     * @param snapshot - 原生队列快照
     * @param extraStubs - 本次追加的曲目存根
     * @param preferenceVersion - 当前解析偏好版本
     * @returns 按优先级排列的预取目标
     */
    private fun collectTargets(
        snapshot: NativeQueueSnapshot,
        extraStubs: List<NativeTrackStub>,
        preferenceVersion: Long,
    ): List<NativeLyricTarget> {
        val targets = LinkedHashMap<String, NativeLyricTarget>()
        fun add(itemKey: String, stub: NativeTrackStub) {
            if (itemKey.isBlank() || targets.size >= MAX_NATIVE_LYRIC_PREFETCH_TARGETS) return
            if (bridge.hasTimeline(itemKey, preferenceVersion)) return
            val cacheKey = stub.itemKey.ifBlank { itemKey }
            targets.putIfAbsent(itemKey, NativeLyricTarget(itemKey, cacheKey, stub))
        }
        val byMediaId = snapshot.stubs.associateBy { it.mediaId }
        val byItemKey = snapshot.stubs.associateBy { it.itemKey }
        for ((mediaId, itemKey) in bridge.lyricTargets()) {
            val stub = byMediaId[mediaId] ?: byItemKey[itemKey] ?: continue
            add(itemKey, stub)
        }
        for (stub in extraStubs) add(stub.itemKey, stub)
        return targets.values.toList()
    }

    /**
     * 后台 IO 线程逐首读取缓存或抓取歌词并解析时间轴
     * @param expectedEpoch - 调度时的代次
     * @param expectedQueueGeneration - 调度时的队列代次
     * @param expectedPreferences - 调度时的偏好快照
     * @param targets - 目标列表
     */
    private fun runBackgroundPrefetch(
        expectedEpoch: Long,
        expectedQueueGeneration: Long,
        expectedPreferences: NativeLyricPreferences,
        targets: List<NativeLyricTarget>,
    ) {
        for (target in targets) {
            if (isStale(expectedEpoch, expectedQueueGeneration, expectedPreferences)) break

            var marks: List<NotificationLyricMark>? = null
            when (val cached = cache.get(target.cacheKey)) {
                is NativeLyricPrefetchCache.Entry.Hit -> {
                    if (cached.preferenceVersion == expectedPreferences.preferenceVersion) {
                        marks = cached.marks
                    } else {
                        cache.remove(target.cacheKey)
                    }
                }
                is NativeLyricPrefetchCache.Entry.Miss -> {
                    if (cached.preferenceVersion == expectedPreferences.preferenceVersion) {
                        continue
                    }
                    cache.remove(target.cacheKey)
                }
                null -> Unit
            }

            if (marks == null) {
                val outcome = try {
                    fetcher.fetch(target.stub) {
                        isStale(expectedEpoch, expectedQueueGeneration, expectedPreferences)
                    }
                } catch (error: Exception) {
                    NativeLyricFetchOutcome.TransientError(error.message ?: "unexpected_error")
                }
                if (isStale(expectedEpoch, expectedQueueGeneration, expectedPreferences)) break
                when (outcome) {
                    is NativeLyricFetchOutcome.Cancelled -> {
                        bridge.logNote("native_lyric_prefetch cancelled reason=${outcome.reason}")
                        break
                    }
                    is NativeLyricFetchOutcome.TransientError -> {
                        bridge.logNote(
                            "native_lyric_prefetch transient itemKey=${target.itemKey} msg=${outcome.message}",
                        )
                        continue
                    }
                    is NativeLyricFetchOutcome.Empty -> {
                        cache.putMiss(
                            target.cacheKey,
                            expectedPreferences.preferenceVersion,
                            outcome.reason,
                        )
                        bridge.logNote(
                            "native_lyric_prefetch empty itemKey=${target.itemKey} reason=${outcome.reason}",
                        )
                        continue
                    }
                    is NativeLyricFetchOutcome.Success -> {
                        val parsed = NativeLyricParser.parse(outcome.payload, target.stub.durationMs)
                        if (parsed.isEmpty()) {
                            cache.putMiss(
                                target.cacheKey,
                                expectedPreferences.preferenceVersion,
                                "unparseable_or_instrumental",
                            )
                            bridge.logNote(
                                "native_lyric_prefetch empty itemKey=${target.itemKey} reason=unparseable_or_instrumental",
                            )
                            continue
                        }
                        cache.put(target.cacheKey, expectedPreferences.preferenceVersion, parsed)
                        marks = parsed
                    }
                }
            }

            val resolvedMarks = marks ?: continue
            if (!isStale(expectedEpoch, expectedQueueGeneration, expectedPreferences)) {
                scheduler.post {
                    applyResult(
                        expectedEpoch = expectedEpoch,
                        expectedQueueGeneration = expectedQueueGeneration,
                        expectedPreferences = expectedPreferences,
                        target = target,
                        marks = resolvedMarks,
                    )
                }
            }
        }

        scheduler.post {
            if (inFlightEpoch == expectedEpoch) {
                inFlight = false
                inFlightEpoch = -1L
            }
            if (rerunRequested) {
                rerunRequested = false
                maybeSchedule("rerun")
            }
        }
    }

    /**
     * 回到主线程校验代次与合并策略后写入预取结果
     * @param expectedEpoch - 调度时的代次
     * @param expectedQueueGeneration - 调度时的队列代次
     * @param expectedPreferences - 调度时的偏好快照
     * @param target - 预取目标
     * @param marks - 解析后的时间轴行
     */
    private fun applyResult(
        expectedEpoch: Long,
        expectedQueueGeneration: Long,
        expectedPreferences: NativeLyricPreferences,
        target: NativeLyricTarget,
        marks: List<NotificationLyricMark>,
    ) {
        if (isStale(expectedEpoch, expectedQueueGeneration, expectedPreferences)) return
        if (bridge.hasTimeline(target.itemKey, expectedPreferences.preferenceVersion)) return
        val applied = bridge.applyPrefetchedTimeline(
            target.itemKey,
            marks,
            expectedPreferences.preferenceVersion,
        )
        if (applied) {
            bridge.logNote(
                "native_lyric_prefetch applied itemKey=${target.itemKey} lines=${marks.size} " +
                    "preference=${expectedPreferences.preferenceVersion}",
            )
        }
    }

    /**
     * 判断后台任务或主线程回写是否已过期
     * @param expectedEpoch - 调度时的代次
     * @param expectedQueueGeneration - 调度时的队列代次
     * @param expectedPreferences - 调度时的偏好快照
     * @returns 已过期时为 true
     */
    private fun isStale(
        expectedEpoch: Long,
        expectedQueueGeneration: Long,
        expectedPreferences: NativeLyricPreferences,
    ): Boolean =
        expectedEpoch != epoch ||
            expectedQueueGeneration != queue.generation() ||
            !killSwitchEnabled ||
            !preferences.enabled ||
            preferences.preferenceVersion != expectedPreferences.preferenceVersion ||
            bridge.isAppInForeground()

    /** 推进代次、取消在途请求并清理挂起重跑标记 */
    private fun cancelAll(reason: String) {
        epoch += 1L
        inFlight = false
        inFlightEpoch = -1L
        rerunRequested = false
        fetcher.cancelActive()
        bridge.logNote("native_lyric_prefetch cancel reason=$reason epoch=$epoch")
    }
}

/**
 * 生产歌词抓取器：网易云优先 eapi，VIP/灰色/多平台/插件源走插件沙箱 musicLyric 兜底
 * @param neteaseClient - 原生网易云 eapi 客户端
 * @param resolveConfigProvider - 读取当前原生取址与总开关配置
 * @param pluginLyricResolver - 插件歌词解析回调
 * @param pluginCancel - 取消在途插件调用回调
 * @param localLyricReader - 本地内嵌歌词读取回调
 */
internal class DefaultNativeLyricFetcher(
    private val neteaseClient: NeteaseEapiClient,
    private val resolveConfigProvider: () -> NativeResolveConfig = { NativeResolveConfig() },
    private val pluginLyricResolver: (NativeTrackStub, NativeResolveConfig) -> NativePluginLyricOutcome =
        { _, _ -> NativePluginLyricOutcome.NeedPluginFallback("no_plugin_resolver") },
    private val pluginCancel: () -> Unit = {},
    private val localLyricReader: (NativeTrackStub) -> String? = { null },
) : NativeLyricFetcher {
    private val activeCall = AtomicReference<Call?>(null)

    override fun fetch(stub: NativeTrackStub, cancelled: () -> Boolean): NativeLyricFetchOutcome {
        if (cancelled()) return NativeLyricFetchOutcome.Cancelled("before_fetch")
        val resolveConfig = resolveConfigProvider()
        if (!resolveConfig.enabled) return NativeLyricFetchOutcome.Empty("config_disabled")
        val platform = stub.platform.trim().lowercase()
        val source = stub.source.trim().lowercase()
        val isNetease = platform == "netease" || source == "netease"
        var pluginReason = "unsupported_platform_${stub.platform}"

        if (isNetease) {
            if (stub.trackId.isNotEmpty() && stub.trackId.all { it.isDigit() }) {
                val result = neteaseClient.resolveLyric(
                    trackId = stub.trackId,
                    config = resolveConfig,
                    isCancelled = cancelled,
                    onCall = { call -> activeCall.set(call) },
                )
                activeCall.set(null)
                when (result) {
                    is NeteaseLyricResult.Success -> {
                        return NativeLyricFetchOutcome.Success(result.payload)
                    }
                    is NeteaseLyricResult.Cancelled -> {
                        return NativeLyricFetchOutcome.Cancelled(result.reason)
                    }
                    is NeteaseLyricResult.TransientError -> {
                        return NativeLyricFetchOutcome.TransientError(result.message)
                    }
                    is NeteaseLyricResult.NeedPluginFallback -> {
                        pluginReason = result.reason
                    }
                }
            } else {
                pluginReason = "invalid_track_id"
            }
        }

        if (cancelled()) return NativeLyricFetchOutcome.Cancelled("before_plugin")
        val pluginCapable = stub.pluginInfo != null ||
            NativePluginUrlResolver.isPluginCapablePlatform(stub.platform) ||
            NativePluginUrlResolver.isPluginCapablePlatform(stub.source)
        if (pluginCapable) {
            return when (val plugin = pluginLyricResolver(stub, resolveConfig)) {
                is NativePluginLyricOutcome.Success -> NativeLyricFetchOutcome.Success(plugin.payload)
                is NativePluginLyricOutcome.NeedPluginFallback -> {
                    if (platform == "local" || source == "local") {
                        localEmbeddedOutcome(stub)
                    } else {
                        NativeLyricFetchOutcome.Empty("plugin:${plugin.reason}")
                    }
                }
                is NativePluginLyricOutcome.TransientError -> {
                    NativeLyricFetchOutcome.TransientError("plugin:${plugin.message}")
                }
                is NativePluginLyricOutcome.Cancelled -> {
                    NativeLyricFetchOutcome.Cancelled(plugin.reason)
                }
            }
        }

        if (platform == "local" || source == "local") {
            return localEmbeddedOutcome(stub)
        }
        return NativeLyricFetchOutcome.Empty(pluginReason)
    }

    override fun cancelActive() {
        activeCall.getAndSet(null)?.cancel()
        pluginCancel()
    }

    /**
     * 尝试读取本地内嵌歌词
     * @param stub - 曲目存根
     * @returns 歌词抓取结果
     */
    private fun localEmbeddedOutcome(stub: NativeTrackStub): NativeLyricFetchOutcome {
        val text = localLyricReader(stub)?.trim().orEmpty()
        if (text.isEmpty()) return NativeLyricFetchOutcome.Empty("local_no_lyrics")
        return NativeLyricFetchOutcome.Success(
            NativeLyricPayload(
                content = text,
                format = NativeLyricParser.detectLyricFormat(text),
            ),
        )
    }
}
