package com.splayer.next.plugins

import java.util.concurrent.Executor

/** 后台补窗前等待渲染层先行的宽限期（毫秒），期间收到 JS `setNextItems` 会立即取消原生补窗 */
internal const val NATIVE_JIT_JS_GRACE_MS = 1_500L

/** ExoPlayer 当前曲之后的尾部剩余曲目数小于等于该阈值时触发原生 JIT 补窗 */
internal const val NATIVE_JIT_REFILL_THRESHOLD = 2

/** 原生 JIT 维护的尾部目标深度（2-3 首），保证在线直链在 10 分钟内保持新鲜 */
internal const val NATIVE_JIT_TARGET_TAIL_SIZE = 3

/** 单轮 JIT 解析中连续遇到不可播/需插件兜底曲目的跳过上限，避免整张不可播歌单无限空转 */
internal const val NATIVE_JIT_MAX_CONSECUTIVE_FALLBACK_SKIPS = 5

/**
 * 原生 JIT 解析成功的一首待追加曲目
 * @param stub - 原始元数据存根（保留 mediaId / itemKey / trackId / queueIndex）
 * @param resolvedUrl - 最终可播放地址（本机 URI 或新鲜的网易云 HTTPS 直链）
 */
internal data class NativeResolvedWindowItem(
    val stub: NativeTrackStub,
    val resolvedUrl: String,
)

/**
 * 可取消的调度任务句柄，抽象 Handler 以便 JVM 单元测试同步驱动时间
 */
internal fun interface NativeCancellable {
    fun cancel()
}

/**
 * 主线程调度抽象，生产环境桥接到 `Handler(Looper.getMainLooper())`，单测可用虚拟时钟替换
 */
internal interface NativeMainScheduler {
    /**
     * 延迟在主线程执行任务
     * @param delayMs - 延迟毫秒数
     * @param task - 待执行任务
     * @returns 可取消句柄
     */
    fun postDelayed(delayMs: Long, task: Runnable): NativeCancellable

    /**
     * 立即切回主线程执行任务
     * @param task - 待执行任务
     */
    fun post(task: Runnable)
}

/**
 * 播放器尾部状态与回写桥接，由 `SplayerPlaybackService` 在主线程实现
 */
internal interface NativeReplenishPlayerBridge {
    /** 应用当前是否在前台 */
    fun isAppInForeground(): Boolean

    /** 用户当前是否仍希望保持播放 */
    fun wantsPlay(): Boolean

    /** 当前是否处于单曲循环模式 */
    fun isRepeatOne(): Boolean

    /** ExoPlayer 当前是否已按完整队列环装入 REPEAT_MODE_ALL（装入完整环时无需再 JIT 追加尾部） */
    fun isLoopWindowArmed(): Boolean = false

    /**
     * 心动续推追加前解除 ExoPlayer 整窗循环，把 REPEAT_MODE_ALL 切回 REPEAT_MODE_OFF
     * @returns 是否确实解除了整窗循环
     */
    fun breakLoopWindowForHeartAppend(): Boolean = false

    /** 读取当前正在播放的媒体项 mediaId，无媒体项时为空串 */
    fun currentMediaId(): String

    /** 读取当前正在播放的曲目业务 ID，未知时为空串 */
    fun currentTrackId(): String = ""

    /** 读取当前曲目之后已经装入 ExoPlayer 尾部的 mediaId 列表 */
    fun tailMediaIds(): List<String>

    /**
     * 在 ExoPlayer 主线程将原生 JIT 解析出的曲目追加到队列尾部并裁剪已播项
     * @param items - 按播放顺序排列的已解析曲目
     */
    fun appendResolvedItems(items: List<NativeResolvedWindowItem>)

    /**
     * 原生后台新增曲目并登记待同步 delta 后通知宿主
     * @param deltas - 本次新增的增量曲目列表
     */
    fun onNativeAppendedTracks(deltas: List<NativeAppendedTrackDelta>) = Unit

