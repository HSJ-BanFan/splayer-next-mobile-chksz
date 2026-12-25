package com.splayer.next.plugins.quickjs

import com.splayer.next.plugins.NativePluginFallbackResolver
import com.splayer.next.plugins.NativeResolveConfig
import com.splayer.next.plugins.NativeTrackStub
import com.splayer.next.plugins.NeteaseResolveResult
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger

/**
 * 原生插件 URL 兜底解析器
 *
 * 将 `NativeWindowReplenisher` 的 `NeedPluginFallback` 与多平台/插件源曲目路由到 [NativePluginSandbox]：
 * - 对插件结果做有界 LRU + TTL 缓存（[NativePluginResultCache]）
 * - 每条插件返回直链必须经过 [PluginUrlPolicy.normalizePluginMediaUrl] 严格公网 HTTPS 校验
 * - 显式映射失败原因：网络/取消返回 [NeteaseResolveResult.TransientError]，无结果/脚本错误返回 [NeteaseResolveResult.NeedPluginFallback]
 */
internal class NativePluginUrlResolver(
    private val sandbox: NativePluginSandbox,
    private val cache: NativePluginResultCache = NativePluginResultCache(),
    private val pluginsProvider: (() -> List<PluginScriptSpec>)? = null,
    private val mediaUrlNormalizer: (String?) -> String? = {
        PluginUrlPolicy.normalizePluginMediaUrl(it, allowHttpUpgrade = false)
    },
    private val onLog: (String) -> Unit = {},
) : NativePluginFallbackResolver {
    /** 插件列表代次，插件增删/重载时递增以隔离旧缓存 */
    private val pluginRevision = AtomicInteger(1)

    @Volatile
    private var pluginsLoaded = false

    /**
     * 标记插件列表或设置已变化，清空结果缓存并触发下次解析按需重载
     */
    fun invalidatePlugins() {
        pluginRevision.incrementAndGet()
        pluginsLoaded = false
        cache.clear()
        sandbox.cancelActive()
    }

    /**
     * 取消当前在途的插件解析任务
     */
    override fun cancelAll() {
        sandbox.cancelActive()
    }

    /**
     * 释放插件缓存、卸载全部脚本并关闭沙箱运行时
     */
    fun release() {
        cache.clear()
        pluginsLoaded = false
        sandbox.close()
    }

    override fun resolve(
        stub: NativeTrackStub,
        config: NativeResolveConfig,
        fallbackReason: String,
    ): NeteaseResolveResult {
        if (!config.enabled) {
            return NeteaseResolveResult.NeedPluginFallback("config_disabled")
        }
        val target = resolveRoute(stub)
            ?: return NeteaseResolveResult.NeedPluginFallback("unsupported_platform_${stub.platform}")

        val quality = mapConfigLevelToPluginQuality(config.level)
        val cacheKey = "${pluginRevision.get()}:${target.cacheScope}:${target.songId}:$quality"
        when (val cached = cache.get(cacheKey)) {
            is NativePluginResultCache.Entry.Hit -> {
                return NeteaseResolveResult.Playable(url = cached.url, level = cached.quality)
            }
            is NativePluginResultCache.Entry.Miss -> {
                return NeteaseResolveResult.NeedPluginFallback("cached_${cached.reason}")
            }
            null -> Unit
        }

        ensurePluginsLoaded()
        val epoch = sandbox.currentEpoch()
        val candidates = collectCandidates(target)
        if (candidates.isEmpty()) {
            cache.putMiss(cacheKey, "no_plugin_for_${target.cacheScope}")
            return NeteaseResolveResult.NeedPluginFallback("no_plugin_for_${target.cacheScope}")
        }

        var sawTransient = false
        var lastReason = "plugin_no_result"
        for ((pluginId, sourceKey) in candidates) {
            if (epoch != sandbox.currentEpoch()) {
                return NeteaseResolveResult.TransientError("cancelled")
            }
            val musicInfo = buildMusicInfoJson(stub, sourceKey, target.songId, quality)
            val result = runBlocking {
                sandbox.invokeMusicUrl(
                    pluginId = pluginId,
                    source = sourceKey,
                    quality = quality,
                    musicInfo = musicInfo,
                    requestEpoch = epoch,
                )
            }
            when (result) {
                is PluginSandboxResult.Success -> {
                    val safeUrl = mediaUrlNormalizer(result.value.url)
                    if (safeUrl != null) {
                        cache.putHit(
                            key = cacheKey,
                            url = safeUrl,
                            quality = result.value.quality ?: quality,
                            remoteExpireAtMs = result.value.expireAtMs,
                        )
                        onLog("原生插件兜底命中 plugin=$pluginId source=$sourceKey trackId=${target.songId} reason=$fallbackReason")
                        return NeteaseResolveResult.Playable(
                            url = safeUrl,
                            expireAtMs = result.value.expireAtMs,
                            level = result.value.quality ?: quality,
                        )
                    }
                    lastReason = PluginSandboxFailureReason.URL_NOT_ALLOWED.code
                    onLog("原生插件返回不安全地址已拒绝 plugin=$pluginId source=$sourceKey")
                }
                is PluginSandboxResult.Failure -> {
                    if (result.reason == PluginSandboxFailureReason.CANCELLED) {
                        return NeteaseResolveResult.TransientError("cancelled")
                    }
                    if (result.reason == PluginSandboxFailureReason.NETWORK_ERROR) {
                        sawTransient = true
                    }
                    lastReason = result.reason.code
                    onLog("原生插件兜底失败 plugin=$pluginId source=$sourceKey reason=${result.reason.code} msg=${result.message}")
                }
            }
        }

        if (sawTransient) {
            return NeteaseResolveResult.TransientError("plugin_network_error")
        }
        cache.putMiss(cacheKey, lastReason)
        return NeteaseResolveResult.NeedPluginFallback(lastReason)
    }

    /** 懒加载已启用插件，避免服务空闲时常驻 QuickJS 内存 */
    private fun ensurePluginsLoaded() {
        if (pluginsLoaded && sandbox.listLoadedPlugins().isNotEmpty()) return
        val provider = pluginsProvider ?: return
        synchronized(this) {
            if (pluginsLoaded && sandbox.listLoadedPlugins().isNotEmpty()) return
            val specs = runCatching { provider() }.getOrDefault(emptyList())
            for (spec in specs) {
                val loadRes = sandbox.loadPluginBlocking(spec)
                if (loadRes is PluginSandboxResult.Failure) {
                    onLog("原生插件加载失败 id=${spec.pluginId} reason=${loadRes.reason.code} msg=${loadRes.message}")
                }
            }
            pluginsLoaded = true
        }
    }

    private fun collectCandidates(target: PluginRouteTarget): List<Pair<String, String>> {
        if (target.explicitPluginId != null) {
            val sourceKey = target.sourceKeys.firstOrNull() ?: return emptyList()
            return listOf(target.explicitPluginId to sourceKey)
        }
        val out = ArrayList<Pair<String, String>>()
        val seen = HashSet<String>()
        for (sourceKey in target.sourceKeys) {
            for (pluginId in sandbox.findPluginIdsFor(sourceKey, "musicUrl")) {
                val key = "$pluginId:$sourceKey"
                if (seen.add(key)) out.add(pluginId to sourceKey)
            }
        }
        return out
    }

    private data class PluginRouteTarget(
        val cacheScope: String,
        val sourceKeys: List<String>,
        val songId: String,
        val explicitPluginId: String? = null,
    )

    private fun resolveRoute(stub: NativeTrackStub): PluginRouteTarget? {
        val rawPlatform = stub.platform.trim().lowercase()
        val rawTrackId = stub.trackId.trim()
        if (rawTrackId.isEmpty()) return null

        if (rawPlatform == "plugin" || rawTrackId.startsWith("plugin:")) {
            val parts = rawTrackId.split(":")
            if (parts.size >= 4 && parts[0] == "plugin") {
                val pluginId = parts[1]
                val sourceKey = parts[2]
                val innerId = parts.subList(3, parts.size).joinToString(":")
                val decodedId = runCatching { java.net.URLDecoder.decode(innerId, "UTF-8") }
                    .getOrDefault(innerId)
                return PluginRouteTarget(
                    cacheScope = "plugin:$pluginId:$sourceKey",
                    sourceKeys = listOf(sourceKey),
                    songId = decodedId,
                    explicitPluginId = pluginId,
                )
            }
            return null
        }

        val sourceKeys = PLATFORM_SOURCE_KEYS[rawPlatform] ?: return null
        return PluginRouteTarget(
            cacheScope = rawPlatform,
            sourceKeys = sourceKeys,
            songId = rawTrackId,
        )
    }

    private fun buildMusicInfoJson(
        stub: NativeTrackStub,
        sourceKey: String,
        songId: String,
        quality: String,
    ): JSONObject {
        val lxQuality = when (quality) {
            "lq" -> "128k"
            "sq" -> "192k"
            "hq" -> "320k"
            "lossless" -> "flac"
            "hi-res" -> "flac24bit"
            else -> "320k"
        }
        val isKugou = sourceKey == "kg" || sourceKey == "kugou"
        val isQQ = sourceKey == "tx" || sourceKey == "qq"
        val isKuwo = sourceKey == "kw" || sourceKey == "kuwo"
        val hash = if (isKugou && KUGOU_HASH_REGEX.matches(songId)) songId else ""
        val interval = formatInterval(stub.durationMs)
        val meta = JSONObject()
            .put("songId", songId)
            .put("albumName", stub.album)
            .put("picUrl", stub.coverUrl ?: JSONObject.NULL)
        if (hash.isNotEmpty()) meta.put("hash", hash)
        if (isQQ) meta.put("strMediaMid", songId)
        if (isKuwo) {
            val rid = songId.removePrefix("MUSIC_")
            meta.put("rid", rid)
            meta.put("musicrid", "MUSIC_$rid")
        }

        val info = JSONObject()
            .put("id", songId)
            .put("songmid", if (hash.isNotEmpty()) hash else songId)
            .put("songId", songId)
            .put("name", stub.title)
            .put("singer", stub.artist)
            .put("source", sourceKey)
            .put("albumName", stub.album)
            .put("interval", interval ?: JSONObject.NULL)
            .put("img", stub.coverUrl ?: JSONObject.NULL)
            .put("types", JSONArray().put(lxQuality))
            .put("meta", meta)
        if (hash.isNotEmpty()) {
            info.put("hash", hash)
            info.put("_types", JSONObject().put(lxQuality, JSONObject().put("size", 0).put("hash", hash)))
        }
        if (isQQ) {
            info.put("strMediaMid", songId)
            info.put("mediaMid", songId)
            info.put("mid", songId)
        }
        if (isKuwo) {
            val rid = songId.removePrefix("MUSIC_")
            info.put("rid", rid)
            info.put("musicrid", "MUSIC_$rid")
        }
        return info
    }

    private fun formatInterval(durationMs: Long): String? {
        if (durationMs <= 0L) return null
        val totalSec = ((durationMs + 500L) / 1000L).coerceAtLeast(1L)
        val min = totalSec / 60L
        val sec = totalSec % 60L
        return "%02d:%02d".format(min, sec)
    }

    companion object {
        private val KUGOU_HASH_REGEX = Regex("^[0-9a-fA-F]{32}$")

        /** 与 `src/platform/android/online/plugin/types.ts` 对齐的平台 → 音源键映射 */
        internal val PLATFORM_SOURCE_KEYS: Map<String, List<String>> = mapOf(
            "netease" to listOf("wy", "netease"),
            "qqmusic" to listOf("qq", "tx"),
            "qq" to listOf("qq", "tx"),
            "tx" to listOf("tx", "qq"),
            "kugou" to listOf("kugou", "kg"),
            "kg" to listOf("kg", "kugou"),
            "kuwo" to listOf("kuwo", "kw"),
            "kw" to listOf("kw", "kuwo"),
            "migu" to listOf("migu", "mg"),
            "mg" to listOf("mg", "migu"),
        )

        /**
         * 判断平台是否支持通过原生插件沙箱解析
         */
        fun isPluginCapablePlatform(platform: String): Boolean {
            val normalized = platform.trim().lowercase()
            return normalized == "plugin" ||
                normalized.startsWith("plugin:") ||
                PLATFORM_SOURCE_KEYS.containsKey(normalized)
        }

        /**
         * 将网易云 eapi `level` 字符串归一化为插件音质档位
         */
        fun mapConfigLevelToPluginQuality(level: String): String = when (level.trim().lowercase()) {
            "standard", "lq" -> "lq"
            "higher", "sq" -> "sq"
            "exhigh", "hq" -> "hq"
            "lossless" -> "lossless"
            "hires", "hi-res", "sky", "vivid" -> "hi-res"
            else -> "hq"
        }
    }
}
