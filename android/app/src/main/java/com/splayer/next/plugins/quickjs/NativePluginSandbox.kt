package com.splayer.next.plugins.quickjs

import com.dokar.quickjs.QuickJs
import com.dokar.quickjs.QuickJsException
import com.dokar.quickjs.QuickJsInterruptedException
import com.dokar.quickjs.binding.define
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * 原生 QuickJS 插件沙箱运行时（PR-2B）
 *
 * 设计要点：
 * - 所有 QuickJS 创建、脚本求值、宿主回调与销毁均绑定在专属单线程 `QuickJsRuntimeThread` 上，
 *   绝不阻塞主线程或 ExoPlayer 回调
 * - 每个插件拥有独立的 [QuickJs] 实例、内存上限（32MB）、调用栈上限（1MB）与脚本执行中断（12s）
 * - 出站网络强制走基于 `anonymousClient`（`CookieJar.NO_COOKIES`）的 [PluginHttpClient]
 * - 支持可取消的 generation / epoch 生命周期：取消、卸载或关闭时立即中断在途 HTTP 与挂起动作，
 *   确保无线程/定时器/回调泄漏
 */
internal class NativePluginSandbox(
    private val httpClient: PluginHttpClient,
    private val budget: PluginSandboxBudget = PluginSandboxBudget(),
    private val storage: NativePluginStorage = InMemoryNativePluginStorage(),
    private val onLog: (pluginId: String, level: String, message: String) -> Unit = { _, _, _ -> },
    dispatcher: CoroutineDispatcher? = null,
) : Closeable {
    /** 单个已加载插件的运行时会话 */
    private class PluginSession(
        val spec: PluginScriptSpec,
        val quickJs: QuickJs,
        val epoch: Long,
    ) {
        val sources = LinkedHashMap<String, PluginSourceCapability>()
        val actions = LinkedHashSet<String>()
        val lxInitedSources = LinkedHashSet<String>()
        var settingsCount: Int = 0
        var updateAlertJson: String? = null
        val activeTimers = ConcurrentHashMap<Int, CompletableDeferred<Boolean>>()
        val pendingCalls = ConcurrentHashMap<String, CompletableDeferred<String>>()
        val activeIoWaits = AtomicInteger(0)
        val lastJsSliceStartNs = AtomicLong(System.nanoTime())
        val disposed = AtomicBoolean(false)

        fun enterIoWait() {
            activeIoWaits.incrementAndGet()
        }

        fun exitIoWait() {
            val remaining = activeIoWaits.decrementAndGet()
            if (remaining <= 0) {
                activeIoWaits.set(0)
                lastJsSliceStartNs.set(System.nanoTime())
            }
        }

        fun toInfo(): LoadedPluginInfo = LoadedPluginInfo(
            pluginId = spec.pluginId,
            sources = sources.toMap(),
            registeredActions = actions.toList(),
            settingsCount = settingsCount,
            quickJsVersion = quickJs.version,
            memoryUsedBytes = runCatching { quickJs.memoryUsage.memoryUsedSize }.getOrDefault(0L),
        )

        fun cancelTimers() {
            val snapshot = activeTimers.values.toList()
            activeTimers.clear()
            snapshot.forEach { it.complete(false) }
        }

        fun failPendingCalls(code: String, message: String) {
            val payload = JSONObject()
                .put("ok", false)
                .put("code", code)
                .put("message", message)
                .toString()
            val snapshot = pendingCalls.values.toList()
            pendingCalls.clear()
            snapshot.forEach { it.complete(payload) }
        }

        fun dispose() {
            if (!disposed.compareAndSet(false, true)) return
            cancelTimers()
            failPendingCalls(PluginSandboxFailureReason.CANCELLED.code, "plugin session disposed")
            runCatching { quickJs.close() }
        }
    }

    private val ownedExecutor = if (dispatcher == null) {
        Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "QuickJsRuntimeThread").apply { isDaemon = true }
        }
    } else {
        null
    }

    /** 仅在非 IO/定时器等待的同步 JS 字节码执行超时时触发 interruptEvaluation */
    private val syncWatchdogExecutor = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "QuickJsSyncWatchdog").apply { isDaemon = true }
    }

    private val runtimeDispatcher: CoroutineDispatcher =
        dispatcher ?: ownedExecutor!!.asCoroutineDispatcher()

    private val runtimeScope = CoroutineScope(SupervisorJob() + runtimeDispatcher)

    private val closed = AtomicBoolean(false)
    private val epochSeq = AtomicLong(1L)
    private val callSeq = AtomicLong(1L)
    private val activeEpoch = AtomicLong(1L)

    /** 插件 id -> 当前有效会话（仅在 runtimeDispatcher 上增删或读副本） */
    private val sessions = LinkedHashMap<String, PluginSession>()

    /** 已完成加载的元数据快照，供非运行时线程无锁查询音源能力 */
    private val loadedSnapshots = ConcurrentHashMap<String, LoadedPluginInfo>()

    /**
     * 当前沙箱代次，用于上层判断是否发生过取消或重载
     */
    fun currentEpoch(): Long = activeEpoch.get()

    /**
     * 推进并返回一个新的执行代次，使所有旧代次的在途请求失效
     * @returns 新的代次号
     */
    fun advanceEpoch(): Long {
        val next = epochSeq.incrementAndGet()
        activeEpoch.set(next)
        return next
    }

    /**
     * 取消所有正在执行的脚本请求与挂起调用（保留已加载脚本上下文）
     */
    fun cancelActive() {
        val previous = activeEpoch.get()
        advanceEpoch()
        httpClient.cancelEpoch(previous)
        httpClient.cancelAll()
        if (!closed.get()) {
            runtimeExecutorDispatch {
                for (session in sessions.values) {
                    session.cancelTimers()
                    session.failPendingCalls(
                        PluginSandboxFailureReason.CANCELLED.code,
                        "cancelled by epoch change",
                    )
                }
            }
        }
    }

    /**
     * 加载并求值一份插件脚本，替换同 id 的旧会话
     * @param spec - 脚本规格与用户设置快照
     * @returns 加载成功后的元数据快照，或带分类原因的失败结果
     */
    suspend fun loadPlugin(spec: PluginScriptSpec): PluginSandboxResult<LoadedPluginInfo> {
        if (closed.get()) {
            return PluginSandboxResult.Failure(
                PluginSandboxFailureReason.CANCELLED,
                "沙箱已关闭",
            )
        }
        return withContext(runtimeDispatcher) {
            if (closed.get()) {
                return@withContext PluginSandboxResult.Failure(
                    PluginSandboxFailureReason.CANCELLED,
                    "沙箱已关闭",
                )
            }
            unloadPluginOnRuntimeThread(spec.pluginId)

            val sessionEpoch = activeEpoch.get()
            val quickJs = QuickJs.create(jobDispatcher = runtimeDispatcher)
            val session = PluginSession(spec = spec, quickJs = quickJs, epoch = sessionEpoch)
            try {
                quickJs.memoryLimit = budget.memoryLimitBytes
                quickJs.maxStackSize = budget.maxStackSizeBytes
                quickJs.evaluationTimeoutMillis = budget.scriptTimeoutMs

                installBindings(session)
                quickJs.evaluate<Any?>(NativePluginBootstrapJs.SOURCE, "native-plugin-bootstrap.js")
                quickJs.evaluate<Any?>(spec.source, spec.fileName)
                quickJs.evaluate<Any?>(
                    "globalThis.__splayerNotifyLxInitedIfNeeded && globalThis.__splayerNotifyLxInitedIfNeeded();",
                    "native-plugin-inited.js",
                )
                sessions[spec.pluginId] = session
                val info = session.toInfo()
                loadedSnapshots[spec.pluginId] = info
                PluginSandboxResult.Success(info)
            } catch (error: Throwable) {
                session.dispose()
                val failure = classifyThrowable(error, sessionEpoch)
                PluginSandboxResult.Failure(failure.first, failure.second)
            }
        }
    }

    /**
     * 阻塞封装，便于后台 IO 线程或 JUnit 单测加载插件
     */
    fun loadPluginBlocking(spec: PluginScriptSpec): PluginSandboxResult<LoadedPluginInfo> =
        runBlocking { loadPlugin(spec) }

    /**
     * 卸载指定插件并释放其 QuickJS 实例与挂起任务
     * @param pluginId - 插件 id
     */
    suspend fun unloadPlugin(pluginId: String) {
        if (closed.get()) return
        withContext(runtimeDispatcher) {
            unloadPluginOnRuntimeThread(pluginId)
        }
    }

    /**
     * 卸载全部插件上下文（阻塞等待运行时线程释放，仅供后台线程调用）
     */
    fun unloadAll() {
        loadedSnapshots.clear()
        httpClient.cancelAll()
        if (closed.get()) return
        runCatching {
            runBlocking {
                withContext(runtimeDispatcher) {
                    val all = sessions.values.toList()
                    sessions.clear()
                    all.forEach { it.dispose() }
                }
            }
        }
    }

    /**
     * 非阻塞安排卸载全部插件上下文，供主线程失效通知使用
     *
     * 立即清空能力快照并取消在途请求，实际 QuickJS 资源释放在专属运行时线程异步串行执行
     */
    fun scheduleUnloadAll() {
        loadedSnapshots.clear()
        httpClient.cancelAll()
        if (closed.get()) return
        runtimeExecutorDispatch {
            val all = sessions.values.toList()
            sessions.clear()
            all.forEach { it.dispose() }
        }
    }

    /**
     * 返回当前已加载插件快照列表（线程安全）
     */
    fun listLoadedPlugins(): List<LoadedPluginInfo> = loadedSnapshots.values.toList()

    /**
     * 查找支持指定音源键与动作的已加载插件 ID（按加载顺序）
     * @param sourceKey - 音源键，如 `wy` / `tx` / `kg` / `kw` / `mg`
     * @param action - 动作名，如 `musicUrl`
     */
    fun findPluginIdsFor(sourceKey: String, action: String): List<String> =
        loadedSnapshots.values
            .filter { info ->
                val cap = info.sources[sourceKey] ?: return@filter false
                cap.actions.isEmpty() || action in cap.actions
            }
            .map { it.pluginId }

    /**
     * 更新已加载插件的设置缓存并触发 `onSettingChange` 回调
     */
    suspend fun updateSettings(pluginId: String, settings: Map<String, Any?>) {
        if (closed.get()) return
        withContext(runtimeDispatcher) {
            val session = sessions[pluginId] ?: return@withContext
            val json = JSONObject(settings).toString()
            runCatching {
                session.quickJs.evaluate<Any?>(
                    "globalThis.__splayerUpdateSettingsJson(${JSONObject.quote(json)});",
                    "settings-update.js",
                )
            }
        }
    }

    /**
     * 调用插件 `musicUrl` 动作并返回归一化播放地址
     */
    suspend fun invokeMusicUrl(
        pluginId: String,
        source: String,
        quality: String,
        musicInfo: JSONObject,
        requestEpoch: Long = activeEpoch.get(),
    ): PluginSandboxResult<PluginMusicUrlResult> {
        val params = JSONObject()
            .put("source", source)
            .put("quality", quality)
            .put("musicInfo", musicInfo)
        return when (val raw = invokeActionJson(pluginId, "musicUrl", params, requestEpoch)) {
            is PluginSandboxResult.Failure -> raw
            is PluginSandboxResult.Success -> {
                val obj = runCatching { JSONObject(raw.value) }.getOrNull()
                val url = when {
                    obj != null -> obj.optString("url", "").trim()
                    else -> raw.value.trim().removeSurrounding("\"")
                }
                if (url.isEmpty() || url.equals("null", ignoreCase = true)) {
                    PluginSandboxResult.Failure(
                        PluginSandboxFailureReason.NO_RESULT,
                        "插件未返回有效播放地址",
                    )
                } else {
                    val expire = obj?.optLong("expire", 0L)?.takeIf { it > 0L }
                    val returnedQuality = obj?.optString("quality", "")?.takeIf { it.isNotBlank() }
                    PluginSandboxResult.Success(
                        PluginMusicUrlResult(url = url, quality = returnedQuality, expireAtMs = expire),
                    )
                }
            }
        }
    }

    /**
     * 调用插件 `musicSearch` 动作并返回归一化候选列表
     */
    suspend fun invokeMusicSearch(
        pluginId: String,
        source: String,
        keyword: String,
        page: Int = 1,
        limit: Int = 20,
        requestEpoch: Long = activeEpoch.get(),
    ): PluginSandboxResult<PluginMusicSearchResult> {
        val params = JSONObject()
            .put("source", source)
            .put("keyword", keyword)
            .put("page", page)
            .put("limit", limit)
        return when (val raw = invokeActionJson(pluginId, "musicSearch", params, requestEpoch)) {
            is PluginSandboxResult.Failure -> raw
            is PluginSandboxResult.Success -> {
                val obj = runCatching { JSONObject(raw.value) }.getOrNull()
                val array = obj?.optJSONArray("list") ?: runCatching { JSONArray(raw.value) }.getOrNull()
                    ?: return PluginSandboxResult.Failure(
                        PluginSandboxFailureReason.NO_RESULT,
                        "插件未返回有效搜索结果",
                    )
                val list = ArrayList<PluginSearchCandidate>(array.length())
                for (index in 0 until array.length()) {
                    val item = array.optJSONObject(index) ?: continue
                    val id = item.optString("id", "").trim()
                    val name = item.optString("name", "").trim()
                    if (id.isEmpty() || name.isEmpty()) continue
                    list.add(
                        PluginSearchCandidate(
                            id = id,
                            name = name,
                            singer = item.optString("singer", "").takeIf { it.isNotBlank() },
                            album = item.optString("album", "").takeIf { it.isNotBlank() },
                            durationMs = item.optLong("durationMs", 0L).takeIf { it > 0L },
                            cover = item.optString("cover", "").takeIf { it.isNotBlank() },
                            extraJson = item.optJSONObject("extra")?.toString(),
                        ),
                    )
                }
                val total = obj?.optInt("total", list.size) ?: list.size
                val hasMore = obj?.optBoolean("hasMore", false) ?: false
                PluginSandboxResult.Success(
                    PluginMusicSearchResult(list = list, total = total, hasMore = hasMore),
                )
            }
        }
    }

    /**
     * 调用插件 `musicLyric` 动作并返回归一化歌词
     */
    suspend fun invokeMusicLyric(
        pluginId: String,
        source: String,
        musicInfo: JSONObject,
        requestEpoch: Long = activeEpoch.get(),
    ): PluginSandboxResult<PluginMusicLyricResult> {
        val params = JSONObject()
            .put("source", source)
            .put("musicInfo", musicInfo)
        return when (val raw = invokeActionJson(pluginId, "musicLyric", params, requestEpoch)) {
            is PluginSandboxResult.Failure -> raw
            is PluginSandboxResult.Success -> {
                val obj = runCatching { JSONObject(raw.value) }.getOrNull()
                    ?: return PluginSandboxResult.Failure(
                        PluginSandboxFailureReason.NO_RESULT,
                        "插件未返回有效歌词",
                    )
                val lyric = obj.optString("lyric", "")
                val awlyric = obj.optString("awlyric", "").takeIf { it.isNotBlank() }
                if (lyric.isBlank() && awlyric == null) {
                    return PluginSandboxResult.Failure(
                        PluginSandboxFailureReason.NO_RESULT,
                        "插件返回空歌词",
                    )
                }
                PluginSandboxResult.Success(
                    PluginMusicLyricResult(
                        lyric = lyric,
                        tlyric = obj.optString("tlyric", "").takeIf { it.isNotBlank() },
                        rlyric = obj.optString("rlyric", "").takeIf { it.isNotBlank() },
                        awlyric = awlyric,
                    ),
                )
            }
        }
    }

    /**
     * 调用插件 `musicPic` 动作并返回归一化封面直链
     */
    suspend fun invokeMusicPic(
        pluginId: String,
        source: String,
        musicInfo: JSONObject,
        requestEpoch: Long = activeEpoch.get(),
    ): PluginSandboxResult<PluginMusicPicResult> {
        val params = JSONObject()
            .put("source", source)
            .put("musicInfo", musicInfo)
        return when (val raw = invokeActionJson(pluginId, "musicPic", params, requestEpoch)) {
            is PluginSandboxResult.Failure -> raw
            is PluginSandboxResult.Success -> {
                val obj = runCatching { JSONObject(raw.value) }.getOrNull()
                val url = obj?.optString("url", "")?.trim().orEmpty()
                if (url.isEmpty()) {
                    PluginSandboxResult.Failure(
                        PluginSandboxFailureReason.NO_RESULT,
                        "插件未返回有效封面地址",
                    )
                } else {
                    PluginSandboxResult.Success(PluginMusicPicResult(url = url))
                }
            }
        }
    }

    /**
     * 在 QuickJS 运行时线程执行动作调用并等待回调 JSON
     */
    internal suspend fun invokeActionJson(
        pluginId: String,
        action: String,
        params: JSONObject,
        requestEpoch: Long = activeEpoch.get(),
    ): PluginSandboxResult<String> {
        if (closed.get() || requestEpoch != activeEpoch.get()) {
            return PluginSandboxResult.Failure(
                PluginSandboxFailureReason.CANCELLED,
                "调用已被取消",
            )
        }
        val callId = "c${callSeq.incrementAndGet()}"
        return withContext(runtimeDispatcher) {
            if (closed.get() || requestEpoch != activeEpoch.get()) {
                return@withContext PluginSandboxResult.Failure(
                    PluginSandboxFailureReason.CANCELLED,
                    "调用已被取消",
                )
            }
            val session = sessions[pluginId]
                ?: return@withContext PluginSandboxResult.Failure(
                    PluginSandboxFailureReason.NOT_READY,
                    "插件未加载: $pluginId",
                )
            if (action !in session.actions && session.lxInitedSources.isEmpty()) {
                return@withContext PluginSandboxResult.Failure(
                    PluginSandboxFailureReason.ACTION_UNSUPPORTED,
                    "插件未注册动作: $action",
                )
            }
            val deferred = CompletableDeferred<String>()
            session.pendingCalls[callId] = deferred
            var watchdogTask: ScheduledFuture<*>? = null
            val previousEvalTimeout = session.quickJs.evaluationTimeoutMillis
            try {
                // 动作调用期间放宽 QuickJS 的整段挂钟超时至 actionTimeoutMs，
                // 避免 15s/60s 合法异步网络等待被 scriptTimeoutMs(12s) 误杀；
                // 纯同步死循环改由 syncWatchdog 按非 IO 活跃时长调用 interruptEvaluation 精确打断
                session.quickJs.evaluationTimeoutMillis = budget.actionTimeoutMs
                session.activeIoWaits.set(0)
                session.lastJsSliceStartNs.set(System.nanoTime())
                val scriptTimeoutNs = TimeUnit.MILLISECONDS.toNanos(budget.scriptTimeoutMs)
                val pollMs = (budget.scriptTimeoutMs / 3L).coerceIn(10L, 50L)
                watchdogTask = syncWatchdogExecutor.scheduleWithFixedDelay(
                    {
                        if (session.disposed.get() || requestEpoch != activeEpoch.get()) return@scheduleWithFixedDelay
                        if (session.activeIoWaits.get() == 0 &&
                            System.nanoTime() - session.lastJsSliceStartNs.get() >= scriptTimeoutNs
                        ) {
                            runCatching { session.quickJs.interruptEvaluation() }
                        }
                    },
                    pollMs,
                    pollMs,
                    TimeUnit.MILLISECONDS,
                )

                val invokeCode =
                    "globalThis.__splayerInvokeAction(${JSONObject.quote(callId)}, ${JSONObject.quote(action)}, ${JSONObject.quote(params.toString())});"
                val rawResponse = withTimeout(budget.actionTimeoutMs) {
                    session.quickJs.evaluate<Any?>(invokeCode, "invoke-$action.js")
                    deferred.await()
                }
                if (requestEpoch != activeEpoch.get() || session.disposed.get()) {
                    return@withContext PluginSandboxResult.Failure(
                        PluginSandboxFailureReason.CANCELLED,
                        "调用已过期",
                    )
                }
                val parsed = parseActionEnvelope(rawResponse)
                if (parsed is PluginSandboxResult.Failure &&
                    parsed.reason == PluginSandboxFailureReason.MEMORY_LIMIT
                ) {
                    unloadPluginOnRuntimeThread(pluginId)
                }
                parsed
            } catch (timeout: TimeoutCancellationException) {
                session.cancelTimers()
                httpClient.cancelEpoch(requestEpoch)
                PluginSandboxResult.Failure(
                    PluginSandboxFailureReason.TIMEOUT,
                    "插件动作超时 (${budget.actionTimeoutMs}ms)",
                )
            } catch (error: Throwable) {
                val failure = classifyThrowable(error, requestEpoch)
                // 中断或内存超限后上下文可能处于异常状态，清理并等待后续按需重载
                if (failure.first == PluginSandboxFailureReason.TIMEOUT ||
                    failure.first == PluginSandboxFailureReason.MEMORY_LIMIT
                ) {
                    httpClient.cancelEpoch(requestEpoch)
                    unloadPluginOnRuntimeThread(pluginId)
                }
                PluginSandboxResult.Failure(failure.first, failure.second)
            } finally {
                watchdogTask?.cancel(false)
                if (!session.disposed.get()) {
                    runCatching { session.quickJs.evaluationTimeoutMillis = previousEvalTimeout }
                }
                session.pendingCalls.remove(callId)
            }
        }
    }

    /**
     * 解析 `__splayerInvokeAction` 回传的 `{ ok, data | code, message }` 信封
     */
    private fun parseActionEnvelope(rawJson: String): PluginSandboxResult<String> {
        val envelope = runCatching { JSONObject(rawJson) }.getOrNull()
            ?: return PluginSandboxResult.Failure(
                PluginSandboxFailureReason.SCRIPT_ERROR,
                "插件返回非法响应信封",
            )
        if (!envelope.optBoolean("ok", false)) {
            val code = envelope.optString("code", PluginSandboxFailureReason.SCRIPT_ERROR.code)
            val message = envelope.optString("message", "plugin error")
            val reason = when {
                code == PluginSandboxFailureReason.MEMORY_LIMIT.code ||
                    message.contains("out of memory", ignoreCase = true) ->
                    PluginSandboxFailureReason.MEMORY_LIMIT
                else -> PluginSandboxFailureReason.entries.firstOrNull { it.code == code }
                    ?: PluginSandboxFailureReason.SCRIPT_ERROR
            }
            return PluginSandboxResult.Failure(reason, message)
        }
        val data = envelope.opt("data")
        if (data == null || data === JSONObject.NULL) {
            return PluginSandboxResult.Failure(
                PluginSandboxFailureReason.NO_RESULT,
                "插件返回空结果",
            )
        }
        return PluginSandboxResult.Success(data.toString())
    }

    /** 注入宿主桥接与加密/压缩原语 */
    private fun installBindings(session: PluginSession) {
        val quickJs = session.quickJs
        val spec = session.spec

        quickJs.define("__splayerHostBridge") {
            function("getPluginMetaJson") {
                JSONObject()
                    .put("pluginId", spec.pluginId)
                    .put("apiLevel", spec.apiLevel)
                    .put("locale", spec.locale)
                    .put("appVersion", spec.appVersion)
                    .put("userSettings", JSONObject(spec.userSettings))
                    .put("rawScript", spec.source)
                    .put(
                        "scriptInfo",
                        JSONObject()
                            .put("name", spec.scriptInfo.name)
                            .put("description", spec.scriptInfo.description)
                            .put("version", spec.scriptInfo.version)
                            .put("author", spec.scriptInfo.author)
                            .put("homepage", spec.scriptInfo.homepage),
                    )
                    .toString()
            }
            function("log") { args ->
                val level = args.getOrNull(0)?.toString() ?: "info"
                val message = args.getOrNull(1)?.toString().orEmpty()
                onLog(spec.pluginId, level, message)
            }
            function("reportSourcesJson") { args ->
                val raw = args.getOrNull(0)?.toString() ?: return@function Unit
                val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return@function Unit
                val keys = obj.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    val capObj = obj.optJSONObject(key) ?: continue
                    val actions = capObj.optJSONArray("actions")?.let { arr ->
                        (0 until arr.length()).mapNotNull { arr.optString(it).takeIf(String::isNotBlank) }
                    }.orEmpty()
                    val qualities = capObj.optJSONArray("qualities")?.let { arr ->
                        (0 until arr.length()).mapNotNull { arr.optString(it).takeIf(String::isNotBlank) }
                    }.orEmpty()
                    session.sources[key] = PluginSourceCapability(
                        name = capObj.optString("name", key),
                        actions = actions,
                        qualities = qualities,
                    )
                    session.actions.addAll(actions)
                }
            }
            function("reportAction") { args ->
                val action = args.getOrNull(0)?.toString()?.trim().orEmpty()
                if (action.isNotEmpty()) session.actions.add(action)
            }
            function("reportSettingsCount") { args ->
                val count = (args.getOrNull(0) as? Number)?.toInt() ?: 0
                session.settingsCount = count
            }
            function("reportLxInitedJson") { args ->
                val raw = args.getOrNull(0)?.toString() ?: return@function Unit
                val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return@function Unit
                val keys = obj.keys()
                while (keys.hasNext()) {
                    session.lxInitedSources.add(keys.next())
                }
            }
            function("reportUpdateAlertJson") { args ->
                session.updateAlertJson = args.getOrNull(0)?.toString()
            }
            function("resolveActionJson") { args ->
                val callId = args.getOrNull(0)?.toString() ?: return@function Unit
                val json = args.getOrNull(1)?.toString() ?: return@function Unit
                session.pendingCalls.remove(callId)?.complete(json)
            }
            asyncFunction("scheduleTimer") { args ->
                if (session.disposed.get()) return@asyncFunction false
                if (session.activeTimers.size >= budget.maxPendingTimers) return@asyncFunction false
                val timerId = (args.getOrNull(0) as? Number)?.toInt() ?: return@asyncFunction false
                val delayMs = ((args.getOrNull(1) as? Number)?.toLong() ?: 0L).coerceIn(0L, budget.networkMaxTimeoutMs)
                val gate = CompletableDeferred<Boolean>()
                session.activeTimers[timerId] = gate
                session.enterIoWait()
                try {
                    withTimeout(delayMs) {
                        gate.await()
                    }
                } catch (_: TimeoutCancellationException) {
                    !session.disposed.get()
                } finally {
                    session.exitIoWait()
                    session.activeTimers.remove(timerId)
                }
            }
            function("cancelTimer") { args ->
                val timerId = (args.getOrNull(0) as? Number)?.toInt() ?: return@function Unit
                session.activeTimers.remove(timerId)?.complete(false)
            }
            asyncFunction("requestJson") { args ->
                if (!spec.networkAllowed) {
                    return@asyncFunction JSONObject()
                        .put("ok", false)
                        .put("code", "PLUGIN_PERMISSION_DENIED")
                        .put("message", "plugin network permission denied")
                        .toString()
                }
                if (session.disposed.get()) {
                    return@asyncFunction JSONObject()
                        .put("ok", false)
                        .put("code", PluginSandboxFailureReason.CANCELLED.code)
                        .put("message", "session disposed")
                        .toString()
                }
                val raw = args.getOrNull(0)?.toString().orEmpty()
                val reqObj = runCatching { JSONObject(raw) }.getOrNull()
                    ?: return@asyncFunction JSONObject()
                        .put("ok", false)
                        .put("code", PluginSandboxFailureReason.URL_NOT_ALLOWED.code)
                        .put("message", "invalid request payload")
                        .toString()
                val headersObj = reqObj.optJSONObject("headers")
                val headers = LinkedHashMap<String, String>()
                if (headersObj != null) {
                    val keys = headersObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        headers[k] = headersObj.optString(k, "")
                    }
                }
                val req = PluginHttpRequest(
                    url = reqObj.optString("url", ""),
                    method = reqObj.optString("method", "GET"),
                    headers = headers,
                    body = reqObj.optString("body", "").takeIf { it.isNotEmpty() },
                    timeoutMs = reqObj.optLong("timeout", 0L).takeIf { it > 0L },
                    responseType = reqObj.optString("responseType", "text"),
                )
                session.enterIoWait()
                try {
                    val resp = withContext(Dispatchers.IO) {
                        httpClient.execute(req, epoch = activeEpoch.get())
                    }
                    val headerJson = JSONObject()
                    for ((k, v) in resp.headers) headerJson.put(k, v)
                    val out = JSONObject()
                        .put("ok", true)
                        .put("status", resp.status)
                        .put("headers", headerJson)
                        .put("finalUrl", resp.finalUrl)
                    if (req.responseType.equals("arraybuffer", ignoreCase = true) ||
                        req.responseType.equals("buffer", ignoreCase = true)
                    ) {
                        out.put("bodyBase64", PluginCryptoBridge.encodeBase64(resp.bodyBytes))
                    } else {
                        out.put("body", resp.bodyText)
                    }
                    out.toString()
                } catch (error: PluginSandboxException) {
                    JSONObject()
                        .put("ok", false)
                        .put("code", error.reason.code)
                        .put("message", error.message ?: error.reason.code)
                        .toString()
                } catch (error: Throwable) {
                    JSONObject()
                        .put("ok", false)
                        .put("code", PluginSandboxFailureReason.NETWORK_ERROR.code)
                        .put("message", error.message ?: "network error")
                        .toString()
                } finally {
                    session.exitIoWait()
                }
            }
            asyncFunction("storageGet") { args ->
                val key = args.getOrNull(0)?.toString() ?: return@asyncFunction null
                session.enterIoWait()
                try {
                    withContext(Dispatchers.IO) {
                        runCatching { storage.get(spec.pluginId, key) }.getOrNull()
                    }
                } finally {
                    session.exitIoWait()
                }
            }
            asyncFunction("storageSet") { args ->
                val key = args.getOrNull(0)?.toString() ?: return@asyncFunction Unit
                val value = args.getOrNull(1)?.toString() ?: "null"
                session.enterIoWait()
                try {
                    withContext(Dispatchers.IO) {
                        storage.set(spec.pluginId, key, value)
                    }
                } finally {
                    session.exitIoWait()
                }
            }
            asyncFunction("storageRemove") { args ->
                val key = args.getOrNull(0)?.toString() ?: return@asyncFunction Unit
                session.enterIoWait()
                try {
                    withContext(Dispatchers.IO) {
                        runCatching { storage.remove(spec.pluginId, key) }
                    }
                } finally {
                    session.exitIoWait()
                }
                Unit
            }
            asyncFunction("storageKeys") {
                session.enterIoWait()
                try {
                    withContext(Dispatchers.IO) {
                        JSONArray(runCatching { storage.keys(spec.pluginId) }.getOrDefault(emptyList())).toString()
                    }
                } finally {
                    session.exitIoWait()
                }
            }
        }

        quickJs.define("__splayerNativeCrypto") {
            function("digestHex") { args ->
                PluginCryptoBridge.digestHex(
                    args.getOrNull(0)?.toString().orEmpty(),
                    args.getOrNull(1)?.toString().orEmpty(),
                )
            }
            function("hmacHex") { args ->
                PluginCryptoBridge.hmacHex(
                    args.getOrNull(0)?.toString().orEmpty(),
                    args.getOrNull(1)?.toString().orEmpty(),
                    args.getOrNull(2)?.toString().orEmpty(),
                )
            }
            function("randomBytesBase64") { args ->
                PluginCryptoBridge.randomBytesBase64((args.getOrNull(0) as? Number)?.toInt() ?: 0)
            }
            function("aesTransformBase64") { args ->
                PluginCryptoBridge.aesTransformBase64(
                    encrypt = args.getOrNull(0) == true,
                    dataBase64 = args.getOrNull(1)?.toString().orEmpty(),
                    keyBase64 = args.getOrNull(2)?.toString().orEmpty(),
                    mode = args.getOrNull(3)?.toString().orEmpty(),
                    ivBase64 = args.getOrNull(4)?.toString(),
                )
            }
            function("rsaEncryptBase64") { args ->
                PluginCryptoBridge.rsaEncryptBase64(
                    dataBase64 = args.getOrNull(0)?.toString().orEmpty(),
                    publicKeyPem = args.getOrNull(1)?.toString().orEmpty(),
                    noPaddingBlockSize = (args.getOrNull(2) as? Number)?.toInt() ?: 0,
                )
            }
            function("zlibTransformBase64") { args ->
                PluginCryptoBridge.zlibTransformBase64(
                    op = args.getOrNull(0)?.toString().orEmpty(),
                    inputBase64 = args.getOrNull(1)?.toString().orEmpty(),
                )
            }
        }
    }

    private fun unloadPluginOnRuntimeThread(pluginId: String) {
        loadedSnapshots.remove(pluginId)
        val previous = sessions.remove(pluginId) ?: return
        previous.dispose()
    }

    private fun classifyThrowable(error: Throwable, requestEpoch: Long): Pair<PluginSandboxFailureReason, String> {
        if (error is PluginSandboxException) {
            return error.reason to (error.message ?: error.reason.code)
        }
        if (error is QuickJsInterruptedException) {
            return if (requestEpoch != activeEpoch.get() || closed.get()) {
                PluginSandboxFailureReason.CANCELLED to "脚本执行已取消"
            } else {
                PluginSandboxFailureReason.TIMEOUT to "脚本执行超时 (${budget.scriptTimeoutMs}ms)"
            }
        }
        if (error is CancellationException) {
            return PluginSandboxFailureReason.CANCELLED to "脚本执行已取消"
        }
        val msg = error.message.orEmpty()
        if (error is QuickJsException && (
                msg.contains("out of memory", ignoreCase = true) ||
                    msg.contains("allocation", ignoreCase = true)
                )
        ) {
            return PluginSandboxFailureReason.MEMORY_LIMIT to "QuickJS 内存超过上限: $msg"
        }
        if (msg.contains("out of memory", ignoreCase = true)) {
            return PluginSandboxFailureReason.MEMORY_LIMIT to "QuickJS 内存超过上限: $msg"
        }
        return PluginSandboxFailureReason.SCRIPT_ERROR to msg.ifEmpty { error.javaClass.simpleName }
    }

    private fun runtimeExecutorDispatch(block: () -> Unit) {
        val exec = ownedExecutor
        if (exec != null) {
            runCatching { exec.execute(block) }
        } else {
            runCatching { runBlocking(runtimeDispatcher) { block() } }
        }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        advanceEpoch()
        httpClient.cancelAll()
        loadedSnapshots.clear()
        runCatching {
            runBlocking(runtimeDispatcher) {
                val all = sessions.values.toList()
                sessions.clear()
                all.forEach { it.dispose() }
            }
        }
        runtimeScope.cancel()
        syncWatchdogExecutor.shutdownNow()
        ownedExecutor?.shutdownNow()
    }

    companion object {
        /**
         * 基于 `SplayerHttpClients.anonymousClient` 构造生产级沙箱实例
         * @param anonymousClient - 严格禁用 Cookie 的匿名 OkHttpClient
         * @param storage - 插件数据存储
         * @param budget - 资源与安全预算
         */
        fun createAnonymous(
            anonymousClient: OkHttpClient,
            storage: NativePluginStorage,
            budget: PluginSandboxBudget = PluginSandboxBudget(),
            onLog: (pluginId: String, level: String, message: String) -> Unit = { _, _, _ -> },
        ): NativePluginSandbox = NativePluginSandbox(
            httpClient = PluginHttpClient(baseAnonymousClient = anonymousClient, budget = budget),
            budget = budget,
            storage = storage,
            onLog = onLog,
        )
    }
}
