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

/** 焦点暂停后先等自身音频轨停稳，避免把暂停前的自身活跃状态当成其他应用 */
internal const val FOCUS_SETTLE_MS = 400L

/** 用户回到应用且系统已安静时的续播去抖，尽快接上同时避开瞬间静音 */
internal const val FOCUS_FOREGROUND_RESUME_DELAY_MS = 200L

/** 永久丢失后对方停声的续播去抖，避开视频短暂缓冲与停顿 */
internal const val FOCUS_PERMANENT_RESUME_DELAY_MS = 700L

/** 短暂丢失没等到系统递回 GAIN 时的兜底去抖，避免和仍在缓冲的视频抢焦点 */
internal const val FOCUS_TRANSIENT_RESUME_DELAY_MS = 1_500L

/** 中断期间观察其他应用播放活动的巡检间隔 */
internal const val FOCUS_WATCH_INTERVAL_MS = 500L

/** 永久丢焦点后始终未观察到对方发声（静音视频广告/短促提示音）时的兜底续播等待（毫秒） */
internal const val FOCUS_PERMANENT_UNARMED_RESUME_DELAY_MS = 4_000L

/** 短暂丢焦点后既未收到 GAIN 又未观察到对方发声时的兜底续播等待（毫秒） */
internal const val FOCUS_TRANSIENT_UNARMED_RESUME_DELAY_MS = 6_000L

/** 自身刚停播后的 HAL 待机尾波容忍窗口，避免 isMusicActive 把自己的尾波误判成其他应用 */
internal const val OWN_AUDIO_STANDBY_GRACE_MS = 3_500L

/**
 * 未观察到对方发声时，需要连续静默多久才触发兜底续播
 * @param permanentLoss - 是否收到过永久丢失
 * @returns 连续静默阈值（毫秒）
 */
internal fun unarmedFocusResumeDelayMs(permanentLoss: Boolean): Long =
    if (permanentLoss) FOCUS_PERMANENT_UNARMED_RESUME_DELAY_MS
    else FOCUS_TRANSIENT_UNARMED_RESUME_DELAY_MS

/**
 * 未看到对方发声且无硬中断时，前台立即放行、后台连续静默达阈值后兜底恢复
 * @param permanentLoss - 是否收到过永久丢失
 * @param silentForMs - 无其他发声且无硬中断的连续静默毫秒数
 * @param hardSideInterruption - 当前是否处于通话、录音或闹钟等硬中断
 * @param appInForeground - 应用当前是否在前台
 * @returns 是否应当置位续播条件
 */
internal fun shouldArmUnarmedFocusResume(
    permanentLoss: Boolean,
    silentForMs: Long,
    hardSideInterruption: Boolean,
    appInForeground: Boolean,
): Boolean {
    if (hardSideInterruption) return false
    if (appInForeground) return true
    return silentForMs >= unarmedFocusResumeDelayMs(permanentLoss)
}

/**
 * 判断丢失焦点后能否重新申请焦点续播
 *
 * 其他应用还在发声时不抢焦点，静默达标且已由播放观察、前台补检或兜底放行后才恢复
 * @param wantsPlay - 用户是否仍希望播放
 * @param interrupted - 当前是否处于焦点中断
 * @param otherAudioActive - 当前是否还有其他应用在发声
 * @param resumeArmed - 是否已由播放观察、前台补检或静默兜底放行
 * @param quietForMs - 其他应用已经连续安静的毫秒数
 * @param requiredQuietMs - 当前场景要求的安静时长
 * @returns 是否应当申请焦点并续播
 */
internal fun shouldReclaimAudioFocus(
    wantsPlay: Boolean,
    interrupted: Boolean,
    otherAudioActive: Boolean,
    resumeArmed: Boolean,
    quietForMs: Long,
    requiredQuietMs: Long,
): Boolean =
    wantsPlay && interrupted && !otherAudioActive && resumeArmed && quietForMs >= requiredQuietMs

