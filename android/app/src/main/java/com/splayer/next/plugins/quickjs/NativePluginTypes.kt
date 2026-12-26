package com.splayer.next.plugins.quickjs

import com.splayer.next.plugins.BoundedRead
import org.json.JSONObject
import java.io.File
import java.io.IOException

/**
 * 原生插件沙箱失败原因分类
 *
 * 与前端错误码语义对齐，便于后台 JIT 区分「可重试瞬时故障」与「跳过该曲」
 */
internal enum class PluginSandboxFailureReason(val code: String) {
    /** 插件未加载或已卸载 */
    NOT_READY("PLUGIN_NOT_READY"),

    /** 插件未声明或未注册目标动作 */
    ACTION_UNSUPPORTED("PLUGIN_ACTION_UNSUPPORTED"),

    /** 脚本顶层语法/运行时错误或动作处理器抛出异常 */
    SCRIPT_ERROR("PLUGIN_SCRIPT_ERROR"),

    /** 脚本正常返回但无有效播放地址/歌词/封面/搜索结果 */
    NO_RESULT("PLUGIN_NO_RESULT"),

    /** 脚本执行中断超时或单次网络请求超时 */
    TIMEOUT("PLUGIN_REQUEST_TIMEOUT"),

    /** QuickJS 运行时触达内存上限 */
    MEMORY_LIMIT("PLUGIN_MEMORY_LIMIT"),

    /** 网络连接/传输失败 */
    NETWORK_ERROR("PLUGIN_NETWORK_ERROR"),

    /** 目标地址、重定向目标或 DNS 解析结果命中 SSRF 安全边界 */
    URL_NOT_ALLOWED("PLUGIN_URL_NOT_ALLOWED"),

    /** 响应体或单次请求头/正文超过安全字节上限 */
    RESPONSE_TOO_LARGE("PLUGIN_RESPONSE_TOO_LARGE"),

    /** 被上层 epoch / generation / 销毁信号取消 */
    CANCELLED("PLUGIN_CANCELLED"),
}

/**
 * 原生插件沙箱带分类原因的异常
 * @property reason - 可区分的结构化失败原因
 */
internal class PluginSandboxException(
    val reason: PluginSandboxFailureReason,
    message: String,
    cause: Throwable? = null,
) : RuntimeException(message, cause)

/**
 * PR-2B 原生插件沙箱资源与安全预算
 *
 * 默认值严格对齐安全边界：
 * - QuickJS 内存上限 32MB、调用栈 1MB
 * - 同步脚本执行中断 12s（仅约束 QuickJS 同步字节码执行）
 * - 异步动作总截止时间默认 72s（覆盖 60s 网络上限 + 12s 脚本宽限）
 * - 响应体上限 8MB，Range 探测与单次请求头/正文小上限 4KB
 * - 网络连接超时 15s、最大读取/总超时 60s
 * - 强制 `allowCookies = false`，只走 `CookieJar.NO_COOKIES` 匿名客户端
 */
