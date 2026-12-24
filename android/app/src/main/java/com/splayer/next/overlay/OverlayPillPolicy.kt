package com.splayer.next.overlay

/**
 * 底部胶囊提示的纯布局策略
 */
internal object OverlayPillPolicy {
    /** 胶囊含内边距的最大宽度占当前方向屏幕宽度的比例 */
    const val MAX_WIDTH_RATIO = 0.90f

    /** 文案超出时追加的省略号 */
    const val ELLIPSIS = "..."

    /**
     * 计算胶囊最大可见宽度（含左右内边距）
     * @param screenWidthPx - 当前方向的屏幕宽度，px
     * @returns 最大宽度，px，向下取整确保不超宽
     */
    fun maxWidthPx(screenWidthPx: Int): Int {
        if (screenWidthPx <= 0) return 0
        return (screenWidthPx * MAX_WIDTH_RATIO).toInt()
    }

    /**
     * 单行文案超出可用宽度时按码点截断并追加省略号
     *
     * 二分查找能放下的最长前缀，避免逐字测量整段文本；截断后去掉前缀末尾空白，
     * 结果仍满足宽度上限
     * @param text - 原始文案
     * @param maxTextWidthPx - 扣除左右内边距后的文本可用宽度，px
     * @param measureText - 文本宽度测量函数
     * @param ellipsis - 省略号
     * @returns 可完整放进可用宽度的文案
     */
    fun ellipsize(
        text: String,
        maxTextWidthPx: Float,
        measureText: (String) -> Float,
        ellipsis: String = ELLIPSIS,
    ): String {
        if (text.isEmpty()) return text
        if (maxTextWidthPx <= 0f) return ""
        if (measureText(text) <= maxTextWidthPx) return text
        if (measureText(ellipsis) > maxTextWidthPx) return ""
        val codePoints = text.codePointCount(0, text.length)
        var low = 0
        var high = codePoints
        var best = 0
        while (low <= high) {
            val mid = (low + high) ushr 1
            val end = text.offsetByCodePoints(0, mid)
            if (measureText(text.substring(0, end) + ellipsis) <= maxTextWidthPx) {
                best = mid
                low = mid + 1
            } else {
                high = mid - 1
            }
        }
        val prefix = text.substring(0, text.offsetByCodePoints(0, best)).trimEnd()
        return prefix + ellipsis
    }
}
