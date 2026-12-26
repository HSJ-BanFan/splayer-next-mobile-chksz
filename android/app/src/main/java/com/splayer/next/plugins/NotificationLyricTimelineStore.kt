package com.splayer.next.plugins

/** 通知栏时间轴来源：渲染层 */
internal const val LYRIC_TIMELINE_SOURCE_RENDERER = "renderer"

/** 通知栏时间轴来源：原生预取 */
internal const val LYRIC_TIMELINE_SOURCE_NATIVE = "native"

/** 通知栏内存时间轴默认容量，覆盖当前项与预置窗口并留少量余量 */
internal const val DEFAULT_MAX_LYRIC_TIMELINES = 24

/**
 * 原生侧保存的通知栏歌词偏好快照
 * @param enabled - 通知栏歌词开关
 * @param showTranslation - 是否优先展示翻译
 * @param offsetMs - 歌词偏移，毫秒
 * @param preferenceVersion - 渲染层解析偏好版本，单调递增
 */
internal data class NativeLyricPreferences(
    val enabled: Boolean = false,
    val showTranslation: Boolean = false,
    val offsetMs: Long = 0L,
    val preferenceVersion: Long = 0L,
)

/**
 * 通知栏时间轴存储与合并策略
 *
 * 渲染层与原生预取共用同一份有界时间轴表：渲染层始终可覆盖或升级原生结果，
 * 原生预取仅在当前项没有渲染层时间轴或渲染层结果基于更旧解析偏好时写入
 * @param maxEntries - 时间轴最大份数，超出时按插入顺序淘汰非保护项
 */
