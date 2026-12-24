package com.splayer.next.plugins

/** 后台播放出错后等待渲染层接管的宽限时间，超时未接管才由原生兜底跳下一首 */
internal const val BACKGROUND_ERROR_SKIP_DELAY_MS = 3_000L

/** 连续后台自动跳过上限，防止上游故障时一路空转跳过整个队列 */
internal const val MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS = 3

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
}

/**
 * 判断地址是否指向本地媒体
 * @param uri - 媒体项地址字符串
 * @returns file:// 或 content:// 协议时不区分大小写返回 true
 */
internal fun isLocalMediaUri(uri: String?): Boolean {
    val normalized = uri?.trim()?.lowercase() ?: return false
    return normalized.startsWith("file://") || normalized.startsWith("content://")
}

/**
 * 决定后台播放出错后是否由原生自动跳到下一首
 *
 * 只有在应用处于后台、用户仍想播放、播放器停在 IDLE、错误仍属于当前曲目且未被渲染层接管、
 * 焦点或旁路未处于中断暂停、未开启单曲循环、后面存在预置曲目且未达连续跳过上限时才跳过；
 * 断网时仅允许跳到本地曲目，以免抢在断网恢复续播之前把用户从当前断点跳走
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
 * @param nextItemIsLocal - 下一首是否本地媒体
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
    nextItemIsLocal: Boolean,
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
    if (repeatOne) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.REPEAT_ONE)
    }
    if (currentMediaItemIndex < 0 || currentMediaItemIndex + 1 >= mediaItemCount) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.NO_NEXT_ITEM)
    }
    if (consecutiveSkips >= maxConsecutiveSkips) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.SKIP_LIMIT_REACHED)
    }
    if (!networkConnected && !nextItemIsLocal) {
        return BackgroundErrorSkipDecision.NoSkip(BackgroundErrorSkipBlockReason.OFFLINE_REMOTE_NEXT)
    }
    return BackgroundErrorSkipDecision.SkipToIndex(currentMediaItemIndex + 1)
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
 * @param nextItemIsLocal - 下一首是否本地媒体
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
    nextItemIsLocal: Boolean,
    maxConsecutiveSkips: Int = MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS,
): Boolean =
    !appInForeground &&
        wantsPlay &&
        !pausedForFocus &&
        !repeatOne &&
        currentMediaItemIndex >= 0 &&
        currentMediaItemIndex + 1 < mediaItemCount &&
        consecutiveSkips < maxConsecutiveSkips &&
        (networkConnected || nextItemIsLocal)