    /**
     * 记录原生 JIT 关键日志（如跳过原因或补窗成功），默认空实现
     * @param message - 日志文本
     */
    fun logNote(message: String) = Unit
}

/**
 * 单曲存根解析器抽象，默认使用 [NeteaseEapiClient]
 */
internal fun interface NativeStubResolver {
    /**
     * 在后台 IO 线程为指定在线存根解析播放地址
     * @param stub - 目标曲目存根
     * @param config - 渲染层同步的设备与音质配置
     * @returns 严格分类后的解析结果
     */
    fun resolve(stub: NativeTrackStub, config: NativeResolveConfig): NeteaseResolveResult
}

/**
 * 原生插件沙箱兜底解析器抽象（PR-2B）
 *
 * 在 `NeteaseEapiClient` 返回 `NeedPluginFallback` 或遇到多平台/插件源曲目时调用
 */
internal interface NativePluginFallbackResolver {
    /**
     * 在后台线程通过插件沙箱解析播放地址
     * @param stub - 目标曲目存根
     * @param config - 渲染层同步的设备与音质配置
     * @param fallbackReason - 触发兜底的原因（如 `trial_clip` / `vip_required` / `platform_qqmusic`）
     * @returns 严格分类后的解析结果
     */
    fun resolve(
        stub: NativeTrackStub,
        config: NativeResolveConfig,
        fallbackReason: String,
    ): NeteaseResolveResult

    /** 取消当前在途的插件调用，默认空实现 */
    fun cancelAll() = Unit
}

/**
 * 后台按需（JIT）窗口补齐器
 *
 * 遵循「JS 优先、原生接管」策略：
 * - 应用在前台时绝不抢占 JS 的 `setNextItems`
 * - 应用在后台且尾部余量 `<= 2` 时，先挂起 `1500ms` 可取消宽限期；若 JS 未及时补窗，
 *   再在后台 IO 线程按需解析下一批 2-3 首，回到主线程校验代次与状态后追加到 ExoPlayer
 * - 任何 `load` / `clear` / 快照更新 / 回前台 / JS 补窗都会递增代次并作废在途异步结果
 */
