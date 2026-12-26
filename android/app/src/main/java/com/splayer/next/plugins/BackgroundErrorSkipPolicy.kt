package com.splayer.next.plugins

/** 后台播放出错后等待渲染层接管的宽限时间，超时未接管才由原生兜底跳下一首 */
internal const val BACKGROUND_ERROR_SKIP_DELAY_MS = 4_500L

/** 连续后台自动跳过上限，防止上游故障时一路空转跳过整个队列 */
internal const val MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS = 3

/** 后台自动跳过只处理起播阶段的错误，超过该播放位置的非 HTTP 错误视为播放中途断流并保留断点续播 */
internal const val BACKGROUND_ERROR_STARTUP_POSITION_MAX_MS = 1_000L

/** 后台播放出错后原生自动跳过的判定结果 */
internal sealed interface BackgroundErrorSkipDecision {
    /**
     * 跳到指定的下一首媒体项
     * @param nextIndex - 目标媒体项下标
     */
    data class SkipToIndex(val nextIndex: Int) : BackgroundErrorSkipDecision

    /**
     * 不自动跳过
     * @param reason - 阻止跳过的原因，便于日志排查与单测断言
     */
    data class NoSkip(val reason: BackgroundErrorSkipBlockReason) : BackgroundErrorSkipDecision
}

/** 后台播放出错后阻止原生自动跳过的原因 */
internal enum class BackgroundErrorSkipBlockReason {
    /** 应用在前台，错误仍由渲染层处理 */
    FOREGROUND,

    /** 用户已暂停或停止，不应继续切歌 */
    NOT_PLAYING,

    /** 音频焦点或旁路中断暂停期间不切歌，避免原生兜底抢回正在被通话或视频占用的焦点 */
    FOCUS_PAUSED,

    /** 播放器已脱离 IDLE，说明渲染层已接管加载或播放 */
    NOT_IDLE,

    /** 缺少当前曲目令牌 */
    MISSING_TOKEN,

    /** 曲目令牌与出错时不一致，渲染层已发起新的载入 */
    TOKEN_MISMATCH,

    /** 没有未恢复的错误记录 */
    NO_ERROR,

    /** 单曲循环期间不离开当前曲目 */
    REPEAT_ONE,

    /** 后面没有预置的可前进曲目 */
    NO_NEXT_ITEM,

    /** 连续后台自动跳过达到上限 */
    SKIP_LIMIT_REACHED,

    /** 当前断网且下一首仍是远程地址，保留断网恢复续播 */
    OFFLINE_REMOTE_NEXT,

    /** 播放中途断流且不是显式 HTTP 错误，保留原生断点续播 */
    MID_TRACK_NETWORK_ERROR,
}

/** 仅承认本机回环宿主上的 Capacitor 本地代理前缀，避免公网 URL 伪造本地地址 */
private val CAPACITOR_LOCAL_URI_REGEX =
    Regex("^(?:https?|capacitor)://(?:localhost|127\\.0\\.0\\.1)(?::\\d+)?/_capacitor_(?:file|content)_/.*$", RegexOption.IGNORE_CASE)

private val CAPACITOR_LOCAL_FILE_REGEX =
    Regex("^(?:https?|capacitor)://(?:localhost|127\\.0\\.0\\.1)(?::\\d+)?/_capacitor_file_(/.*)$", RegexOption.IGNORE_CASE)

private val CAPACITOR_LOCAL_CONTENT_REGEX =
    Regex("^(?:https?|capacitor)://(?:localhost|127\\.0\\.0\\.1)(?::\\d+)?/_capacitor_content_(/.*)$", RegexOption.IGNORE_CASE)

/**
 * 解析 Capacitor 本地文件代理地址中的 POSIX 绝对路径
 * @param raw - 渲染层传入的原始地址
 * @returns 以 `/` 开头的本机绝对路径，不匹配时为 null
 */
internal fun extractCapacitorLocalFilePath(raw: String?): String? {
    val trimmed = raw?.trim() ?: return null
    return CAPACITOR_LOCAL_FILE_REGEX.matchEntire(trimmed)?.groupValues?.get(1)
}

