package com.splayer.next.plugins

/** 预置播放窗口的更新动作 */
internal enum class NextWindowAction {
    /** 队列已是目标环，保持现有媒体项不动 */
    KEEP,
    /** 现有尾部是目标前缀，仅追加缺少项并裁剪已播项 */
    APPEND,
    /** 重建整个尾部窗口 */
    REPLACE,
}

/**
 * 预置窗口更新计划
 * @param action - 应执行的更新动作
 * @param appendCount - APPEND 时需要追加的曲目数
 * @param prunePlayed - 是否应在更新时移除当前曲之前的已播项
 */
internal data class NextWindowPlan(
    val action: NextWindowAction,
    val appendCount: Int = 0,
    val prunePlayed: Boolean = false,
)

/**
 * 判断已有尾部是否为目标窗口的前缀
 * @param existing - 队列里现有的尾部标识
 * @param desired - 目标窗口标识
 * @returns 只差后面几首时为 true
 */
internal fun isWindowPrefix(existing: List<String>, desired: List<String>): Boolean =
    existing.size <= desired.size && existing == desired.take(existing.size)

/**
 * 根据当前环与尾部决定预置窗口如何更新
 * @param tailIds - 当前曲之后的已有窗口
 * @param ringIds - 当前曲之后绕回队首的完整环
 * @param desiredIds - 渲染层给出的目标窗口
 * @param loopWindow - 目标窗口是否覆盖完整一轮
 * @returns 更新计划
 */
internal fun planNextWindow(
    tailIds: List<String>,
    ringIds: List<String>,
    desiredIds: List<String>,
    loopWindow: Boolean,
): NextWindowPlan = when {
    ringIds == desiredIds -> NextWindowPlan(NextWindowAction.KEEP)
    !loopWindow && isWindowPrefix(tailIds, desiredIds) -> NextWindowPlan(
        action = NextWindowAction.APPEND,
        appendCount = desiredIds.size - tailIds.size,
        prunePlayed = true,
    )
    else -> NextWindowPlan(NextWindowAction.REPLACE)
}
