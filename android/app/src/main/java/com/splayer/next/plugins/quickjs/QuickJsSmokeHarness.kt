package com.splayer.next.plugins.quickjs

import com.dokar.quickjs.QuickJs
import com.dokar.quickjs.QuickJsInterruptedException
import com.dokar.quickjs.binding.JsObject
import com.dokar.quickjs.binding.define
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import java.io.Closeable
import java.util.concurrent.Executors

/**
 * PR-2A QuickJS 沙箱边界配置契约
 *
 * 本结构只预留给 PR-2B `NativePluginSandbox` 对齐的参数位点，PR-2A 冒烟验证器不实现完整网络与 SSRF 策略
 *
 * @property memoryLimitBytes - 单个 QuickJS 运行时内存上限（字节）
 * @property maxStackSizeBytes - 单个 QuickJS 运行时调用栈上限（字节）
 * @property evaluationTimeoutMs - 单次脚本求值超时上限（毫秒）
 * @property maxResponseBytes - 预留响应体读取上限（字节）
 * @property allowCookies - 预留 Cookie 开关，PR-2B 强制只走 `CookieJar.NO_COOKIES` 匿名客户端
 */
internal data class QuickJsSandboxBudget(
    val memoryLimitBytes: Long = DEFAULT_MEMORY_LIMIT_BYTES,
    val maxStackSizeBytes: Long = DEFAULT_MAX_STACK_SIZE_BYTES,
    val evaluationTimeoutMs: Long = DEFAULT_EVALUATION_TIMEOUT_MS,
    val maxResponseBytes: Long = DEFAULT_MAX_RESPONSE_BYTES,
    val allowCookies: Boolean = false,
) {
    init {
        require(!allowCookies) { "插件沙箱禁止携带宿主 Cookie，必须使用匿名客户端" }
    }

    companion object {
        const val DEFAULT_MEMORY_LIMIT_BYTES = 32L * 1024L * 1024L
        const val DEFAULT_MAX_STACK_SIZE_BYTES = 1024L * 1024L
        const val DEFAULT_EVALUATION_TIMEOUT_MS = 5_000L
        const val DEFAULT_MAX_RESPONSE_BYTES = 8L * 1024L * 1024L
    }
}

/**
 * PR-2A QuickJS 冒烟执行结果
 *
 * @property quickJsVersion - 底层 QuickJS 引擎版本号
 * @property registeredSources - 脚本通过 `splayer.register` 声明的音源键列表
 * @property registeredActions - 脚本通过 `splayer.on` 注册的动作名列表
 * @property registeredSettingsCount - 脚本声明的设置项数量
 * @property lxInitedSources - 脚本通过兼容占位 `lx.send("inited")` 上报的音源键列表
 * @property logs - 脚本通过 `splayer.log` 或 `console` 输出的日志条数
 * @property evalResult - 顶层求值结果的字符串化表示
 * @property memoryUsedBytes - 求值后 QuickJS 运行时已用内存（字节）
 * @property elapsedMs - 本次创建、注入与求值耗时（毫秒）
 */
internal data class QuickJsSmokeResult(
    val quickJsVersion: String,
    val registeredSources: List<String>,
    val registeredActions: List<String>,
    val registeredSettingsCount: Int,
    val lxInitedSources: List<String>,
    val logs: List<String>,
    val evalResult: String?,
    val memoryUsedBytes: Long,
    val elapsedMs: Long,
)

/**
 * PR-2A QuickJS 隔离冒烟验证器
 *
 * 在独立包内验证 QuickJS 原生库加载、脚本求值、资源限制与中断机制，
 * 为 PR-2B 在专属 `QuickJsRuntimeThread` 上替换为完整 `NativePluginSandbox` 保持清晰隔离边界
 *
 * @param budget - 运行时预算与 PR-2B 兼容契约参数
 * @param dispatcher - 可选单线程调度器；未传时内部创建并在 [close] 时释放
 */
