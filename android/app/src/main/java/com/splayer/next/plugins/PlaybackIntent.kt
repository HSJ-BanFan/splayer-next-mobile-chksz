package com.splayer.next.plugins

/**
 * 服务独占的播放意图，每次命令或媒体项更替建立新的恢复归属
 * @param desiredPlay - 用户是否希望播放
 * @param generation - 播放命令与媒体项发生次数，区分同令牌的重复装载
 */
internal data class PlaybackIntent(val desiredPlay: Boolean, val generation: Long)
