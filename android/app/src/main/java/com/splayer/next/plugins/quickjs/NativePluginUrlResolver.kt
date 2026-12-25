package com.splayer.next.plugins.quickjs

import com.splayer.next.plugins.NativePluginFallbackResolver
import com.splayer.next.plugins.NativeLyricParser
import com.splayer.next.plugins.NativeLyricPayload
import com.splayer.next.plugins.NativeResolveConfig
import com.splayer.next.plugins.NativeTrackStub
import com.splayer.next.plugins.NeteaseResolveResult
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger

/** 原生插件歌词解析结果 */
internal sealed interface NativePluginLyricOutcome {
    /**
     * 拿到插件返回并归一化的歌词载荷
     * @param payload - 主歌词与译文原文
     */
    data class Success(val payload: NativeLyricPayload) : NativePluginLyricOutcome

    /**
     * 插件不可用或无结果
     * @param reason - 结构化原因
     */
    data class NeedPluginFallback(val reason: String) : NativePluginLyricOutcome

    /**
     * 瞬时网络或插件超时错误
     * @param message - 错误描述
     */
    data class TransientError(val message: String) : NativePluginLyricOutcome

    /**
     * 任务已取消或代次过期
     * @param reason - 取消原因
     */
    data class Cancelled(val reason: String) : NativePluginLyricOutcome
}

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

    private val reloadLock = Any()

    /**
     * 标记插件列表或设置已变化，非阻塞清空结果缓存、取消在途调用并安排后台卸载全部旧会话
     */
    fun invalidatePlugins() {
        pluginRevision.incrementAndGet()
        pluginsLoaded = false
        cache.clear()
        sandbox.cancelActive()
        sandbox.scheduleUnloadAll()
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
        var transientReason = "plugin_network_error"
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
                    when (result.reason) {
                        PluginSandboxFailureReason.CANCELLED -> {
                            return NeteaseResolveResult.TransientError("cancelled")
                        }
                        PluginSandboxFailureReason.TIMEOUT -> {
                            // 同步中断后会卸载插件会话，重置加载标记以便下次解析自动重载
                            pluginsLoaded = false
                            sawTransient = true
                            transientReason = "plugin_timeout"
                        }
                        PluginSandboxFailureReason.MEMORY_LIMIT -> {
                            // 内存超限后会卸载插件会话，重置加载标记以便后续正常曲目自动重载
                            pluginsLoaded = false
                        }
                        PluginSandboxFailureReason.NETWORK_ERROR -> {
                            sawTransient = true
                            transientReason = "plugin_network_error"
                        }
                        else -> Unit
                    }
                    lastReason = result.reason.code
                    onLog("原生插件兜底失败 plugin=$pluginId source=$sourceKey reason=${result.reason.code} msg=${result.message}")
                }
            }
        }

        if (sawTransient) {
            return NeteaseResolveResult.TransientError(transientReason)
        }
        cache.putMiss(cacheKey, lastReason)
        return NeteaseResolveResult.NeedPluginFallback(lastReason)
    }

    /**
     * 通过插件沙箱 `musicLyric` 动作解析歌词
     *
     * 复用与取址一致的平台路由、插件加载与 `musicInfo` 构造逻辑，走匿名网络与沙箱预算约束；
     * 优先使用 `awlyric` 逐字歌词，回退 `lyric`，并用 `tlyric` 作为译文
     * @param stub - 目标曲目存根
     * @param config - 原生配置（含总开关与歌单音质上下文）
     * @returns 插件歌词解析结果
     */
    fun resolveLyric(
        stub: NativeTrackStub,
        config: NativeResolveConfig,
    ): NativePluginLyricOutcome {
        if (!config.enabled) {
            return NativePluginLyricOutcome.NeedPluginFallback("config_disabled")
        }
        val target = resolveRoute(stub)
            ?: return NativePluginLyricOutcome.NeedPluginFallback("unsupported_platform_${stub.platform}")

        ensurePluginsLoaded()
        val epoch = sandbox.currentEpoch()
        val candidates = collectCandidates(target, "musicLyric")
        if (candidates.isEmpty()) {
            return NativePluginLyricOutcome.NeedPluginFallback("no_plugin_for_${target.cacheScope}")
        }

        val quality = mapConfigLevelToPluginQuality(config.level)
        var sawTransient = false
        var transientReason = "plugin_network_error"
        var lastReason = "plugin_no_result"
        for ((pluginId, sourceKey) in candidates) {
            if (epoch != sandbox.currentEpoch()) {
                return NativePluginLyricOutcome.Cancelled("cancelled")
            }
            val musicInfo = buildMusicInfoJson(stub, sourceKey, target.songId, quality)
            val result = runBlocking {
                sandbox.invokeMusicLyric(
                    pluginId = pluginId,
                    source = sourceKey,
                    musicInfo = musicInfo,
                    requestEpoch = epoch,
                )
            }
            when (result) {
                is PluginSandboxResult.Success -> {
                    val value = result.value
                    val awLyric = value.awlyric?.trim().orEmpty()
                    val lyric = value.lyric.trim()
                    val content = awLyric.ifEmpty { lyric }
                    if (content.isEmpty()) {
                        lastReason = PluginSandboxFailureReason.NO_RESULT.code
                        continue
                    }
                    val translation = value.tlyric?.trim()?.takeIf { it.isNotEmpty() }
                    val fallback = if (awLyric.isNotEmpty() && lyric.isNotEmpty() && lyric != awLyric) {
                        lyric
                    } else {
                        null
                    }
                    onLog("原生插件歌词命中 plugin=$pluginId source=$sourceKey trackId=${target.songId}")
                    return NativePluginLyricOutcome.Success(
                        NativeLyricPayload(
                            content = content,
                            format = NativeLyricParser.detectLyricFormat(content),
                            translation = translation,
                            fallbackContent = fallback,
                            fallbackTranslation = translation,
                        ),
                    )
                }
                is PluginSandboxResult.Failure -> {
                    when (result.reason) {
                        PluginSandboxFailureReason.CANCELLED -> {
                            return NativePluginLyricOutcome.Cancelled("cancelled")
                        }
                        PluginSandboxFailureReason.TIMEOUT -> {
                            pluginsLoaded = false
                            sawTransient = true
                            transientReason = "plugin_timeout"
                        }
                        PluginSandboxFailureReason.MEMORY_LIMIT -> {
                            pluginsLoaded = false
                        }
                        PluginSandboxFailureReason.NETWORK_ERROR -> {
                            sawTransient = true
                            transientReason = "plugin_network_error"
                        }
                        else -> Unit
                    }
                    lastReason = result.reason.code
                    onLog(
                        "原生插件歌词解析失败 plugin=$pluginId source=$sourceKey " +
                            "reason=${result.reason.code} msg=${result.message}",
                    )
                }
            }
        }
        return if (sawTransient) {
            NativePluginLyricOutcome.TransientError(transientReason)
        } else {
            NativePluginLyricOutcome.NeedPluginFallback(lastReason)
        }
    }

    /** 懒加载已启用插件，避免服务空闲时常驻 QuickJS 内存；重载前先清空旧会话防止已禁用/删除插件残留 */
    private fun ensurePluginsLoaded() {
        if (pluginsLoaded) return
        val provider = pluginsProvider ?: return
        synchronized(reloadLock) {
            if (pluginsLoaded) return
            val targetRevision = pluginRevision.get()
            sandbox.unloadAll()
            val specs = runCatching { provider() }.getOrDefault(emptyList())
            for (spec in specs) {
                if (targetRevision != pluginRevision.get()) break
                val loadRes = sandbox.loadPluginBlocking(spec)
                if (loadRes is PluginSandboxResult.Failure) {
                    onLog("原生插件加载失败 id=${spec.pluginId} reason=${loadRes.reason.code} msg=${loadRes.message}")
                }
            }
            if (targetRevision == pluginRevision.get()) {
                pluginsLoaded = true
            } else {
                sandbox.unloadAll()
            }
        }
    }

    private fun collectCandidates(
        target: PluginRouteTarget,
        action: String = "musicUrl",
    ): List<Pair<String, String>> {
        if (target.explicitPluginId != null) {
            val sourceKey = target.sourceKeys.firstOrNull() ?: return emptyList()
            return listOf(target.explicitPluginId to sourceKey)
        }
        val out = ArrayList<Pair<String, String>>()
        val seen = HashSet<String>()
        for (sourceKey in target.sourceKeys) {
            for (pluginId in sandbox.findPluginIdsFor(sourceKey, action)) {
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
        val pluginInfo = stub.pluginInfo

        if (pluginInfo != null && (rawPlatform == "plugin" || rawPlatform.startsWith("plugin:"))) {
            val decodedInner = unwrapPluginTrackId(rawTrackId)
            val seed = parseSeedMusicInfo(stub)
            val songId = firstNonBlank(
                decodedInner.takeIf { it != rawTrackId || !rawTrackId.startsWith("plugin:") },
                textOf(seed?.opt("songmid")),
                textOf(seed?.opt("id")),
                decodedInner,
            )
            if (songId.isEmpty()) return null
            val pluginId = decodeSegment(pluginInfo.pluginId)
            val sourceKey = decodeSegment(pluginInfo.source)
            return PluginRouteTarget(
                cacheScope = "plugin:$pluginId:$sourceKey",
                sourceKeys = listOf(sourceKey),
                songId = songId,
                explicitPluginId = pluginId,
            )
        }

        if (rawTrackId.isEmpty()) return null

        if (rawPlatform == "plugin" || rawTrackId.startsWith("plugin:")) {
            val parts = rawTrackId.split(":")
            if (parts.size >= 4 && parts[0] == "plugin") {
                val pluginId = decodeSegment(parts[1])
                val sourceKey = decodeSegment(parts[2])
                val innerId = decodeSegment(parts.subList(3, parts.size).joinToString(":"))
                if (pluginId.isEmpty() || sourceKey.isEmpty() || innerId.isEmpty()) return null
                return PluginRouteTarget(
                    cacheScope = "plugin:$pluginId:$sourceKey",
                    sourceKeys = listOf(sourceKey),
                    songId = innerId,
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

    /**
     * 按 `src/services/pluginMusicInfo.ts` 语义构造插件取址用 `musicInfo`
     * @param stub - 原生队列存根（含多平台 `trackMediaId`/`trackExtId`/`albumId` 与可选 `pluginInfo`）
     * @param sourceKey - 插件音源键
     * @param songId - 解包后的源内歌曲 ID
     * @param quality - 宿主音质档位
     * @returns 归一化后的 `musicInfo` JSON
     */
    internal fun buildMusicInfoJson(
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

        val seed = parseSeedMusicInfo(stub) ?: JSONObject()
        val seedMeta = seed.optJSONObject("meta") ?: JSONObject()

        val normalizedSource = sourceKey.trim().lowercase()
        val isQQ = normalizedSource == "tx" || normalizedSource == "qq" || normalizedSource == "qqmusic"
        val isKugou = normalizedSource == "kg" || normalizedSource == "kugou"
        val isKuwo = normalizedSource == "kw" || normalizedSource == "kuwo"
        val isMigu = normalizedSource == "mg" || normalizedSource == "migu"

        val id = firstNonBlank(unwrapPluginTrackId(songId), textOf(seed.opt("id")), textOf(seed.opt("songmid")))
        val albumId = firstNonBlank(textOf(seed.opt("albumId")), textOf(seedMeta.opt("albumId")), stub.albumId)
        val albumName = firstNonBlank(textOf(seed.opt("albumName")), textOf(seedMeta.opt("albumName")), stub.album)
        val interval = formatInterval(stub.durationMs) ?: textOf(seed.opt("interval")).ifEmpty { null }
        val img = firstNonBlank(stub.coverUrl, textOf(seed.opt("img")), textOf(seedMeta.opt("picUrl"))).ifEmpty { null }
        val name = firstNonBlank(textOf(seed.opt("name")), textOf(seed.opt("title")), stub.title)
        val singer = firstNonBlank(textOf(seed.opt("singer")), textOf(seed.opt("artist")), stub.artist)

        val hash = firstNonBlank(
            textOf(seed.opt("hash")),
            textOf(seedMeta.opt("hash")),
            if (isKugou && KUGOU_HASH_REGEX.matches(id)) id else "",
            if (isKugou && !stub.trackMediaId.isNullOrBlank() && KUGOU_HASH_REGEX.matches(stub.trackMediaId)) stub.trackMediaId else "",
        )
        val strMediaMid = firstNonBlank(
            textOf(seed.opt("strMediaMid")),
            textOf(seed.opt("mediaMid")),
            textOf(seedMeta.opt("strMediaMid")),
            if (isQQ) stub.trackMediaId else "",
            if (isQQ) id else "",
        )
        val mid = firstNonBlank(
            textOf(seed.opt("mid")),
            if (isQQ) id else "",
        )
        val albumMid = firstNonBlank(
            textOf(seed.opt("albumMid")),
            textOf(seedMeta.opt("albumMid")),
            if (isQQ) albumId else "",
        )
        val albumAudioId = firstNonBlank(
            textOf(seed.opt("albumAudioId")),
            textOf(seed.opt("album_audio_id")),
            if (isKugou) stub.trackExtId else "",
        )
        val copyrightId = firstNonBlank(
            textOf(seed.opt("copyrightId")),
            textOf(seed.opt("copyright_id")),
            textOf(seed.opt("contentId")),
            if (isMigu) stub.trackExtId else "",
        )
        val rid = firstNonBlank(
            kwRidOf(textOf(seed.opt("rid"))),
            kwRidOf(textOf(seed.opt("musicrid"))),
            if (isKuwo) kwRidOf(firstNonBlank(textOf(seed.opt("songId")), stub.trackExtId, id)) else "",
        )
        val musicrid = firstNonBlank(
            textOf(seed.opt("musicrid")),
            kwMusicRidOf(textOf(seed.opt("rid"))),
            if (isKuwo) kwMusicRidOf(rid) else "",
        )
        val resolvedSongId = firstNonBlank(
            textOf(seed.opt("songId")),
            textOf(seedMeta.opt("songId")),
            stub.trackExtId,
            id,
        )
        val songmid = firstNonBlank(
            textOf(seed.opt("songmid")),
            if (isKugou && hash.isNotEmpty()) hash else "",
            id,
        )

        val meta = JSONObject(seedMeta.toString())
            .put("songId", resolvedSongId)
            .put("albumId", albumId)
            .put("albumName", albumName)
            .put("picUrl", img ?: JSONObject.NULL)

        val identifiers = linkedMapOf(
            "songmid" to songmid,
            "songId" to resolvedSongId,
            "hash" to hash,
            "strMediaMid" to strMediaMid,
            "mediaMid" to strMediaMid,
            "mid" to mid,
            "albumMid" to albumMid,
            "albumAudioId" to albumAudioId,
            "copyrightId" to copyrightId,
            "rid" to rid,
            "musicrid" to musicrid,
        )
        for ((key, value) in identifiers) {
            if (value.isNotEmpty()) meta.put(key, value)
        }

        val info = JSONObject(seed.toString())
            .put("id", firstNonBlank(textOf(seed.opt("id")), songmid, id))
            .put("songmid", songmid)
            .put("songId", resolvedSongId)
            .put("name", name)
            .put("singer", singer)
            .put("source", sourceKey)
            .put("albumId", albumId)
            .put("albumName", albumName)
            .put("interval", interval ?: JSONObject.NULL)
            .put("img", img ?: JSONObject.NULL)
            .put("types", JSONArray().put(lxQuality))
            .put("meta", meta)
        for ((key, value) in identifiers) {
            if (value.isNotEmpty()) info.put(key, value)
        }

        val streamKey = firstNonBlank(hash, strMediaMid, musicrid)
        if (streamKey.isNotEmpty()) {
            info.put(
                "_types",
                JSONObject().put(lxQuality, JSONObject().put("size", 0).put("hash", streamKey)),
            )
        } else if (!info.has("_types")) {
            info.put("_types", JSONObject())
        }
        return info
    }

    /** 展开 `pluginInfo.musicInfo` 与其 `extra` 字段（顶层优先），对齐 `flattenPluginOrigin` */
    private fun parseSeedMusicInfo(stub: NativeTrackStub): JSONObject? {
        val rawJson = stub.pluginInfo?.musicInfoJson ?: return null
        val origin = runCatching { JSONObject(rawJson) }.getOrNull() ?: return null
        val merged = JSONObject()
        val extra = origin.optJSONObject("extra")
        if (extra != null) {
            val keys = extra.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                merged.put(key, extra.opt(key))
            }
        }
        val keys = origin.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (key == "extra") continue
            merged.put(key, origin.opt(key))
        }
        return merged
    }

    private fun unwrapPluginTrackId(value: String): String {
        if (!value.startsWith("plugin:")) return value
        val segments = value.split(":")
        if (segments.size < 4) return value
        return decodeSegment(segments.subList(3, segments.size).joinToString(":")).ifEmpty { value }
    }

    private fun decodeSegment(value: String): String =
        runCatching { java.net.URLDecoder.decode(value, "UTF-8") }.getOrDefault(value)

    private fun kwRidOf(value: String): String =
        value.trim().replace(Regex("^MUSIC_", RegexOption.IGNORE_CASE), "")

    private fun kwMusicRidOf(value: String): String {
        val rid = kwRidOf(value)
        return if (rid.isNotEmpty()) "MUSIC_$rid" else ""
    }

    private fun textOf(value: Any?): String = when (value) {
        null, JSONObject.NULL -> ""
        is String -> value.trim()
        is Number -> value.toString().trim()
        else -> ""
    }

    private fun firstNonBlank(vararg values: String?): String {
        for (value in values) {
            val trimmed = value?.trim().orEmpty()
            if (trimmed.isNotEmpty()) return trimmed
        }
        return ""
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