internal class NotificationLyricTimelineStore(
    private val maxEntries: Int = DEFAULT_MAX_LYRIC_TIMELINES,
) {
    private val timelines = LinkedHashMap<String, NotificationLyricTimeline>()

    /** 当前渲染层同步的歌词偏好，默认关闭 */
    var preferences: NativeLyricPreferences = NativeLyricPreferences()
        private set

    /**
     * 读取指定播放项的时间轴
     * @param itemKey - 播放项歌词归属键
     * @returns 时间轴，不存在时为 null
     */
    fun timeline(itemKey: String): NotificationLyricTimeline? = timelines[itemKey]

    /**
     * 判断指定播放项是否已有非空时间轴
     * @param itemKey - 播放项歌词归属键
     * @param preferenceVersion - 当前解析偏好版本，旧版本时间轴视为缺失
     * @returns 存在有效歌词行时为 true
     */
    fun hasTimeline(itemKey: String, preferenceVersion: Long = 0L): Boolean {
        val timeline = timelines[itemKey] ?: return false
        return timeline.marks.isNotEmpty() && timeline.preferenceVersion >= preferenceVersion
    }

    /** 读取当前所有归属键的快照 */
    fun keys(): Set<String> = timelines.keys.toSet()

    /** 清空全部时间轴 */
    fun clear() {
        timelines.clear()
    }

    /**
     * 移除指定播放项的时间轴
     * @param itemKey - 播放项歌词归属键
     */
    fun remove(itemKey: String) {
        timelines.remove(itemKey)
    }

    /**
     * 只保留给定归属键的时间轴
     * @param keep - 需要保留的归属键集合
     */
    fun retainKeys(keep: Set<String>) {
        timelines.keys.retainAll(keep)
    }

    /**
     * 按容量淘汰最早写入的非保护项
     * @param protectedKeys - 不允许淘汰的当前项与根项归属键
     */
    fun trim(protectedKeys: Set<String>) {
        if (timelines.size <= maxEntries) return
        val iterator = timelines.keys.iterator()
        while (timelines.size > maxEntries && iterator.hasNext()) {
            val key = iterator.next()
            if (key in protectedKeys) continue
            iterator.remove()
        }
    }

    /**
     * 合并一份渲染层或原生预取时间轴
     *
     * 渲染层载荷始终更新偏好快照；`preferenceOnly` 只同步偏好不触碰时间轴。
     * 渲染层非空时间轴覆盖原生结果；原生预取仅在解析偏好不旧于现有渲染层时间轴时写入，
     * 且绝不写入空时间轴
     * @param itemKey - 播放项歌词归属键
     * @param marks - 时间轴歌词行
     * @param offsetMs - 歌词偏移，毫秒
     * @param asTitle - 通知栏歌词开关
     * @param showTranslation - 是否优先展示翻译
     * @param source - 时间轴来源（renderer / native）
     * @param version - 时间轴版本
     * @param preferenceVersion - 解析偏好版本
     * @param preferenceOnly - 是否仅同步偏好
     * @param isKnownKey - 判断归属键是否仍在当前播放计划内的校验函数
     * @param protectedKeys - 容量淘汰时保护当前项与根项的归属键集合
     * @returns 是否接受并更新了状态
     */
    fun update(
        itemKey: String,
        marks: List<NotificationLyricMark>,
        offsetMs: Long,
        asTitle: Boolean,
        showTranslation: Boolean,
        source: String = LYRIC_TIMELINE_SOURCE_RENDERER,
        version: Long = 0L,
        preferenceVersion: Long = 0L,
        preferenceOnly: Boolean = false,
        isKnownKey: (String) -> Boolean,
        protectedKeys: Set<String> = emptySet(),
    ): Boolean {
        val normalizedSource =
            if (source == LYRIC_TIMELINE_SOURCE_NATIVE) LYRIC_TIMELINE_SOURCE_NATIVE
            else LYRIC_TIMELINE_SOURCE_RENDERER
        if (normalizedSource == LYRIC_TIMELINE_SOURCE_RENDERER) {
            preferences = NativeLyricPreferences(
                enabled = asTitle,
                showTranslation = showTranslation,
                offsetMs = offsetMs,
                preferenceVersion = preferenceVersion,
            )
        }
        if (!asTitle) {
            timelines.clear()
            return true
        }
        if (preferenceOnly) return true
        if (itemKey.isEmpty()) return false

        if (normalizedSource == LYRIC_TIMELINE_SOURCE_NATIVE) {
            if (marks.isEmpty() || !preferences.enabled) return false
            if (preferenceVersion != preferences.preferenceVersion) return false
            if (!isKnownKey(itemKey)) return false
            val existing = timelines[itemKey]
            if (existing != null) {
                if (existing.source == LYRIC_TIMELINE_SOURCE_RENDERER &&
                    existing.preferenceVersion >= preferenceVersion
                ) {
                    return false
                }
                if (existing.source == LYRIC_TIMELINE_SOURCE_NATIVE && existing.version > version) {
                    return false
                }
            }
            timelines[itemKey] = NotificationLyricTimeline(
                marks = marks.toList(),
                offsetMs = preferences.offsetMs,
                showTranslation = preferences.showTranslation,
                source = LYRIC_TIMELINE_SOURCE_NATIVE,
                version = version,
                preferenceVersion = preferenceVersion,
            )
            trim(protectedKeys)
            return true
        }

        if (!isKnownKey(itemKey)) return false
        val existing = timelines[itemKey]
        if (marks.isEmpty()) {
            if (existing == null) return false
            if (existing.source == LYRIC_TIMELINE_SOURCE_NATIVE &&
                existing.preferenceVersion == preferenceVersion
            ) {
                timelines[itemKey] = existing.copy(
                    offsetMs = offsetMs,
                    showTranslation = showTranslation,
                    version = maxOf(existing.version, version),
                )
                return true
            }
            timelines.remove(itemKey)
            return true
        }
        if (existing != null &&
            existing.source == LYRIC_TIMELINE_SOURCE_RENDERER &&
            version > 0L &&
            existing.version > version
        ) {
            return false
        }
        timelines[itemKey] = NotificationLyricTimeline(
            marks = marks.toList(),
            offsetMs = offsetMs,
            showTranslation = showTranslation,
            source = LYRIC_TIMELINE_SOURCE_RENDERER,
            version = version,
            preferenceVersion = preferenceVersion,
        )
        trim(protectedKeys)
        return true
    }
}
