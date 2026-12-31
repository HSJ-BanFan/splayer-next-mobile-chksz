package com.splayer.next.plugins

import android.util.Log
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player

/**
 * 替换会话元数据并转发播放意愿的播放器替身
 *
 * SystemUI 的系统媒体卡片只读 MediaSession 绑定的播放器的元数据，直接改真播放器的媒体项
 * 会重建 MediaSource 并重新 prepare，每换一行歌词就中断一次音频。替身只在读取侧返回替换
 * 后的元数据，播放控制交给服务保存用户意愿，事件与音频管线仍来自真播放器
 * @param source - 真正的播放器，提供播放状态、事件与音频输出
 * @param shownMetadata - 会话读到的元数据，构造后不再变化，替换替身时据此比对差异
 * @param skipDispatcher - 系统“上一首/下一首”的转发出口，传会话指令名
 * @param playbackDispatcher - 播放意愿的转发出口，服务负责播放、暂停与焦点状态
 * @param stopDispatcher - 停止指令的转发出口，服务撤销恢复并清空媒体项
 */
internal class LyricTitlePlayer(
    private val source: Player,
    private val shownMetadata: MediaMetadata,
    private val skipDispatcher: (String) -> Unit = {},
    private val stopDispatcher: () -> Unit,
    private val playbackDispatcher: (Boolean) -> Unit,
) : ForwardingPlayer(source) {
    /** 系统播放指令交给服务，统一记录用户播放意愿 */
    override fun play() {
        playbackDispatcher(true)
    }

    /** 系统暂停指令交给服务，播放器已暂停时也取消自动续播 */
    override fun pause() {
        playbackDispatcher(false)
    }

    /** 系统停止指令交给服务，撤销当前媒体项与全部自动恢复 */
    override fun stop() {
        stopDispatcher()
    }

    /**
     * 媒体控制器设置播放意愿时交给服务，避免无状态变化的暂停漏记
     * @param playWhenReady - 是否希望播放
     */
    override fun setPlayWhenReady(playWhenReady: Boolean) {
        playbackDispatcher(playWhenReady)
    }

    /** 当前媒体项，只把元数据换成替身提供的那份，音源与请求参数保持原样 */
    override fun getCurrentMediaItem(): MediaItem? {
        val item = source.currentMediaItem ?: return null
        if (item.mediaMetadata == shownMetadata) return item
        return item.buildUpon().setMediaMetadata(shownMetadata).build()
    }

    /** 会话读到的元数据，与当前媒体项里替换后的那份保持一致 */
    override fun getMediaMetadata(): MediaMetadata = shownMetadata

    /**
     * 会话对外暴露的可用指令
     *
     * 通知栏与锁屏的标准按钮由 PlaybackStateCompat 的 actions 位决定，快进/快退会被 SystemUI
     * 画成双三角，只有 SEEK_TO_* 才是单三角的上/下一首。窗口见底时真播放器会把切歌报成不可用，
     * Media3 在进回调之前就把按键挡掉，渲染层的兜底永远收不到，所以这里无条件补齐四个切歌指令
     * @returns 真播放器的指令集去掉快进快退、并上四个切歌指令
     */
    override fun getAvailableCommands(): Player.Commands =
        Player.Commands.Builder()
            .addAll(source.availableCommands)
            .add(Player.COMMAND_SEEK_TO_PREVIOUS)
            .add(Player.COMMAND_SEEK_TO_NEXT)
            .add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
            .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
            .removeAll(Player.COMMAND_SEEK_BACK, Player.COMMAND_SEEK_FORWARD)
            .build()

    /**
     * 系统“上一首”落到渲染层
     *
     * 预置窗口里还有上一首时先让原生代跑一格，渲染层被冻结或没有控制器连上时也能切歌；
     * 只有原生队列见底才转发给渲染层，由它按完整队列决定
     */
    override fun seekToPreviousMediaItem() {
        if (source.hasPreviousMediaItem()) {
            source.seekToPreviousMediaItem()
            return
        }
        skipDispatcher(SplayerPlaybackService.ACTION_PREVIOUS)
    }

    /**
     * 系统“下一首”落到渲染层
     *
     * 同上一首，原生窗口内优先走原生，避免渲染进程冻结时点了没反应
     */
    override fun seekToNextMediaItem() {
        Log.i("SplayerSkip", "skip via LyricTitlePlayer hasNext=${source.hasNextMediaItem()}")
        if (source.hasNextMediaItem()) {
            source.seekToNextMediaItem()
            return
        }
        skipDispatcher(SplayerPlaybackService.ACTION_NEXT)
    }
}
