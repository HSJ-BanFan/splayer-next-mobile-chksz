package com.splayer.next.plugins.quickjs

/**
 * 原生插件 URL 解析结果的有界 LRU + TTL 缓存
 *
 * 仅保存轻量的最终可播 URL 与过期时间戳，严禁缓存 `TrackDetail` 或大段歌词/二进制数据
 *
 * @param maxEntries - 最大缓存条数（LRU 淘汰）
 * @param positiveTtlMs - 成功结果默认生存期（毫秒）
 * @param negativeTtlMs - 负结果（无结果/不可播）缓存生存期（毫秒）
 * @param expireMarginMs - 若插件返回了远端过期时间，提前多久视为过期（毫秒）
 * @param clock - 当前时间源（毫秒），便于单测确定性推进时间
 */
internal class NativePluginResultCache(
    private val maxEntries: Int = DEFAULT_MAX_ENTRIES,
    private val positiveTtlMs: Long = DEFAULT_POSITIVE_TTL_MS,
    private val negativeTtlMs: Long = DEFAULT_NEGATIVE_TTL_MS,
    private val expireMarginMs: Long = DEFAULT_EXPIRE_MARGIN_MS,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    /** 缓存项，仅保留轻量元数据 */
    internal sealed interface Entry {
        val expireAtMs: Long

        data class Hit(
            val url: String,
            val quality: String?,
            override val expireAtMs: Long,
        ) : Entry

        data class Miss(
            val reason: String,
            override val expireAtMs: Long,
        ) : Entry
    }

    private val lock = Any()
    private val entries = object : LinkedHashMap<String, Entry>(maxEntries, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Entry>?): Boolean =
            size > maxEntries
    }

    /**
     * 按键读取未过期的缓存结果
     * @param key - 归一化缓存键（如 `pluginGen:platform:trackId:quality`）
     * @returns 命中项，未命中或已过期时返回 null
     */
    fun get(key: String): Entry? = synchronized(lock) {
        val entry = entries[key] ?: return null
        if (entry.expireAtMs <= clock()) {
            entries.remove(key)
            return null
        }
        return entry
    }

    /**
     * 写入成功解析结果
     * @param key - 缓存键
     * @param url - 已通过公网 HTTPS 校验的直链
     * @param quality - 音质标识
     * @param remoteExpireAtMs - 可选远端过期时间戳（毫秒）
     */
    fun putHit(key: String, url: String, quality: String?, remoteExpireAtMs: Long? = null) {
        val now = clock()
        val defaultUntil = now + positiveTtlMs
        val expireAt = if (remoteExpireAtMs != null && remoteExpireAtMs > 0L) {
            minOf(defaultUntil, remoteExpireAtMs - expireMarginMs)
        } else {
            defaultUntil
        }
        if (expireAt <= now) return
        synchronized(lock) {
            entries[key] = Entry.Hit(url = url, quality = quality, expireAtMs = expireAt)
        }
    }

    /**
     * 写入负缓存结果，避免后台补窗反复请求同一不可播曲目
     * @param key - 缓存键
     * @param reason - 失败或跳过原因
     */
    fun putMiss(key: String, reason: String) {
        val expireAt = clock() + negativeTtlMs
        synchronized(lock) {
            entries[key] = Entry.Miss(reason = reason, expireAtMs = expireAt)
        }
    }

    /** 当前有效及未清理的条目数（用于单测断言容量上限） */
    fun size(): Int = synchronized(lock) { entries.size }

    /** 清空全部缓存（插件重装/启停/服务销毁时调用） */
    fun clear() = synchronized(lock) {
        entries.clear()
    }

    companion object {
        const val DEFAULT_MAX_ENTRIES = 128
        const val DEFAULT_POSITIVE_TTL_MS = 5L * 60L * 1000L
        const val DEFAULT_NEGATIVE_TTL_MS = 60L * 1000L
        const val DEFAULT_EXPIRE_MARGIN_MS = 30L * 1000L
    }
}
