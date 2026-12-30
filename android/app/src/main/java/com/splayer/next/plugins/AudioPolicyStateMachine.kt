package com.splayer.next.plugins

/** 系统焦点权限，永久丢失与申请失败仅允许明确播放或当前有界补偿申请 */
internal enum class FocusAuthority { UNREQUESTED, HELD, TRANSIENT, DUCKED, LOST, DENIED }

/** 输出暂停归属，硬条件解除仍须经过服务的静默确认 */
internal enum class OutputSuppression { NONE, FOCUS, HARD }

/** 公开 API 能观察到的硬中断原因 */
internal enum class HardInterruption { AUDIO_MODE, RECORDING, ALARM }

/** 音频策略的输入，所有焦点与输出状态只能经此入口修改 */
internal sealed interface AudioPolicyEvent {
    data class IntentChanged(val desiredPlay: Boolean) : AudioPolicyEvent
    data class PolicyChanged(val mode: AudioFocusMode, val playing: Boolean = false, val competing: Boolean = false) : AudioPolicyEvent
    data object ManualPlayback : AudioPolicyEvent
    data object PlaybackRequested : AudioPolicyEvent
    data object MediaConfigured : AudioPolicyEvent
    data object ClearObservation : AudioPolicyEvent
    data object FocusGranted : AudioPolicyEvent
    data object FocusDucked : AudioPolicyEvent
    data class FocusLost(val permanent: Boolean, val playing: Boolean) : AudioPolicyEvent
    data class RequestResult(val granted: Boolean) : AudioPolicyEvent
    data object FocusAbandoned : AudioPolicyEvent
    data object CoexistWithoutFocus : AudioPolicyEvent
    data object WaitForRequest : AudioPolicyEvent
    data object WaitForFocus : AudioPolicyEvent
    data class HardObserved(val causes: Set<HardInterruption>) : AudioPolicyEvent
    data object HardReleased : AudioPolicyEvent
}

/** 状态转换要求服务执行的引擎与观察效果 */
internal enum class AudioPolicyEffect { PAUSE, RESUME, APPLY_PLAY_INTENT, RESTORE_VOLUME, WATCH, CANCEL_COMPENSATION, CANCEL_WATCH }

/** 起播前焦点申请的唯一决策，系统调用仍由服务执行 */
internal enum class FocusAcquisition { HELD, REQUEST, COEXIST, WAIT }

/**
 * 音频策略的唯一状态所有者，系统请求与 ExoPlayer 由服务执行
 * @param mode - 服务启动时读取的用户策略
 */
internal class AudioPolicyStateMachine(mode: AudioFocusMode = AudioFocusMode.RESUME) {
    @Volatile
    var intent = PlaybackIntent(false, 0L)
        private set
    var policy = mode
        private set
    var policyGeneration = 0L
        private set
    @Volatile
    var authority = FocusAuthority.UNREQUESTED
        private set
    @Volatile
    var suppression = OutputSuppression.NONE
        private set
    var hardInterruptions: Set<HardInterruption> = emptySet()
        private set

    val ducked: Boolean get() = authority == FocusAuthority.DUCKED
    val waitingForFocus: Boolean get() = authority != FocusAuthority.HELD && authority != FocusAuthority.UNREQUESTED
    val held: Boolean get() = authority == FocusAuthority.HELD
    val pausedForFocus: Boolean get() = suppression == OutputSuppression.FOCUS
    val pausedForHard: Boolean get() = suppression == OutputSuppression.HARD
    val coexistWithoutFocus: Boolean get() = policy == AudioFocusMode.COEXIST &&
        (authority == FocusAuthority.LOST || authority == FocusAuthority.DENIED)
    val mayResumeAfterHard: Boolean get() = intent.desiredPlay && (held || policy == AudioFocusMode.COEXIST)
    val mayStartPlayback: Boolean get() = intent.desiredPlay &&
        suppression == OutputSuppression.NONE && hardInterruptions.isEmpty() &&
        (held || policy == AudioFocusMode.COEXIST)
    val mayContinuePlayback: Boolean get() = mayStartPlayback ||
        (intent.desiredPlay && ducked && suppression == OutputSuppression.NONE && hardInterruptions.isEmpty())

