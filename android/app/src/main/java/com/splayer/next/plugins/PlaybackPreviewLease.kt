package com.splayer.next.plugins

/** 预览临时压制的主播放归属，不生成新的播放意图或焦点预算 */
internal data class PlaybackPreviewLease(
    val token: String,
    val mediaToken: String,
    val intent: PlaybackIntent,
    val policyGeneration: Long,
    val ownsPause: Boolean,
)