/**
 * 其他应用停声后需要连续安静多久再续播
 * @param permanentLoss - 是否收到过永久丢失
 * @param appInForeground - 应用当前是否在前台
 * @returns 去抖毫秒数
 */
internal fun audioFocusResumeDelayMs(permanentLoss: Boolean, appInForeground: Boolean): Long =
    when {
        appInForeground -> FOCUS_FOREGROUND_RESUME_DELAY_MS
        permanentLoss -> FOCUS_PERMANENT_RESUME_DELAY_MS
        else -> FOCUS_TRANSIENT_RESUME_DELAY_MS
    }

/** 焦点中断互斥状态，只有两种暂停状态会阻止后台错误跳曲 */
internal sealed interface FocusInterruption {
    data object None : FocusInterruption
    data class Paused(val permanent: Boolean) : FocusInterruption
    data object Ducked : FocusInterruption
    data object CoexistLost : FocusInterruption
    data object SidePaused : FocusInterruption

    /** 是否因焦点或旁路中断暂停，用于恢复播放与后台错误跳曲门禁 */
    val pausedForFocus: Boolean
        get() = this is Paused || this == SidePaused
}

/** 前台补检保留暂停路径的停稳与静默并行计时，静默任务执行前仍重新观察 */
internal enum class FocusRecoveryTrigger { OBSERVATION, FOREGROUND, QUIET_CHECK }

/** 本次恢复评估使用的播放意图、系统观察与计时快照 */
internal data class FocusRecoveryObservation(
    val wantsPlay: Boolean,
    val hasPlayer: Boolean,
    val appInForeground: Boolean,
    val hardSideInterruption: Boolean,
    val otherAudioActive: Boolean,
    val resumeArmed: Boolean,
    val watchSince: Long,
    val quietSince: Long,
)

/** 服务只负责执行动作，定时与恢复门槛由统一决策入口计算 */
internal enum class FocusRecoveryAction {
    STOP, WAIT, CHECK_QUIET, RESUME, RESTORE_VOLUME, RECLAIM, SIDE_PAUSE, RESUME_SIDE,
}

/** 下一步动作及应写回的观察状态，等待动作的延迟单位为毫秒 */
internal data class FocusRecoveryDecision(
    val action: FocusRecoveryAction,
    val resumeArmed: Boolean,
    val quietSince: Long,
    val delayMs: Long = 0L,
)

/**
 * 统一评估焦点恢复，保持旁路暂停只等待硬中断解除的原有边界
 * @param state - 当前互斥中断状态
 * @param observation - 当前播放意图、系统观察与计时快照
 * @param now - 当前单调时钟毫秒
 * @param trigger - 本次评估来源，用于保留前台停稳去抖与异步静默复检
 * @returns 下一步动作与更新后的观察状态
 */