internal class QuickJsSmokeHarness(
    private val budget: QuickJsSandboxBudget = QuickJsSandboxBudget(),
    dispatcher: CoroutineDispatcher? = null,
) : Closeable {
    private val ownedExecutor =
        if (dispatcher == null) {
            Executors.newSingleThreadExecutor { runnable ->
                Thread(runnable, "QuickJsSmokeThread").apply { isDaemon = true }
            }
        } else {
            null
        }

    private val runtimeDispatcher: CoroutineDispatcher =
        dispatcher ?: ownedExecutor!!.asCoroutineDispatcher()

    /**
     * 构造一份与 `chksz.splayer-source.js` 同形但零网络依赖的内置冒烟脚本
     *
     * @returns 可直接在离线单测或真机上运行的脚本源码
     */
    fun buildDefaultSmokeScript(): String = DEFAULT_CHKSZ_APPROX_SCRIPT

    /**
     * 在 QuickJS 运行时中加载并求值指定脚本文本
     *
     * @param scriptSource - 待求值的 JS 脚本源码
     * @param fileName - 脚本文件名，用于错误栈定位
     * @param pluginId - 注入 `splayer.pluginId` 的插件标识
     * @returns 收集到的注册元数据、动作与资源占用结果
     */
    suspend fun evaluateSmoke(
        scriptSource: String = buildDefaultSmokeScript(),
        fileName: String = "chksz.splayer-source.js",
        pluginId: String = "chksz.splayer-source",
    ): QuickJsSmokeResult = withContext(runtimeDispatcher) {
        val startedAt = System.nanoTime()
        val registeredSources = linkedSetOf<String>()
        val registeredActions = linkedSetOf<String>()
        var registeredSettingsCount = 0
        val lxInitedSources = linkedSetOf<String>()
        val logs = mutableListOf<String>()

        val quickJs = QuickJs.create(jobDispatcher = runtimeDispatcher)
        try {
            quickJs.memoryLimit = budget.memoryLimitBytes
            quickJs.maxStackSize = budget.maxStackSizeBytes
            quickJs.evaluationTimeoutMillis = budget.evaluationTimeoutMs

            installHostBindings(
                quickJs = quickJs,
                pluginId = pluginId,
                onSources = { keys -> registeredSources.addAll(keys) },
                onAction = { action -> registeredActions.add(action) },
                onSettingsCount = { count -> registeredSettingsCount = count },
                onLxInited = { keys -> lxInitedSources.addAll(keys) },
                onLog = { line -> logs.add(line) },
            )

            // 先注入运行环境和最小全局变量，再执行目标脚本
            quickJs.evaluate<Any?>(BOOTSTRAP_JS, "quickjs-smoke-bootstrap.js")
            val rawResult = quickJs.evaluate<Any?>(scriptSource, fileName)
            val usage = quickJs.memoryUsage
            val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L

            QuickJsSmokeResult(
                quickJsVersion = quickJs.version,
                registeredSources = registeredSources.toList(),
                registeredActions = registeredActions.toList(),
                registeredSettingsCount = registeredSettingsCount,
                lxInitedSources = lxInitedSources.toList(),
                logs = logs.toList(),
                evalResult = rawResult?.toString(),
                memoryUsedBytes = usage.memoryUsedSize,
                elapsedMs = elapsedMs,
            )
        } finally {
            quickJs.close()
        }
    }

    /**
     * 阻塞封装，便于非协程调用方或 JUnit 单测执行冒烟
     *
     * @param scriptSource - 待求值的 JS 脚本源码
     * @param fileName - 脚本文件名
     * @returns 冒烟执行结果
     */
    fun evaluateSmokeBlocking(
        scriptSource: String = buildDefaultSmokeScript(),
        fileName: String = "chksz.splayer-source.js",
    ): QuickJsSmokeResult = runBlocking {
        evaluateSmoke(scriptSource = scriptSource, fileName = fileName)
    }

    /**
     * 验证死循环脚本能否被 QuickJS 原生中断机制及时打断
     *
     * @param timeoutMs - 允许运行的最长毫秒数
     * @returns 命中中断异常时为 true
     */
    suspend fun verifyInterruptLimit(timeoutMs: Long = 150L): Boolean = withContext(runtimeDispatcher) {
        val quickJs = QuickJs.create(jobDispatcher = runtimeDispatcher)
        try {
            quickJs.memoryLimit = budget.memoryLimitBytes
            quickJs.maxStackSize = budget.maxStackSizeBytes
            quickJs.evaluationTimeoutMillis = timeoutMs
            try {
                quickJs.evaluate<Any?>("while (true) {}", "interrupt-probe.js")
                false
            } catch (_: QuickJsInterruptedException) {
                true
            }
        } finally {
            quickJs.close()
        }
    }

    /**
     * 注入 PR-2A 最小宿主对象与兼容占位
     *
     * @param quickJs - QuickJS 运行时实例
     * @param pluginId - 插件标识
     * @param onSources - 收到音源声明时的回调
     * @param onAction - 收到动作注册时的回调
     * @param onSettingsCount - 收到设置声明数量时的回调
     * @param onLxInited - 收到 LX 兼容初始化事件时的回调
     * @param onLog - 日志采集回调
     */
    private fun installHostBindings(
        quickJs: QuickJs,
        pluginId: String,
        onSources: (Collection<String>) -> Unit,
        onAction: (String) -> Unit,
        onSettingsCount: (Int) -> Unit,
        onLxInited: (Collection<String>) -> Unit,
        onLog: (String) -> Unit,
    ) {
        quickJs.define("splayer") {
            property("pluginId") {
                getter { pluginId }
            }
            property("apiLevel") {
                getter { 5 }
            }
            property("locale") {
                getter { "zh-CN" }
            }
            property("appVersion") {
                getter { "android" }
            }
            function("getSetting") { null }
            function("onSettingChange") { Unit }
            function("on") { args ->
                val action = args.getOrNull(0) as? String
                if (!action.isNullOrBlank()) {
                    onAction(action)
                }
            }
            function("register") { args ->
                val payload = args.getOrNull(0) as? JsObject ?: return@function Unit
                val sources = payload["sources"] as? JsObject
                if (sources != null) {
                    onSources(sources.keys)
                }
                val settings = payload["settings"] as? List<*>
                if (settings != null) {
                    onSettingsCount(settings.size)
                }
            }
            asyncFunction("request") {
                error("PR2A_SMOKE_NETWORK_DISABLED")
            }
            define("storage") {
                asyncFunction("get") { null }
                asyncFunction("set") { Unit }
                asyncFunction("remove") { Unit }
                asyncFunction("keys") { emptyList<String>() }
            }
            define("log") {
                function("debug") { args -> onLog("debug:${args.joinToString(" ")}") }
                function("info") { args -> onLog("info:${args.joinToString(" ")}") }
                function("warn") { args -> onLog("warn:${args.joinToString(" ")}") }
                function("error") { args -> onLog("error:${args.joinToString(" ")}") }
            }
        }

        quickJs.define("__splayerSmokeBridge") {
            function("reportLxInited") { args ->
                val payload = args.getOrNull(0) as? JsObject ?: return@function Unit
                val sources = payload["sources"] as? JsObject
                if (sources != null) {
                    onLxInited(sources.keys)
                }
            }
            function("log") { args ->
                onLog("console:${args.joinToString(" ")}")
            }
        }
    }

    override fun close() {
        ownedExecutor?.shutdownNow()
    }

    companion object {
        private val BOOTSTRAP_JS = """
            globalThis.window = globalThis;
            if (typeof globalThis.console === "undefined") {
              globalThis.console = {
                log: (...args) => __splayerSmokeBridge.log(args.map(String).join(" ")),
                info: (...args) => __splayerSmokeBridge.log(args.map(String).join(" ")),
                warn: (...args) => __splayerSmokeBridge.log(args.map(String).join(" ")),
                error: (...args) => __splayerSmokeBridge.log(args.map(String).join(" ")),
                debug: (...args) => __splayerSmokeBridge.log(args.map(String).join(" "))
              };
            }
            if (typeof globalThis.setTimeout === "undefined") {
              let nextTimerId = 1;
              globalThis.setTimeout = () => nextTimerId++;
              globalThis.clearTimeout = () => {};
            }
            if (typeof globalThis.URL === "undefined") {
              globalThis.URL = class URL {
                constructor(input) {
                  const match = /^(https?:)\/\/([^\/:?#]+)(?::(\d+))?([^?#]*)?/.exec(String(input || ""));
                  if (!match) throw new TypeError("Invalid URL: " + input);
                  this.protocol = match[1];
                  this.hostname = match[2];
                  this.port = match[3] || "";
                  this.pathname = match[4] || "/";
                  this.href = String(input);
                }
              };
            }
            if (typeof globalThis.lx === "undefined") {
              globalThis.lx = {
                version: "2.0.0",
                env: "desktop",
                EVENT_NAMES: {
                  request: "request",
                  inited: "inited",
                  updateAlert: "updateAlert"
                },
                on: () => Promise.resolve(),
                send: (event, data) => {
                  if (event === "inited" && data) {
                    __splayerSmokeBridge.reportLxInited(data);
                  }
                  return Promise.resolve();
                },
                request: () => () => {}
              };
            }
        """.trimIndent()

        private val DEFAULT_CHKSZ_APPROX_SCRIPT = """
            (() => {
              splayer.register({
                name: "ChKSz Smoke",
                sources: {
                  wy: { name: "网易云", type: "music", actions: ["musicUrl", "musicSearch", "musicLyric", "musicPic"], qualitys: ["lq", "sq", "hq", "lossless", "hi-res"] },
                  tx: { name: "QQ音乐", type: "music", actions: ["musicUrl", "musicSearch", "musicLyric", "musicPic"], qualitys: ["lq", "sq", "hq", "lossless", "hi-res"] },
                  kg: { name: "酷狗音乐", type: "music", actions: ["musicUrl", "musicSearch", "musicLyric", "musicPic"], qualitys: ["lq", "sq", "hq", "lossless", "hi-res"] }
                },
                settings: [
                  { key: "apiKey", type: "text", label: "API Key", default: "" }
                ]
              });
              splayer.on("musicUrl", async () => ({ url: "https://example.invalid/mock.flac", quality: "lossless" }));
              splayer.on("musicSearch", async () => []);
              splayer.on("musicLyric", async () => null);
              splayer.on("musicPic", async () => null);
              splayer.log.info("smoke-loaded");
              return "ok";
            })();
        """.trimIndent()
    }
}