internal data class PluginSandboxBudget(
    val memoryLimitBytes: Long = DEFAULT_MEMORY_LIMIT_BYTES,
    val maxStackSizeBytes: Long = DEFAULT_MAX_STACK_SIZE_BYTES,
    val scriptTimeoutMs: Long = DEFAULT_SCRIPT_TIMEOUT_MS,
    val actionTimeoutMs: Long = DEFAULT_ACTION_TIMEOUT_MS,
    val maxResponseBytes: Long = DEFAULT_MAX_RESPONSE_BYTES,
    val rangeProbeMaxBytes: Long = DEFAULT_SMALL_LIMIT_BYTES,
    val maxRequestHeaderBytes: Long = DEFAULT_SMALL_LIMIT_BYTES,
    val maxRequestBodyBytes: Long = DEFAULT_SMALL_LIMIT_BYTES,
    val networkConnectTimeoutMs: Long = DEFAULT_NETWORK_TIMEOUT_MS,
    val networkReadTimeoutMs: Long = DEFAULT_NETWORK_TIMEOUT_MS,
    val networkMaxTimeoutMs: Long = DEFAULT_NETWORK_MAX_TIMEOUT_MS,
    val maxPendingTimers: Int = DEFAULT_MAX_PENDING_TIMERS,
    val maxRedirects: Int = DEFAULT_MAX_REDIRECTS,
    val allowCookies: Boolean = false,
) {
    init {
        require(!allowCookies) { "插件沙箱禁止携带宿主 Cookie，必须使用匿名客户端" }
        require(memoryLimitBytes > 0L) { "memoryLimitBytes 必须大于 0" }
        require(maxStackSizeBytes > 0L) { "maxStackSizeBytes 必须大于 0" }
        require(scriptTimeoutMs > 0L) { "scriptTimeoutMs 必须大于 0" }
        require(actionTimeoutMs > 0L) { "actionTimeoutMs 必须大于 0" }
        require(maxResponseBytes in 1L..DEFAULT_MAX_RESPONSE_BYTES) {
            "maxResponseBytes 超出 8MB 硬上限"
        }
        require(rangeProbeMaxBytes in 1L..maxResponseBytes) {
            "rangeProbeMaxBytes 必须位于 1..maxResponseBytes"
        }
        require(maxRequestHeaderBytes > 0L) { "maxRequestHeaderBytes 必须大于 0" }
        require(maxRequestBodyBytes > 0L) { "maxRequestBodyBytes 必须大于 0" }
        require(networkConnectTimeoutMs in 1L..DEFAULT_NETWORK_MAX_TIMEOUT_MS) {
            "networkConnectTimeoutMs 超出 60s 硬上限"
        }
        require(networkReadTimeoutMs in 1L..DEFAULT_NETWORK_MAX_TIMEOUT_MS) {
            "networkReadTimeoutMs 超出 60s 硬上限"
        }
        require(networkMaxTimeoutMs in networkReadTimeoutMs..DEFAULT_NETWORK_MAX_TIMEOUT_MS) {
            "networkMaxTimeoutMs 超出 60s 硬上限"
        }
    }

    companion object {
        const val DEFAULT_MEMORY_LIMIT_BYTES = 32L * 1024L * 1024L
        const val DEFAULT_MAX_STACK_SIZE_BYTES = 1024L * 1024L
        const val DEFAULT_SCRIPT_TIMEOUT_MS = 12_000L
        const val DEFAULT_NETWORK_TIMEOUT_MS = 15_000L
        const val DEFAULT_NETWORK_MAX_TIMEOUT_MS = 60_000L
        const val DEFAULT_ACTION_TIMEOUT_MS = DEFAULT_NETWORK_MAX_TIMEOUT_MS + DEFAULT_SCRIPT_TIMEOUT_MS
        const val DEFAULT_MAX_RESPONSE_BYTES = 8L * 1024L * 1024L
        const val DEFAULT_SMALL_LIMIT_BYTES = 4096L
        const val DEFAULT_MAX_PENDING_TIMERS = 64
        const val DEFAULT_MAX_REDIRECTS = 5
    }
}

/**
 * 插件脚本头部元信息，供 `lx.currentScriptInfo` 展示
 */
internal data class PluginScriptInfo(
    val name: String = "",
    val description: String = "",
    val version: String = "",
    val author: String = "",
    val homepage: String = "",
)

/**
 * 加载进原生沙箱的单份插件脚本规格
 */
internal data class PluginScriptSpec(
    val pluginId: String,
    val source: String,
    val fileName: String = "$pluginId.js",
    val apiLevel: Int = 5,
    val locale: String = "zh-CN",
    val appVersion: String = "android",
    val userSettings: Map<String, Any?> = emptyMap(),
    val scriptInfo: PluginScriptInfo = PluginScriptInfo(name = pluginId),
    val networkAllowed: Boolean = true,
)

/**
 * 归一化后的音源能力声明
 */