internal fun decideFocusRecovery(
    state: FocusInterruption,
    observation: FocusRecoveryObservation,
    now: Long,
    trigger: FocusRecoveryTrigger = FocusRecoveryTrigger.OBSERVATION,
): FocusRecoveryDecision {
    val o = observation
    if (!o.wantsPlay || !o.hasPlayer || state == FocusInterruption.None) {
        return FocusRecoveryDecision(FocusRecoveryAction.STOP, false, 0L)
    }
    val foregroundPause = trigger == FocusRecoveryTrigger.FOREGROUND &&
        state is FocusInterruption.Paused
    val settleRemaining = (FOCUS_SETTLE_MS - (now - o.watchSince)).coerceAtLeast(0L)
    if (trigger != FocusRecoveryTrigger.QUIET_CHECK && !foregroundPause && settleRemaining > 0L) {
        return FocusRecoveryDecision(FocusRecoveryAction.WAIT, o.resumeArmed, o.quietSince, settleRemaining)
    }
    if (o.hardSideInterruption && state == FocusInterruption.CoexistLost) {
        return FocusRecoveryDecision(FocusRecoveryAction.SIDE_PAUSE, o.resumeArmed, 0L)
    }
    if (o.hardSideInterruption && state.pausedForFocus) {
        return FocusRecoveryDecision(FocusRecoveryAction.WAIT, o.resumeArmed, 0L, FOCUS_WATCH_INTERVAL_MS)
    }
    if (state != FocusInterruption.SidePaused && o.otherAudioActive) {
        return FocusRecoveryDecision(FocusRecoveryAction.WAIT, true, 0L, FOCUS_WATCH_INTERVAL_MS)
    }
    val quietSince = if (o.quietSince == 0L) now else o.quietSince
    val quietFor = now - quietSince
    val permanent = state == FocusInterruption.CoexistLost ||
        (state is FocusInterruption.Paused && state.permanent)
    val armed = o.resumeArmed || state == FocusInterruption.SidePaused || shouldArmUnarmedFocusResume(
        permanentLoss = permanent,
        silentForMs = quietFor,
        hardSideInterruption = false,
        appInForeground = o.appInForeground,
    )
    if (!armed) {
        return FocusRecoveryDecision(FocusRecoveryAction.WAIT, false, quietSince, FOCUS_WATCH_INTERVAL_MS)
    }
    val requiredDelay = when (state) {
        FocusInterruption.Ducked -> FOCUS_DUCK_RELEASE_DELAY_MS
        FocusInterruption.SidePaused -> SIDE_INTERRUPTION_RESUME_DELAY_MS
        else -> audioFocusResumeDelayMs(permanent, o.appInForeground)
    }
    val delay = maxOf(0L, requiredDelay - quietFor, if (foregroundPause) settleRemaining else 0L)
    if (!shouldReclaimAudioFocus(
            wantsPlay = o.wantsPlay,
            interrupted = state != FocusInterruption.None,
            otherAudioActive = state != FocusInterruption.SidePaused && o.otherAudioActive,
            resumeArmed = armed,
            quietForMs = quietFor,
            requiredQuietMs = requiredDelay,
        ) || (foregroundPause && settleRemaining > 0L) ||
        trigger != FocusRecoveryTrigger.QUIET_CHECK
    ) {
        return FocusRecoveryDecision(FocusRecoveryAction.CHECK_QUIET, armed, quietSince, delay)
    }
    val action = when (state) {
        is FocusInterruption.Paused -> FocusRecoveryAction.RESUME
        FocusInterruption.Ducked -> FocusRecoveryAction.RESTORE_VOLUME
        FocusInterruption.CoexistLost -> FocusRecoveryAction.RECLAIM
        FocusInterruption.SidePaused -> FocusRecoveryAction.RESUME_SIDE
        FocusInterruption.None -> FocusRecoveryAction.STOP
    }
    return FocusRecoveryDecision(action, armed, quietSince)
}

/**
 * 自身停播时统一过滤 HAL 尾波，明确的竞争配置与闹钟不受宽限窗口影响
 * @param musicActive - 系统是否报告媒体音频活跃
 * @param competingConfigCount - 当前竞争用途的活跃播放配置数
 * @param alarmPlaying - 是否存在闹钟播放
 * @param lastOwnAudioActiveAt - 自身最近一次音频活跃或停播时刻，0 表示未记录
 * @param now - 当前单调时钟毫秒
 * @returns 是否应视为其他应用正在发声
 */
internal fun hasOtherAudioAfterOwnPlayback(
    musicActive: Boolean,
    competingConfigCount: Int,
    alarmPlaying: Boolean,
    lastOwnAudioActiveAt: Long,
    now: Long,
): Boolean {
    if (competingConfigCount > 0 || alarmPlaying) return true
    val ownTail = lastOwnAudioActiveAt > 0L &&
        now - lastOwnAudioActiveAt in 0L..OWN_AUDIO_STANDBY_GRACE_MS
    return musicActive && !ownTail
}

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