/**
 * 解析 Capacitor 本地 content 代理地址并还原为 `content://` 字符串
 * @param raw - 渲染层传入的原始地址
 * @returns 保留原有百分号编码的 `content://` 地址，不匹配时为 null
 */
internal fun extractCapacitorLocalContentUri(raw: String?): String? {
    val trimmed = raw?.trim() ?: return null
    val suffix = CAPACITOR_LOCAL_CONTENT_REGEX.matchEntire(trimmed)?.groupValues?.get(1) ?: return null
    return "content:/$suffix"
}

/**
 * 判断地址是否指向本地媒体
 * @param uri - 媒体项地址字符串
 * @returns `file://`、`content://` 或本机 Capacitor 本地代理地址时不区分大小写返回 true
 */
internal fun isLocalMediaUri(uri: String?): Boolean {
    val trimmed = uri?.trim() ?: return false
    if (trimmed.isEmpty()) return false
    val normalized = trimmed.lowercase()
    return normalized.startsWith("file://") ||
        normalized.startsWith("content://") ||
        CAPACITOR_LOCAL_URI_REGEX.matches(trimmed)
}

/**
 * 计算后台播放出错时要跳到的目标媒体项下标
 *
 * 顺序播放走到队尾即无路可走，只有窗口循环覆盖整轮队列时才绕回队首
 * @param currentMediaItemIndex - 当前媒体项下标
 * @param mediaItemCount - 队列媒体项总数
 * @param loopWindow - 窗口是否按整轮队列循环
 * @returns 目标下标，无法前进时为 null
 */
internal fun resolveBackgroundErrorSkipTargetIndex(
    currentMediaItemIndex: Int,
    mediaItemCount: Int,
    loopWindow: Boolean,
): Int? {
    if (currentMediaItemIndex < 0 || mediaItemCount <= 1) return null
    val nextIndex = currentMediaItemIndex + 1
    if (nextIndex < mediaItemCount) return nextIndex
    if (loopWindow) return 0
    return null
}

/**
 * 决定后台播放出错后是否由原生自动跳到下一首
 *
 * 只有在应用处于后台、用户仍想播放、播放器停在 IDLE、错误仍属于当前曲目且未被渲染层接管、
 * 焦点或旁路未处于中断暂停、不是播放中途的网络断流、未开启单曲循环、目标曲目存在且未达连续跳过上限时才跳过；
 * 网络未连通或未通过系统校验时仅允许跳到本地曲目，以免抢在断网恢复续播之前把用户从当前断点跳走
 * @param appInForeground - 应用当前是否在前台
 * @param wantsPlay - 用户是否仍希望播放
 * @param pausedForFocus - 音频焦点或旁路中断是否正在暂停播放
 * @param playbackStateIdle - 播放器是否停在 IDLE 状态
 * @param expectedToken - 调度兜底时记录的曲目令牌
 * @param currentToken - 当前播放曲目令牌
 * @param lastErrorToken - 最近一次错误所属的曲目令牌
 * @param hasLastError - 是否存在未恢复的错误记录
 * @param repeatOne - 是否开启单曲循环
 * @param currentMediaItemIndex - 当前媒体项下标
 * @param mediaItemCount - 队列媒体项总数
 * @param consecutiveSkips - 已连续后台跳过的次数
 * @param networkConnected - 系统默认网络是否连通
 * @param networkValidated - 系统默认网络是否已通过连通性校验
 * @param nextItemIsLocal - 下一首是否本地媒体
 * @param errorHttpStatus - 本次错误的 HTTP 状态码，非 HTTP 错误为 null
 * @param errorPositionMs - 本次错误发生时的播放位置毫秒
 * @param loopWindow - 窗口是否按整轮队列循环
 * @param maxConsecutiveSkips - 允许连续跳过的最大次数
 * @returns 跳过目标或阻止原因
 */