internal data class PluginSourceCapability(
    val name: String,
    val actions: List<String>,
    val qualities: List<String>,
)

/**
 * 已加载插件的元信息快照
 */
internal data class LoadedPluginInfo(
    val pluginId: String,
    val sources: Map<String, PluginSourceCapability>,
    val registeredActions: List<String>,
    val settingsCount: Int,
    val quickJsVersion: String,
    val memoryUsedBytes: Long,
)

/**
 * 原生插件沙箱统一结果封包
 */
internal sealed interface PluginSandboxResult<out T> {
    data class Success<T>(val value: T) : PluginSandboxResult<T>
    data class Failure(
        val reason: PluginSandboxFailureReason,
        val message: String,
    ) : PluginSandboxResult<Nothing>
}

/** `musicUrl` 归一化返回 */
internal data class PluginMusicUrlResult(
    val url: String,
    val quality: String? = null,
    val expireAtMs: Long? = null,
)

/** `musicSearch` 单条候选 */
internal data class PluginSearchCandidate(
    val id: String,
    val name: String,
    val singer: String? = null,
    val album: String? = null,
    val durationMs: Long? = null,
    val cover: String? = null,
    val extraJson: String? = null,
)

/** `musicSearch` 归一化返回 */
internal data class PluginMusicSearchResult(
    val list: List<PluginSearchCandidate>,
    val total: Int,
    val hasMore: Boolean,
)

/** `musicLyric` 归一化返回 */
internal data class PluginMusicLyricResult(
    val lyric: String,
    val tlyric: String? = null,
    val rlyric: String? = null,
    val awlyric: String? = null,
)

/** `musicPic` 归一化返回 */
internal data class PluginMusicPicResult(
    val url: String,
)

/**
 * 每插件隔离的 KV 存储接口（对应 `splayer.storage`）
 */
internal interface NativePluginStorage {
    fun get(pluginId: String, key: String): String?
    fun set(pluginId: String, key: String, jsonValue: String)
    fun remove(pluginId: String, key: String)
    fun keys(pluginId: String): List<String>
    fun clear(pluginId: String) = Unit
}

/**
 * 纯内存插件存储实现（供离线单测与无盘兜底使用）
 */
internal class InMemoryNativePluginStorage(
    private val maxBytesPerPlugin: Long = FileNativePluginStorage.MAX_PLUGIN_DATA_BYTES,
) : NativePluginStorage {
    private val store = HashMap<String, LinkedHashMap<String, String>>()

    @Synchronized
    override fun get(pluginId: String, key: String): String? {
        validateKey(key)
        return store[pluginId]?.get(key)
    }

    @Synchronized
    override fun set(pluginId: String, key: String, jsonValue: String) {
        validateKey(key)
        val map = store.getOrPut(pluginId) { LinkedHashMap() }
        val newBytes = jsonValue.toByteArray(Charsets.UTF_8).size.toLong()
        val oldBytes = map[key]?.toByteArray(Charsets.UTF_8)?.size?.toLong() ?: 0L
        val currentBytes = map.values.sumOf { it.toByteArray(Charsets.UTF_8).size.toLong() }
        if (currentBytes - oldBytes + newBytes > maxBytesPerPlugin) {
            throw PluginSandboxException(
                PluginSandboxFailureReason.RESPONSE_TOO_LARGE,
                "storage quota exceeded",
            )
        }
        map[key] = jsonValue
    }

    @Synchronized
    override fun remove(pluginId: String, key: String) {
        validateKey(key)
        store[pluginId]?.remove(key)
    }

    @Synchronized
    override fun keys(pluginId: String): List<String> = store[pluginId]?.keys?.toList().orEmpty()

    @Synchronized
    override fun clear(pluginId: String) {
        store.remove(pluginId)
    }

    private fun validateKey(key: String) {
        if (key.isBlank() || key.length > FileNativePluginStorage.MAX_KEY_LENGTH) {
            throw IllegalArgumentException("invalid storage key")
        }
    }
}

