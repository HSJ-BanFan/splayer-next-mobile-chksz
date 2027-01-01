package com.splayer.next.plugins

import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import com.getcapacitor.JSObject
import okhttp3.OkHttpClient

/**
 * 独立语音解码器，复用服务焦点和受控网络，绝不进入歌曲队列或媒体会话
 * @param context - 创建语音引擎的服务上下文
 * @param client - 现有原生网络客户端
 * @param mayPlay - 当前语音输出权限，包含合法 duck
 * @param outputVolume - 原策略的即时输出音量
 * @param emit - 当前语音事件出口
 */
internal class VoicePreviewPlayer(
    private val context: Context,
    private val client: () -> OkHttpClient,
    private val mayPlay: () -> Boolean,
    private val outputVolume: () -> Float,
    private val emit: (JSObject) -> Unit,
) {
    private var player: ExoPlayer? = null
    private var token = ""
    private var desiredPlay = false
    private val handler = Handler(Looper.getMainLooper())
    private val progress = object : Runnable {
        /** 仅语音实际播放时推送进度，释放或暂停立即取消 */
        override fun run() {
            if (player?.isPlaying != true) return
            emit(snapshot())
            handler.postDelayed(this, 200L)
        }
    }

    /**
     * 使用仅 HTTP 的受控数据源播放语音，旧实例事件不能影响新语音
     * @param nextToken - 语音代次
     * @param url - 公网 HTTPS 语音地址
     * @param position - 起播位置，毫秒
     */
    fun play(nextToken: String, url: String, position: Long) {
        val initial = VoicePreviewNetwork.validateUrl(url)
        val network = VoicePreviewNetwork.client(client(), initial)
        release()
        token = nextToken
        desiredPlay = true
        val control = DefaultLoadControl.Builder()
            .setBufferDurationsMs(1_000, 5_000, 500, 1_000)
            .setTargetBufferBytes(1024 * 1024)
            .setPrioritizeTimeOverSizeThresholds(false)
            .build()
        val current = ExoPlayer.Builder(context).setLoadControl(control).build()
        player = current
        current.setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build(), false)
        current.addListener(object : Player.Listener {
            /**
             * 准备完成时按最新焦点和压低音量输出，迟到旧实例不处理
             * @param state - 引擎实际状态
             */
            override fun onPlaybackStateChanged(state: Int) {
                if (player !== current || token != nextToken) return
                if (state == Player.STATE_READY) applyOutput()
                if (state == Player.STATE_ENDED) {
                    desiredPlay = false
                    handler.removeCallbacks(progress)
                    emit(snapshot().apply { put("ended", true) })
                } else emit(snapshot())
            }

            /**
             * 实际输出变化更新按钮与有限进度推送
             * @param playing - 是否正在输出
             */
            override fun onIsPlayingChanged(playing: Boolean) {
                if (player !== current || token != nextToken) return
                handler.removeCallbacks(progress)
                if (playing) handler.post(progress)
                emit(snapshot())
            }

            /**
             * 网络或解码失败释放当前资源并上报所属语音
             * @param error - 当前实例故障
             */
            override fun onPlayerError(error: PlaybackException) {
                if (player !== current || token != nextToken) return
                val event = JSObject().apply { put("token", token); put("error", error.message ?: "语音播放失败") }
                release()
                emit(event)
            }
        })
        val source = ProgressiveMediaSource.Factory(OkHttpDataSource.Factory(network))
            .createMediaSource(MediaItem.fromUri(initial.toString()))
        current.setMediaSource(source, position.coerceAtLeast(0L))
        current.prepare()
        applyOutput()
        emit(snapshot())
    }

    /** 按当前权限更新准备中或已就绪语音，duck 音量不被旧参数覆盖 */
    private fun applyOutput() {
        val current = player ?: return
        current.volume = outputVolume()
        current.playWhenReady = desiredPlay && mayPlay()
    }

    /**
     * 暂停或恢复指定语音，不申请焦点
     * @param nextToken - 当前语音代次
     * @param playing - 用户是否希望播放语音
     */
    fun setPlaying(nextToken: String, playing: Boolean) {
        if (token != nextToken) return
        desiredPlay = playing
        applyOutput()
        emit(snapshot())
    }

    /** 临时焦点中断只压制输出，保留语音播放意愿 */
    fun pauseForInterruption() { player?.pause(); handler.removeCallbacks(progress); emit(snapshot()) }

    /** 焦点归还后使用现有权限恢复，duck 状态也可合法输出 */
    fun resumeAfterInterruption() { applyOutput(); emit(snapshot()) }

    /**
     * 使用原策略计算的音量，不改变播放意愿
     * @param volume - 即时压低或恢复音量
     */
    fun setVolume(volume: Float) { player?.volume = volume }

    /**
     * 仅调整指定语音进度
     * @param nextToken - 当前语音代次
     * @param position - 目标毫秒
     */
    fun seek(nextToken: String, position: Long) {
        if (token != nextToken) return
        player?.seekTo(position.coerceAtLeast(0L))
        emit(snapshot())
    }

    /**
     * 读取真实引擎状态，不保留历史数据
     * @returns 当前语音代次、播放状态、位置与时长
     */
    fun snapshot(): JSObject = JSObject().apply {
        put("token", token)
        put("playing", player?.isPlaying == true)
        put("position", player?.currentPosition ?: 0L)
        put("duration", (player?.duration ?: 0L).coerceAtLeast(0L))
    }

    /**
     * 释放仅属于指定语音的解码器
     * @param nextToken - 需要释放的语音代次
     */
    fun stop(nextToken: String) { if (token == nextToken) release() }

    /** 释放引擎与网络读取任务，旧实例回调立即失效 */
    fun release() {
        val previous = player
        player = null; token = ""; desiredPlay = false
        handler.removeCallbacks(progress)
        previous?.release()
    }
}