internal fun decideBackgroundErrorSkip(
    appInForeground: Boolean,
    wantsPlay: Boolean,
    pausedForFocus: Boolean = false,
    playbackStateIdle: Boolean,
    expectedToken: String,
    currentToken: String,
    lastErrorToken: String,
    hasLastError: Boolean,
    repeatOne: Boolean,
    currentMediaItemIndex: Int,
    mediaItemCount: Int,
    consecutiveSkips: Int,
    networkConnected: Boolean,
    networkValidated: Boolean,
    nextItemIsLocal: Boolean,
    errorHttpStatus: Int?,
    errorPositionMs: Long,
    loopWindow: Boolean,
    maxConsecutiveSkips: Int = MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS,
): BackgroundErrorSkipDecision {
    if (appInForeground) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.FOREGROUND)
    }
    if (!wantsPlay) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NOT_PLAYING)
    }
    if (pausedForFocus) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.FOCUS_PAUSED)
    }
    if (!playbackStateIdle) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NOT_IDLE)
    }
    if (expectedToken.isEmpty()) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.MISSING_TOKEN)
    }
    if (currentToken != expectedToken) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.TOKEN_MISMATCH)
    }
    if (!hasLastError) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NO_ERROR)
    }
    if (lastErrorToken != expectedToken) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.TOKEN_MISMATCH)
    }
    if (errorHttpStatus == null && errorPositionMs > BACKGROUND_ERROR_STARTUP_POSITION_MAX_MS) {
        return BackgroundErrorSkipDecision.NoSkip(
            BackgroundErrorSkipBlockReason.MID_TRACK_NETWORK_ERROR,
        )
    }
    if (repeatOne) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.REPEAT_ONE)
    }
    val targetIndex = resolveBackgroundErrorSkipTargetIndex(
        currentMediaItemIndex = currentMediaItemIndex,
        mediaItemCount = mediaItemCount,
        loopWindow = loopWindow,
    ) ?: return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NO_NEXT_ITEM)
    if (consecutiveSkips >= maxConsecutiveSkips) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.SKIP_LIMIT_REACHED)
    }
    if (!(networkConnected && networkValidated) && !nextItemIsLocal) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.OFFLINE_REMOTE_NEXT)
    }
    return BackgroundErrorSkipDecision.SkipToIndex(targetIndex)
}

/**
 * 判断播放错误发生时是否应先安排一次后台自动跳过
 *
 * 这里只做错误当下的预筛，真正的跳过会等宽限期结束再结合实时播放状态与令牌复核
 * @param appInForeground - 应用当前是否在前台
 * @param wantsPlay - 用户是否仍希望播放
 * @param pausedForFocus - 音频焦点或旁路中断是否正在暂停播放
 * @param repeatOne - 是否开启单曲循环
 * @param currentMediaItemIndex - 当前媒体项下标
 * @param mediaItemCount - 队列媒体项总数
 * @param consecutiveSkips - 已连续后台跳过的次数
 * @param networkConnected - 系统默认网络是否连通
 * @param networkValidated - 系统默认网络是否已通过连通性校验
 * @param nextItemIsLocal - 下一首是否本地媒体
 * @param errorHttpStatus - 本次错误的 HTTP 状态码，非 HTTP 错误为 null
 * @param errorPositionMs - 本次错误发生时的播放位置毫秒
 * @param loopWindow - 窗口是否按整轮队列循环
 * @param maxConsecutiveSkips - 允许连续跳过的最大次数
 * @returns 是否需要安排后台冻结时的原生兜底跳过
 */
internal fun shouldScheduleBackgroundErrorSkip(
    appInForeground: Boolean,
    wantsPlay: Boolean,
    pausedForFocus: Boolean = false,
    repeatOne: Boolean,
    currentMediaItemIndex: Int,
    mediaItemCount: Int,
    consecutiveSkips: Int,
    networkConnected: Boolean,
    networkValidated: Boolean,
    nextItemIsLocal: Boolean,
    errorHttpStatus: Int?,
    errorPositionMs: Long,
    loopWindow: Boolean,
    maxConsecutiveSkips: Int = MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS,
): Boolean =
    !appInForeground &&
        wantsPlay &&
        !pausedForFocus &&
        !repeatOne &&
        !(errorHttpStatus == null && errorPositionMs > BACKGROUND_ERROR_STARTUP_POSITION_MAX_MS) &&
        resolveBackgroundErrorSkipTargetIndex(currentMediaItemIndex, mediaItemCount, loopWindow) != null &&
        consecutiveSkips < maxConsecutiveSkips &&
        ((networkConnected && networkValidated) || nextItemIsLocal)