internal class NativeWindowReplenisher(
    private val queue: NativeTrackQueue,
    private val bridge: NativeReplenishPlayerBridge,
    private val scheduler: NativeMainScheduler,
    private val ioExecutor: Executor,
    private val resolver: NativeStubResolver,
    private val pluginFallbackResolver: NativePluginFallbackResolver? = null,
    private val graceDelayMs: Long = NATIVE_JIT_JS_GRACE_MS,
    private val refillThreshold: Int = NATIVE_JIT_REFILL_THRESHOLD,
    private val targetTailSize: Int = NATIVE_JIT_TARGET_TAIL_SIZE,
    private val maxConsecutiveFallbackSkips: Int = NATIVE_JIT_MAX_CONSECUTIVE_FALLBACK_SKIPS,
) {
    /** 当前生效的原生取址配置（含运行时总开关） */
    @Volatile
    private var config: NativeResolveConfig = NativeResolveConfig()

    /** 单调递增的补窗代次，用于丢弃过期宽限回调与迟到的异步网络结果 */
    @Volatile
    private var replenishEpoch: Long = 0L

    /** 挂起中的 JS 宽限期定时器 */
    private var pendingGrace: NativeCancellable? = null

    /** 当前是否已有后台 IO 解析任务在途（单飞保护） */
    private var inFlight: Boolean = false

    /** 在途任务对应的代次，用于避免不同代次之间相互误清状态 */
    private var inFlightEpoch: Long = -1L

    /** 本队列周期内已判定不可播（需插件兜底/试听/不支持平台）并跳过的 mediaId 集合 */
    private val skippedMediaIds = LinkedHashSet<String>()

    /**
     * 更新原生取址配置；若运行时总开关被关闭，立即取消挂起与在途补窗
     * @param next - 新配置
     */
    fun updateConfig(next: NativeResolveConfig) {
        config = next
        if (!next.enabled) {
            cancelAll("config_disabled")
        }
    }

    /** 读取当前配置快照 */
    fun currentConfig(): NativeResolveConfig = config

    /**
     * 应用回到前台时调用：立即取消待执行的原生补窗并作废在途结果，把控制权交还给 JS
     */
    fun onAppForeground() {
        cancelAll("app_foreground")
    }

    /**
     * JS 成功调用 `setNextItems` 时调用：说明渲染层仍活跃，取消原生宽限期与在途补窗
     */
    fun onJsWindowRefilled() {
        cancelAll("js_set_next_items")
    }

    /**
     * 队列快照刷新、重新载入、清空窗口或停止播放时调用：作废旧任务并清空已跳过标记
     */
    fun onQueueReset() {
        skippedMediaIds.clear()
        cancelAll("queue_reset")
    }

    /**
     * 销毁时调用，释放待执行定时任务并阻止迟到异步结果回写
     */
    fun release() {
        skippedMediaIds.clear()
        cancelAll("service_destroy")
    }

    /**
     * 在主线程评估是否需要安排一次后台 JIT 补窗
     * @param trigger - 触发来源标识（如 transition / app_background / network_available）
     * @returns 是否成功进入宽限期等待（或已有同代次任务在等待/执行）
     */
    fun maybeSchedule(trigger: String): Boolean {
        if (!canTriggerReplenish()) return false
        if (pendingGrace != null || inFlight) return true
        val scheduledEpoch = replenishEpoch
        pendingGrace = scheduler.postDelayed(graceDelayMs) {
            onGraceElapsed(scheduledEpoch, trigger)
        }
        return true
    }

    /** 判断当前主线程状态是否满足后台 JIT 补窗前置条件 */
    private fun canTriggerReplenish(): Boolean {
        if (!config.enabled) return false
        if (bridge.isAppInForeground()) return false
        if (!bridge.wantsPlay()) return false
        if (bridge.isRepeatOne()) return false
        if (bridge.isLoopWindowArmed()) return false
        if (bridge.currentMediaId().isEmpty()) return false
        if (queue.snapshot().stubs.isEmpty()) return false
        return bridge.tailMediaIds().size <= refillThreshold
    }

    /** 取消待执行定时器并推进代次，确保任何在途 IO 结果回主线程后被直接丢弃 */
    private fun cancelAll(reason: String) {
        pendingGrace?.cancel()
        pendingGrace = null
        replenishEpoch += 1L
        inFlight = false
        inFlightEpoch = -1L
        pluginFallbackResolver?.cancelAll()
        bridge.logNote("原生 JIT 补窗取消 reason=$reason epoch=$replenishEpoch")
    }

    /** JS 宽限期结束后的主线程入口：二次核对状态并派发后台 IO 解析 */
    private fun onGraceElapsed(expectedEpoch: Long, trigger: String) {
        pendingGrace = null
        if (expectedEpoch != replenishEpoch) return
        if (inFlight) return
        if (!canTriggerReplenish()) return

        val currentMediaId = bridge.currentMediaId()
        val tailMediaIds = bridge.tailMediaIds()
        val needed = (targetTailSize - tailMediaIds.size).coerceAtLeast(1)
        val snapshot = queue.snapshot()
        val queueGeneration = queue.generation()
        val activeConfig = config
        val skipSnapshot = skippedMediaIds.toSet()

        val candidates = queue.nextCandidates(
            currentMediaId = currentMediaId,
            armedMediaIds = tailMediaIds,
            maxCount = needed + maxConsecutiveFallbackSkips,
            skipMediaIds = skipSnapshot,
            snapshot = snapshot,
        )
        if (candidates.isEmpty()) return

        inFlight = true
        inFlightEpoch = expectedEpoch
        ioExecutor.execute {
            runBackgroundResolve(
                expectedEpoch = expectedEpoch,
                expectedQueueGen = queueGeneration,
                trigger = trigger,
                needed = needed,
                activeConfig = activeConfig,
                candidates = candidates,
            )
        }
    }

    /** 在后台 IO 线程逐首解析候选存根：本地直通零网络，网易云走 eapi，试听/不支持平台跳过 */
    private fun runBackgroundResolve(
        expectedEpoch: Long,
        expectedQueueGen: Long,
        trigger: String,
        needed: Int,
        activeConfig: NativeResolveConfig,
        candidates: List<NativeTrackStub>,
    ) {
        val resolved = ArrayList<NativeResolvedWindowItem>(needed)
        val newlySkipped = ArrayList<Pair<String, String>>()
        var consecutiveFallbacks = 0
        var stoppedByTransientError = false

        for (stub in candidates) {
            if (resolved.size >= needed) break
            if (isStaleWorker(expectedEpoch, expectedQueueGen)) break

            val localUrl = stub.localUrl
            if (localUrl != null && isLocalMediaUri(localUrl)) {
                resolved.add(NativeResolvedWindowItem(stub = stub, resolvedUrl = localUrl))
                consecutiveFallbacks = 0
                continue
            }

            if (!stub.platform.equals("netease", ignoreCase = true)) {
                val fallback = pluginFallbackResolver
                if (fallback != null && isPluginRoutablePlatform(stub.platform)) {
                    when (val pluginRes = fallback.resolve(stub, activeConfig, "platform_${stub.platform}")) {
                        is NeteaseResolveResult.Playable -> {
                            resolved.add(NativeResolvedWindowItem(stub = stub, resolvedUrl = pluginRes.url))
                            consecutiveFallbacks = 0
                        }
                        is NeteaseResolveResult.NeedPluginFallback -> {
                            newlySkipped.add(stub.mediaId to pluginRes.reason)
                            consecutiveFallbacks += 1
                            if (consecutiveFallbacks >= maxConsecutiveFallbackSkips) break
                        }
                        is NeteaseResolveResult.TransientError -> {
                            stoppedByTransientError = true
                            bridge.logNote(
                                "原生 JIT 插件解析遇瞬时错误暂停 platform=${stub.platform} trackId=${stub.trackId} msg=${pluginRes.message}",
                            )
                            break
                        }
                    }
                    continue
                }
                newlySkipped.add(stub.mediaId to "unsupported_platform_${stub.platform}")
                consecutiveFallbacks += 1
                if (consecutiveFallbacks >= maxConsecutiveFallbackSkips) break
                continue
            }

            when (val result = resolver.resolve(stub, activeConfig)) {
                is NeteaseResolveResult.Playable -> {
                    resolved.add(NativeResolvedWindowItem(stub = stub, resolvedUrl = result.url))
                    consecutiveFallbacks = 0
                }

                is NeteaseResolveResult.NeedPluginFallback -> {
                    val fallback = pluginFallbackResolver
                    if (fallback != null && !isStaleWorker(expectedEpoch, expectedQueueGen)) {
                        when (val pluginRes = fallback.resolve(stub, activeConfig, result.reason)) {
                            is NeteaseResolveResult.Playable -> {
                                resolved.add(NativeResolvedWindowItem(stub = stub, resolvedUrl = pluginRes.url))
                                consecutiveFallbacks = 0
                                continue
                            }
                            is NeteaseResolveResult.TransientError -> {
                                stoppedByTransientError = true
                                bridge.logNote(
                                    "原生 JIT 插件兜底遇瞬时错误暂停 trackId=${stub.trackId} reason=${result.reason} msg=${pluginRes.message}",
                                )
                                break
                            }
                            is NeteaseResolveResult.NeedPluginFallback -> {
                                newlySkipped.add(stub.mediaId to "${result.reason}:${pluginRes.reason}")
                                consecutiveFallbacks += 1
                                if (consecutiveFallbacks >= maxConsecutiveFallbackSkips) break
                                continue
                            }
                        }
                    }
                    newlySkipped.add(stub.mediaId to result.reason)
                    consecutiveFallbacks += 1
                    if (consecutiveFallbacks >= maxConsecutiveFallbackSkips) break
                }

                is NeteaseResolveResult.TransientError -> {
                    stoppedByTransientError = true
                    bridge.logNote(
                        "原生 JIT 解析遇瞬时错误暂停 trackId=${stub.trackId} http=${result.httpStatus ?: "-"} msg=${result.message}",
                    )
                    break
                }
            }
        }

        scheduler.post {
            applyBackgroundResult(
                expectedEpoch = expectedEpoch,
                expectedQueueGen = expectedQueueGen,
                trigger = trigger,
                resolved = resolved,
                newlySkipped = newlySkipped,
                stoppedByTransientError = stoppedByTransientError,
            )
        }
    }

    /** 后台 IO 任务结束后回到主线程核对代次并原子追加到 ExoPlayer */
    private fun applyBackgroundResult(
        expectedEpoch: Long,
        expectedQueueGen: Long,
        trigger: String,
        resolved: List<NativeResolvedWindowItem>,
        newlySkipped: List<Pair<String, String>>,
        stoppedByTransientError: Boolean,
    ) {
        if (inFlightEpoch == expectedEpoch) {
            inFlight = false
            inFlightEpoch = -1L
        }
        if (expectedEpoch != replenishEpoch || expectedQueueGen != queue.generation()) {
            return
        }
        if (!config.enabled ||
            bridge.isAppInForeground() ||
            !bridge.wantsPlay() ||
            bridge.isRepeatOne() ||
            bridge.isLoopWindowArmed()
        ) {
            return
        }

        for ((mediaId, reason) in newlySkipped) {
            recordSkipped(mediaId)
            bridge.logNote("原生 JIT 跳过不可播曲目 mediaId=$mediaId reason=$reason")
        }

        val currentMediaId = bridge.currentMediaId()
        val existingTail = bridge.tailMediaIds().toSet()
        val freshItems = resolved.filter { item ->
            item.stub.mediaId != currentMediaId && item.stub.mediaId !in existingTail
        }
        if (freshItems.isNotEmpty()) {
            bridge.appendResolvedItems(freshItems)
            bridge.logNote(
                "原生 JIT 补窗完成 trigger=$trigger appended=${freshItems.size} skipped=${newlySkipped.size} transient=$stoppedByTransientError",
            )
        }
    }

    /** 后台线程轻量判定是否已经过期，避免无意义的后续网络请求 */
    private fun isStaleWorker(expectedEpoch: Long, expectedQueueGen: Long): Boolean =
        expectedQueueGen != queue.generation() ||
            !config.enabled ||
            bridge.isAppInForeground() ||
            expectedEpoch != replenishEpoch

    private fun isPluginRoutablePlatform(platform: String): Boolean {
        val key = platform.trim().lowercase()
        return key == "plugin" ||
            key.startsWith("plugin:") ||
            key in PLUGIN_ROUTABLE_PLATFORMS
    }

    private fun recordSkipped(mediaId: String) {
        skippedMediaIds.add(mediaId)
        while (skippedMediaIds.size > MAX_NATIVE_QUEUE_STUBS) {
            val first = skippedMediaIds.iterator()
            if (!first.hasNext()) break
            first.next()
            first.remove()
        }
    }

    companion object {
        private val PLUGIN_ROUTABLE_PLATFORMS = setOf(
            "qqmusic",
            "qq",
            "tx",
            "kugou",
            "kg",
            "kuwo",
            "kw",
            "migu",
            "mg",
        )
    }
}