    /**
     * 模式切换是否需要现有竞争播放观察，避免无关切换额外查询系统
     * @param mode - 新策略
     * @param playing - 引擎当前是否有播放意图
     * @returns 本次需要竞争观察时为 true
     */
    fun needsCompetingObservation(mode: AudioFocusMode, playing: Boolean): Boolean =
        policy == AudioFocusMode.COEXIST && mode == AudioFocusMode.RESUME && intent.desiredPlay &&
            playing && suppression == OutputSuppression.NONE && !ducked && held

    /**
     * 判断本次起播是否可请求、复用焦点或保持无焦点共存
     * @param userInitiated - 是否为明确播放授权
     * @param otherActive - 当前是否观察到其他媒体输出
     * @returns 服务应执行的焦点申请方式
     */
    fun acquisitionForPlayback(userInitiated: Boolean, otherActive: Boolean): FocusAcquisition = when {
        waitingForFocus -> FocusAcquisition.WAIT
        held -> FocusAcquisition.HELD
        !userInitiated && policy == AudioFocusMode.COEXIST && otherActive -> FocusAcquisition.COEXIST
        else -> FocusAcquisition.REQUEST
    }

    /** 当前无需查询其他媒体的申请决策，未决定时由服务提供竞争观察 */
    val acquisitionWithoutObservation: FocusAcquisition? get() = when {
        held -> FocusAcquisition.HELD
        waitingForFocus -> FocusAcquisition.WAIT
        else -> null
    }

    /**
     * 判断系统申请是否具有明确授权或当前补偿归属
     * @param userInitiated - 明确播放命令
     * @param compensationOwned - 服务已核验的当前意图、策略与补偿预算
     * @returns 是否可执行真实系统申请
     */
    fun mayRequestFocus(userInitiated: Boolean, compensationOwned: Boolean): Boolean =
        compensationOwned || (!waitingForFocus && (userInitiated || held))