/**
 * 基于应用私有目录的插件 JSON 存储，与渲染层 `storage.ts` 目录布局与 4MB 配额一致
 * @param dataRoot - 应用数据根目录（`context.getExternalFilesDir(null) ?: context.filesDir`）
 */
internal class FileNativePluginStorage(
    private val dataRoot: File,
    private val maxBytesPerPlugin: Long = MAX_PLUGIN_DATA_BYTES,
) : NativePluginStorage {
    private val lock = Any()

    override fun get(pluginId: String, key: String): String? = synchronized(lock) {
        val file = keyFile(pluginId, key)
        if (!file.isFile) return null
        return runCatching {
            file.inputStream().use { BoundedRead.readBounded(it, maxBytesPerPlugin).toString(Charsets.UTF_8) }
        }.getOrNull()
    }

    override fun set(pluginId: String, key: String, jsonValue: String) = synchronized(lock) {
        val dir = pluginDir(pluginId)
        val file = keyFile(pluginId, key)
        val bytes = jsonValue.toByteArray(Charsets.UTF_8)
        val oldBytes = if (file.isFile) file.length() else 0L
        val usage = directoryBytes(dir)
        if (usage - oldBytes + bytes.size > maxBytesPerPlugin) {
            throw PluginSandboxException(
                PluginSandboxFailureReason.RESPONSE_TOO_LARGE,
                "storage quota exceeded",
            )
        }
        if (!dir.exists() && !dir.mkdirs()) {
            throw IOException("无法创建插件数据目录: ${dir.name}")
        }
        val tmp = File(dir, "${file.name}.tmp")
        tmp.writeBytes(bytes)
        if (!tmp.renameTo(file)) {
            file.writeBytes(bytes)
            tmp.delete()
        }
    }

    override fun remove(pluginId: String, key: String) = synchronized(lock) {
        keyFile(pluginId, key).delete()
        Unit
    }

    override fun keys(pluginId: String): List<String> = synchronized(lock) {
        val dir = pluginDir(pluginId)
        val files = dir.listFiles() ?: return emptyList()
        files.filter { it.isFile && it.name.endsWith(".json") }
            .mapNotNull { file ->
                val raw = file.name.removeSuffix(".json")
                runCatching { java.net.URLDecoder.decode(raw, "UTF-8") }.getOrNull()
            }
    }

    override fun clear(pluginId: String) = synchronized(lock) {
        pluginDir(pluginId).deleteRecursively()
        Unit
    }

    private fun pluginDir(pluginId: String): File {
        require(pluginId.isNotBlank() && !pluginId.contains('/') && !pluginId.contains('\\') && !pluginId.contains("..")) {
            "invalid pluginId"
        }
        return File(File(File(dataRoot, "plugins"), "data"), pluginId)
    }

    private fun keyFile(pluginId: String, key: String): File {
        require(key.isNotBlank() && key.length <= MAX_KEY_LENGTH) { "invalid storage key" }
        val encoded = java.net.URLEncoder.encode(key, "UTF-8")
        return File(pluginDir(pluginId), "$encoded.json")
    }

    private fun directoryBytes(dir: File): Long {
        val files = dir.listFiles() ?: return 0L
        return files.filter { it.isFile && it.name.endsWith(".json") }.sumOf { it.length() }
    }

    companion object {
        const val MAX_PLUGIN_DATA_BYTES = 4L * 1024L * 1024L
        const val MAX_KEY_LENGTH = 64
    }
}

/** 将任意 JSON 值转为 Kotlin Map（仅用于设置快照传递） */
internal fun jsonObjectToMap(json: JSONObject?): Map<String, Any?> {
    if (json == null) return emptyMap()
    val out = LinkedHashMap<String, Any?>()
    val keys = json.keys()
    while (keys.hasNext()) {
        val key = keys.next()
        val value = json.opt(key)
        out[key] = if (value == null || value === JSONObject.NULL) null else value
    }
    return out
}
