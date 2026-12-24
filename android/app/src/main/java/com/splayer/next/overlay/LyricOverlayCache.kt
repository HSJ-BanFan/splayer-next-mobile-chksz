package com.splayer.next.overlay

/**
 * 浮窗缓存的单首歌词
 * @param lines - 已按时间排序的原生歌词行
 * @param title - 无歌词行时显示的曲名
 * @param artist - 无歌词行时显示的歌手
 */
internal data class CachedOverlayTimeline(
    val lines: List<OverlayLine>,
    val title: String,
    val artist: String,
)

/**
 * 浮窗歌词的有界缓存
 *
 * 后台切歌时渲染层可能已冻结，原生按媒体项归属键直接复用预取结果
 * @param maxEntries - 最多保留的曲目时间轴数量
 */
internal class LyricOverlayCache(private val maxEntries: Int = 24) {
    private val entries = LinkedHashMap<String, CachedOverlayTimeline>(16, 0.75f, true)

    /**
     * 缓存整首歌词，超出上限时淘汰最久未使用的一项
     * @param itemKey - 媒体项归属键
     * @param timeline - 原生歌词时间轴
     * @returns 是否写入成功
     */
    fun put(itemKey: String, timeline: CachedOverlayTimeline): Boolean {
        if (itemKey.isEmpty()) return false
        entries[itemKey] = timeline
        while (entries.size > maxEntries.coerceAtLeast(1)) {
            val oldest = entries.entries.iterator()
            oldest.next()
            oldest.remove()
        }
        return true
    }

    /**
     * 读取并刷新一项的最近使用顺序
     * @param itemKey - 媒体项归属键
     * @returns 缓存的时间轴，未命中时为 null
     */
    fun get(itemKey: String): CachedOverlayTimeline? = entries[itemKey]

    /**
     * 清空全部缓存
     */
    fun clear() {
        entries.clear()
    }

    /**
     * 当前缓存的曲目数量
     * @returns 缓存条目数
     */
    fun size(): Int = entries.size
}