    /**
     * 接收已通过归属校验的事件并返回服务应执行的效果
     * @param event - 用户命令、焦点结果或旁路观察
     * @returns 本次转换的引擎及观察效果
     */
    fun transition(event: AudioPolicyEvent): List<AudioPolicyEffect> {
        val effects = mutableListOf<AudioPolicyEffect>()
        when (event) {
            is AudioPolicyEvent.IntentChanged -> {
                intent = PlaybackIntent(event.desiredPlay, intent.generation + 1L)
                effects += AudioPolicyEffect.CANCEL_COMPENSATION
                effects += AudioPolicyEffect.CANCEL_WATCH
            }
            is AudioPolicyEvent.PolicyChanged -> if (event.mode != policy) {
                val previous = policy
                policy = event.mode
                policyGeneration += 1L
                effects += AudioPolicyEffect.CANCEL_COMPENSATION
                effects += AudioPolicyEffect.CANCEL_WATCH
                if (previous == AudioFocusMode.COEXIST && policy == AudioFocusMode.RESUME &&
                    intent.desiredPlay && event.playing && suppression == OutputSuppression.NONE && !ducked &&
                    (!held || event.competing)) {
                    if (held) authority = FocusAuthority.TRANSIENT
                    suppression = OutputSuppression.FOCUS
                    effects += AudioPolicyEffect.PAUSE
                }
                if (pausedForHard || coexistWithoutFocus) effects += AudioPolicyEffect.WATCH
            }
            AudioPolicyEvent.ManualPlayback -> {
                if (!held) authority = FocusAuthority.UNREQUESTED
                suppression = if (hardInterruptions.isEmpty()) OutputSuppression.NONE else OutputSuppression.HARD
            }
            AudioPolicyEvent.PlaybackRequested -> {
                if (mayStartPlayback) effects += AudioPolicyEffect.RESUME
                else if (intent.desiredPlay && pausedForHard) effects += AudioPolicyEffect.WATCH
            }
            AudioPolicyEvent.MediaConfigured -> {
                effects += AudioPolicyEffect.APPLY_PLAY_INTENT
                if (intent.desiredPlay && pausedForHard) effects += AudioPolicyEffect.WATCH
            }
            AudioPolicyEvent.ClearObservation -> {
                if (ducked) authority = FocusAuthority.TRANSIENT
                suppression = if (hardInterruptions.isEmpty()) OutputSuppression.NONE else OutputSuppression.HARD
            }
            AudioPolicyEvent.FocusGranted -> {
                val resume = suppression != OutputSuppression.NONE && intent.desiredPlay
                val restore = ducked
                authority = FocusAuthority.HELD
                suppression = if (hardInterruptions.isEmpty()) OutputSuppression.NONE else OutputSuppression.HARD
                if (resume) {
                    effects += if (mayStartPlayback) AudioPolicyEffect.RESUME else AudioPolicyEffect.WATCH
                } else if (restore) effects += AudioPolicyEffect.RESTORE_VOLUME
            }
            AudioPolicyEvent.FocusDucked -> {
                authority = FocusAuthority.DUCKED
                effects += AudioPolicyEffect.RESTORE_VOLUME
            }
            is AudioPolicyEvent.FocusLost -> {
                val keepPlaying = shouldKeepPlayingOnFocusLoss(policy, event.permanent, event.playing, intent.desiredPlay)
                authority = if (event.permanent) FocusAuthority.LOST else FocusAuthority.TRANSIENT
                suppression = when {
                    keepPlaying && hardInterruptions.isNotEmpty() -> OutputSuppression.HARD
                    keepPlaying || !intent.desiredPlay -> OutputSuppression.NONE
                    else -> OutputSuppression.FOCUS
                }
                effects += if (keepPlaying && suppression == OutputSuppression.NONE) AudioPolicyEffect.WATCH else AudioPolicyEffect.PAUSE
                if (pausedForHard) effects += AudioPolicyEffect.WATCH
            }
            is AudioPolicyEvent.RequestResult -> authority = if (event.granted) FocusAuthority.HELD else FocusAuthority.DENIED
            AudioPolicyEvent.FocusAbandoned -> if (held || authority == FocusAuthority.UNREQUESTED) authority = FocusAuthority.UNREQUESTED
            AudioPolicyEvent.CoexistWithoutFocus -> authority = FocusAuthority.LOST
            AudioPolicyEvent.WaitForRequest -> if (authority == FocusAuthority.UNREQUESTED) authority = FocusAuthority.DENIED
            AudioPolicyEvent.WaitForFocus -> {
                suppression = if (hardInterruptions.isEmpty()) OutputSuppression.FOCUS else OutputSuppression.HARD
                effects += AudioPolicyEffect.PAUSE
            }
            is AudioPolicyEvent.HardObserved -> {
                hardInterruptions = event.causes
                if (event.causes.isNotEmpty() && intent.desiredPlay) {
                    val alreadyPaused = pausedForHard
                    if (ducked) authority = FocusAuthority.TRANSIENT
                    suppression = OutputSuppression.HARD
                    if (!alreadyPaused) {
                        effects += AudioPolicyEffect.PAUSE
                    }
                    effects += AudioPolicyEffect.WATCH
                }
            }
            AudioPolicyEvent.HardReleased -> if (hardInterruptions.isEmpty() && pausedForHard) {
                suppression = OutputSuppression.NONE
                if (mayStartPlayback) effects += AudioPolicyEffect.RESUME
                else suppression = OutputSuppression.FOCUS
            }
        }
        return effects
    }
}
