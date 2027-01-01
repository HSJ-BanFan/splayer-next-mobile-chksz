package com.splayer.next.plugins

import android.media.AudioAttributes
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import com.getcapacitor.JSObject

/**
 * 独立语音解码器，复用服务焦点，绝不进入歌曲队列与媒体会话
 * @param mayPlay - 原服务当前允许语音输出的门禁
 * @param emit - 当前语音事件出口
 */
internal class VoicePreviewPlayer(private val mayPlay: () -> Boolean, private val emit: (JSObject) -> Unit) {
    private var player: MediaPlayer? = null
    private var token = ""
    private var prepared = false
    private var desiredPlay = false
    private var pendingSeek = 0L
    private val handler = Handler(Looper.getMainLooper())
    private val progress = object : Runnable {
        /** 仅语音实际播放时推送进度，释放或暂停立即取消 */
        override fun run() {
            if (!prepared || player?.isPlaying != true) return
            emit(snapshot())
            handler.postDelayed(this, 200L)
        }
    }

    /**
     * 替换当前语音，所有旧解码回调通过实例和 token 失效
     * @param nextToken - 语音代次
     * @param url - HTTPS 语音直链
     * @param position - 起播位置，毫秒
     * @param volume - 用户音量
     */
    fun play(nextToken: String, url: String, position: Long, volume: Float) {
        release()
        token = nextToken
        desiredPlay = true
        pendingSeek = position.coerceAtLeast(0L)
        val current = MediaPlayer()
        player = current
        current.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        current.setVolume(volume, volume)
        current.setOnPreparedListener {
            if (player === current && token == nextToken) {
                prepared = true
                current.seekTo(pendingSeek.toInt())
                if (desiredPlay && mayPlay()) current.start()
                handler.post(progress)
                emit(snapshot())
            }
        }
        current.setOnCompletionListener {
            if (player === current && token == nextToken) { desiredPlay = false; handler.removeCallbacks(progress); emit(snapshot().apply { put("ended", true) }) }
        }
        current.setOnErrorListener { _, what, extra ->
            if (player === current && token == nextToken) {
                val event = JSObject().apply { put("token", token); put("error", "语音解码失败 $what/$extra") }
                release()
                emit(event)
            }
            true
        }
        current.setDataSource(url)
        current.prepareAsync()
        emit(snapshot())
    }

    /**
     * 暂停或恢复当前解码器，不申请焦点
     * @param nextToken - 当前语音代次
     * @param playing - 是否播放
     */
    fun setPlaying(nextToken: String, playing: Boolean) {
        if (token != nextToken) return
        desiredPlay = playing
        if (prepared) { if (playing && mayPlay()) player?.start() else player?.pause() }
        handler.removeCallbacks(progress)
        if (playing && prepared) handler.post(progress)
        emit(snapshot())
    }

    /** 临时焦点中断只压制输出，保留语音播放意愿 */
    fun pauseForInterruption() {
        if (prepared) player?.pause()
        handler.removeCallbacks(progress)
        emit(snapshot())
    }

    /** 焦点归还后恢复仍有效的语音，不申请焦点 */
    fun resumeAfterInterruption() {
        if (prepared && desiredPlay && mayPlay()) { player?.start(); handler.removeCallbacks(progress); handler.post(progress) }
        emit(snapshot())
    }

    /**
     * 遵守共享焦点的 duck 音量
     * @param volume - 原策略计算后的输出音量
     */
    fun setVolume(volume: Float) { player?.setVolume(volume, volume) }

    /**
     * 调整当前语音进度
     * @param nextToken - 当前语音代次
     * @param position - 目标毫秒
     */
    fun seek(nextToken: String, position: Long) {
        if (token != nextToken) return
        pendingSeek = position.coerceAtLeast(0L)
        if (prepared) player?.seekTo(pendingSeek.coerceAtMost(player?.duration?.toLong() ?: pendingSeek).toInt())
        emit(snapshot())
    }

    /**
     * 读取当前语音进度，不保留历史数据
     * @returns 当前语音代次、播放状态、位置与时长
     */
    fun snapshot(): JSObject = JSObject().apply {
        put("token", token)
        put("playing", prepared && player?.isPlaying == true)
        put("position", if (prepared) player?.currentPosition ?: 0 else pendingSeek)
        put("duration", if (prepared) player?.duration ?: 0 else 0)
    }

    /**
     * 停止并释放仅属于指定语音的解码器
     * @param nextToken - 需要释放的语音代次
     */
    fun stop(nextToken: String) { if (token == nextToken) release() }

    /** 清理当前解码资源，回调不得访问下一代实例 */
    fun release() {
        val previous = player; player = null; token = ""; prepared = false; desiredPlay = false
        handler.removeCallbacks(progress)
        previous?.setOnPreparedListener(null); previous?.setOnCompletionListener(null); previous?.setOnErrorListener(null)
        previous?.release()
    }
}
