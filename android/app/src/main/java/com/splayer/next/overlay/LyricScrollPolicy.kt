package com.splayer.next.overlay

/**
 * 歌词滚动的纯计算策略
 *
 * 与 Android 视图解耦，供纵向连续跟滚、静止对齐与可视完整字形裁剪共用，便于 JVM 单测
 */
internal object LyricScrollPolicy {
    /**
     * 缓动进度，先快后慢
     * @param progress - 线性进度 0-1
     * @returns 缓动后的进度 0-1
     */
    fun easeOut(progress: Float): Float {
        val t = progress.coerceIn(0f, 1f)
        val remain = 1f - t
        return 1f - remain * remain
    }

    /**
     * 按缓动曲线插值滚动偏移
     *
     * 过渡期间不做字形对齐，偏移可以停在任意像素上，保证滚动连续
     * @param start - 起始偏移，px
     * @param target - 目标偏移，px
     * @param progress - 线性进度 0-1
     * @returns 当前偏移，px
     */
    fun interpolate(start: Float, target: Float, progress: Float): Float =
        start + (target - start) * easeOut(progress)

    /**
     * 对齐到不小于当前偏移的最小字形边界
     * @param offset - 期望偏移，px
     * @param boundaries - 递增的字形边界表，首项为 0
     * @returns 字形边界，px
     */
    fun snapUp(offset: Float, boundaries: FloatArray): Float {
        if (boundaries.isEmpty()) return 0f
        if (offset <= 0f) return boundaries[0]
        for (boundary in boundaries) if (boundary >= offset) return boundary
        return boundaries[boundaries.size - 1]
    }

    /**
     * 对齐到不大于当前偏移的最大字形边界
     * @param offset - 期望偏移，px
     * @param boundaries - 递增的字形边界表
     * @returns 字形边界，px
     */
    fun snapDown(offset: Float, boundaries: FloatArray): Float {
        if (boundaries.isEmpty()) return 0f
        var result = boundaries[0]
        for (boundary in boundaries) {
            if (boundary > offset) break
            result = boundary
        }
        return result
    }

    /**
     * 计算末尾仍能完整显示剩余字形的最大对齐偏移
     *
     * 直接取「总长减视口」再向上对齐，会越过该边界把末尾字形挤出视口；这里从字形边界里找
     * 最小的、能让剩余内容全部落在视口内的偏移
     * @param boundaries - 递增的字形边界表
     * @param viewport - 可视长度，px
     * @returns 最大对齐偏移，px
     */
    fun maxAlignedOffset(boundaries: FloatArray, viewport: Float): Float {
        if (boundaries.isEmpty() || viewport <= 0f) return 0f
        val total = boundaries[boundaries.size - 1]
        if (total <= viewport) return 0f
        return snapUp(total - viewport, boundaries)
    }

    /**
     * 计算播放中连续跟滚的偏移
     *
     * 已播放边缘越过视口触发点后，偏移按像素连续增长；末尾收敛到最大对齐偏移，
     * 保证滚到底时最后一个字完整可见
     * @param playedEdge - 已播放长度，px
     * @param viewport - 可视长度，px
     * @param triggerRatio - 触发滚动的视口比例 0-1
     * @param maxOffset - 最大对齐偏移，px
     * @returns 连续偏移，px
     */
    fun followOffset(
        playedEdge: Float,
        viewport: Float,
        triggerRatio: Float,
        maxOffset: Float,
    ): Float {
        if (viewport <= 0f || maxOffset <= 0f) return 0f
        val trigger = viewport * triggerRatio
        if (playedEdge <= trigger) return 0f
        return (playedEdge - trigger).coerceIn(0f, maxOffset)
    }

    /**
     * 计算横排超宽歌词的单向滚动偏移
     *
     * 行首先停留片刻，再匀速滚到行尾并停在末尾，直到换句时由视图清零；
     * 偏移只依赖当前行已播放时长，暂停、缓帧或拖动进度后都不会沿途往返弹回
     * @param elapsed - 当前行已播放的时长，毫秒
     * @param distance - 需要滚动的距离，px
     * @param speed - 滚动速度，px/s
     * @param startHoldMs - 行首停留时长，毫秒
     * @returns 自 0 到 distance 单调不减的横向偏移，px
     */
    fun marqueeOffset(
        elapsed: Long,
        distance: Float,
        speed: Float,
        startHoldMs: Long,
    ): Float {
        if (elapsed <= startHoldMs || distance <= 0f || speed <= 0f) return 0f
        val travelMs = maxOf(1L, (distance / speed * 1000f).toLong())
        val progress = ((elapsed - startHoldMs).toDouble() / travelMs).coerceIn(0.0, 1.0).toFloat()
        return distance * progress
    }

    /**
     * 静止时的可视字形窗口
     *
     * 上边界向下对齐到字形边界，下边界取视口内最后一个完整字形的末端；
     * 视口高度不是字高整数倍时，底部留白而不是露出半个字
     * @param boundaries - 递增的字形边界表
     * @param offset - 上边界偏移，px
     * @param viewport - 可视长度，px
     * @returns 上下都落在字形边界上的窗口
     */
    fun visibleGlyphWindow(boundaries: FloatArray, offset: Float, viewport: Float): GlyphWindow {
        val top = snapDown(offset, boundaries)
        if (viewport <= 0f) return GlyphWindow(top, top)
        val end = snapDown(top + viewport, boundaries)
        return GlyphWindow(top, end.coerceAtLeast(top))
    }

    /**
     * 静止时完整字形的可视窗口
     * @param start - 上边界，px
     * @param end - 下边界，px
     */
    data class GlyphWindow(val start: Float, val end: Float)
}
