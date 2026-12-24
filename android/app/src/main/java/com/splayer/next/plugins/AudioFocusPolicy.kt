package com.splayer.next.plugins

import android.content.Context

/** Android 音频焦点策略：默认打断后续播，或尽量与其他应用同时播放 */
internal enum class AudioFocusMode(val wireValue: String) {
    RESUME("resume"),
    COEXIST("coexist");

    companion object {
        /**
         * 解析渲染层或持久化值，未知值回退默认的打断后续播
         * @param raw - 存储或调用参数中的模式字符串
         * @returns 解析后的模式
         */
        fun fromWire(raw: String?): AudioFocusMode =
            entries.firstOrNull { it.wireValue == raw } ?: RESUME
    }
}

/** 焦点压低时保留的播放输出比例，只缩放 SPlayer 自身输出，不改系统媒体音量 */
internal const val FOCUS_DUCK_VOLUME_FACTOR = 0.2f

/** 允许 duck 的短暂占用不归还焦点时，连续安静多久恢复原音量（毫秒） */
internal const val FOCUS_DUCK_RELEASE_DELAY_MS = 700L

/** 共存盲区里旁路检测到通话、录音或闹钟后，条件解除再等多久续播（毫秒） */
internal const val SIDE_INTERRUPTION_RESUME_DELAY_MS = 700L

/**
 * 判断本轮焦点丢失是否应在共存模式下忽略暂停
 * @param mode - 当前音频模式
 * @param permanentLoss - 是否收到永久丢失
 * @param playing - 播放器是否处于播放意图
 * @param wantsPlay - 用户是否希望播放
 * @returns 为 true 时保持播放，等待对方安静后拿回焦点
 */
internal fun shouldKeepPlayingOnFocusLoss(
    mode: AudioFocusMode,
    permanentLoss: Boolean,
    playing: Boolean,
    wantsPlay: Boolean,
): Boolean =
    mode == AudioFocusMode.COEXIST && permanentLoss && playing && wantsPlay

/**
 * 计算叠加焦点压低系数后的播放器输出音量
 * @param userVolume - 用户设定的音量 0..1
 * @param ducked - 当前是否被焦点请求压低输出
 * @returns 实际写入播放器的音量
 */
internal fun outputVolumeOf(userVolume: Float, ducked: Boolean): Float =
    (userVolume * if (ducked) FOCUS_DUCK_VOLUME_FACTOR else 1f).coerceIn(0f, 1f)

/**
 * 根据公开 API 返回的活跃播放配置数量判断是否还有其他播放器
 *
 * 公开的播放配置不暴露归属与播放状态，自身播放器固定贡献一条配置；
 * 多于一条时按其他应用也在播放处理，属于尽力识别
 * @param configCount - 当前活跃播放配置数量
 * @returns 可能存在其他应用播放时为 true
 */
internal fun hasOtherPlaybackAmongConfigs(configCount: Int): Boolean = configCount > 1

/**
 * 判断活跃播放配置的音频用途是否会与音乐播放产生竞争
 *
 * 排除按键音、通知音、拨号提示音与无障碍播报等短时系统声，避免在后台焦点恢复或共存判定里把系统提示音误认成其他媒体应用
 * @param usage - Android AudioAttributes.usage 常量
 * @returns 属于媒体/语音/闹钟/导航等竞争用途时为 true
 */
@Suppress("DEPRECATION")
internal fun isCompetingPlaybackUsage(usage: Int): Boolean = when (usage) {
    android.media.AudioAttributes.USAGE_ASSISTANCE_SONIFICATION,
    android.media.AudioAttributes.USAGE_NOTIFICATION,
    android.media.AudioAttributes.USAGE_NOTIFICATION_COMMUNICATION_REQUEST,
    android.media.AudioAttributes.USAGE_NOTIFICATION_COMMUNICATION_INSTANT,
    android.media.AudioAttributes.USAGE_NOTIFICATION_COMMUNICATION_DELAYED,
    android.media.AudioAttributes.USAGE_NOTIFICATION_EVENT,
    android.media.AudioAttributes.USAGE_VOICE_COMMUNICATION_SIGNALLING,
    android.media.AudioAttributes.USAGE_ASSISTANCE_ACCESSIBILITY,
    -> false
    else -> true
}

/**
 * 判断录音源是否属于真正需要暂停音乐的前台录音或通话采集
 *
 * 排除语音助手常驻唤醒（HOTWORD=1999）、回声参考（1997）、广播调谐（1998）、系统混音（REMOTE_SUBMIX）
 * 与被动语音识别（VOICE_RECOGNITION），避免共存盲区里的旁路巡检把常驻语音唤醒误判成其他应用录音而突然停播
 * @param audioSource - Android MediaRecorder.AudioSource 常量
 * @returns 属于应避让的硬录音中断源时为 true
 */
internal fun isHardRecordingSource(audioSource: Int): Boolean = when (audioSource) {
    1999, 1998, 1997,
    android.media.MediaRecorder.AudioSource.REMOTE_SUBMIX,
    android.media.MediaRecorder.AudioSource.VOICE_RECOGNITION,
    -> false
    else -> true
}

/**
 * 判断短暂焦点丢失是否应压低音量而不是暂停
 * @param wantsPlay - 用户是否希望播放
 * @param interrupted - 是否已因焦点中断暂停
 * @param playWhenReady - 播放器是否处于播放意图
 * @returns 是否进入 duck 状态
 */
internal fun shouldDuckForFocusLoss(
    wantsPlay: Boolean,
    interrupted: Boolean,
    playWhenReady: Boolean,
): Boolean = wantsPlay && !interrupted && playWhenReady

/**
 * 音频焦点请求代次追踪器
 *
 * 每次创建或放弃系统焦点请求时递增代次，监听器回调先校验代次是否仍有效，
 * 避免系统迟到的旧回调误暂停或误续播
 */
internal class AudioFocusRequestTracker {
    /** 当前有效请求代次，0 表示尚无有效请求 */
    private var requestGeneration: Long = 0L

    /**
     * 开启新一轮焦点请求并返回本次代次
     * @returns 新请求的代次令牌
     */
    fun beginRequest(): Long {
        requestGeneration += 1
        return requestGeneration
    }

    /** 作废当前及此前所有请求，使迟到的系统焦点回调全部失效 */
    fun invalidateRequests() {
        requestGeneration += 1
    }

    /**
     * 判断系统焦点回调是否仍属于当前有效请求
     * @param token - 创建焦点监听时捕获的代次令牌
     * @returns 代次仍为当前请求时为 true
     */
    fun isCurrentRequest(token: Long): Boolean = token > 0L && token == requestGeneration
}

/** 音频模式偏好读写，播放服务被系统或通知重启时仍能拿到上次选择 */
internal object AudioFocusModeStore {
    private const val PREFS_NAME = "splayer_audio_focus"
    private const val KEY_MODE = "mode"

    /**
     * 读取持久化的音频模式
     * @param context - 应用上下文
     * @returns 已保存的模式，缺失或非法时为默认打断后续播
     */
    fun read(context: Context): AudioFocusMode = AudioFocusMode.fromWire(
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_MODE, null),
    )

    /**
     * 写入音频模式
     * @param context - 应用上下文
     * @param mode - 新选择的模式
     */
    fun write(context: Context, mode: AudioFocusMode) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_MODE, mode.wireValue)
            .apply()
    }
}
