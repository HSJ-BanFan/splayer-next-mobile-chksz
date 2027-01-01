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
    data class PolicyChanged(val mode: AudioFocusMode) : AudioPolicyEvent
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
internal enum class AudioPolicyEffect { PAUSE, RESUME, APPLY_PLAY_INTENT, RESTORE_VOLUME, WATCH, ABANDON_FOCUS, CANCEL_COMPENSATION, CANCEL_WATCH }

/** 起播前焦点申请的唯一决策，系统调用仍由服务执行 */
internal enum class FocusAcquisition { HELD, REQUEST, COEXIST, WAIT }

/**
 * 音频策略的唯一状态所有者，系统请求与 ExoPlayer 由服务执行
 * @param mode - 服务启动时读取的用户策略
 */
internal class AudioPolicyStateMachine(mode: AudioFocusMode = AudioFocusMode.SYSTEM) {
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
    var preview: PlaybackPreviewLease? = null
        private set

    val ducked: Boolean get() = authority == FocusAuthority.DUCKED
    val waitingForFocus: Boolean get() = authority != FocusAuthority.HELD && authority != FocusAuthority.UNREQUESTED
    val held: Boolean get() = authority == FocusAuthority.HELD
    val pausedForFocus: Boolean get() = suppression == OutputSuppression.FOCUS
    val pausedForHard: Boolean get() = suppression == OutputSuppression.HARD
    val coexistWithoutFocus: Boolean get() = policy == AudioFocusMode.COEXIST && !held
    val mayResumeAfterHard: Boolean get() = intent.desiredPlay && (held || policy == AudioFocusMode.COEXIST)
    val mayStartPlayback: Boolean get() = intent.desiredPlay &&
        preview == null && suppression == OutputSuppression.NONE && hardInterruptions.isEmpty() &&
        (held || policy == AudioFocusMode.COEXIST)
    val mayContinuePlayback: Boolean get() = mayStartPlayback ||
        (preview == null && intent.desiredPlay && ducked && suppression == OutputSuppression.NONE && hardInterruptions.isEmpty())
    /** 语音复用已有焦点，duck 仍可输出，硬中断与临时失焦继续压制 */
    val mayPlayPreview: Boolean get() = preview != null && suppression == OutputSuppression.NONE &&
        hardInterruptions.isEmpty() && (held || ducked || policy == AudioFocusMode.COEXIST)

    /**
     * 建立同一媒体项的临时预览归属，保留已有焦点与意图
     * @param token - 预览代次
     * @param mediaToken - 主播放媒体项代次
     * @param playing - 主播放当前是否实际输出
     * @returns 是否接受预览
     */
    fun beginPreview(token: String, mediaToken: String, playing: Boolean): Boolean {
        if (token.isEmpty() || preview != null || hardInterruptions.isNotEmpty()) return false
        preview = PlaybackPreviewLease(token, mediaToken, intent, policyGeneration, playing && intent.desiredPlay)
        return true
    }

    /**
     * 消费有效预览归属，DUCK结束保留FOCUS等待，只使用现有权限恢复
     * @param token - 结束的预览代次
     * @param mediaToken - 当前主播放媒体项代次
     * @param resume - 是否允许恢复由预览暂停的输出
     * @returns 是否可以立即恢复主播放
     */
    fun endPreview(token: String, mediaToken: String, resume: Boolean): Boolean {
        val owner = preview ?: return false
        if (owner.token != token) return false
        preview = null
        val shouldResume = resume && owner.ownsPause && owner.mediaToken == mediaToken &&
            owner.intent == intent && owner.policyGeneration == policyGeneration
        if (shouldResume && ducked && suppression == OutputSuppression.NONE && hardInterruptions.isEmpty()) {
            suppression = OutputSuppression.FOCUS
        }
        return shouldResume && mayStartPlayback
    }

    /**
     * 判断本次起播是否可请求、复用焦点或保持无焦点共存
     * @returns 服务应执行的焦点申请方式
     */
    fun acquisitionForPlayback(): FocusAcquisition = when {
        policy == AudioFocusMode.COEXIST -> FocusAcquisition.COEXIST
        held -> FocusAcquisition.HELD
        waitingForFocus -> FocusAcquisition.WAIT
        else -> FocusAcquisition.REQUEST
    }

    /**
     * 判断系统申请是否具有明确授权或当前补偿归属
     * @param userInitiated - 明确播放命令
     * @param compensationOwned - 服务已核验的当前意图、策略与补偿预算
     * @returns 是否可执行真实系统申请
     */
    fun mayRequestFocus(userInitiated: Boolean, compensationOwned: Boolean): Boolean =
        policy != AudioFocusMode.COEXIST && hardInterruptions.isEmpty() &&
            ((policy == AudioFocusMode.EXPERIMENTAL_RESUME && compensationOwned) ||
                (!waitingForFocus && (userInitiated || held)))

    /**
     * 接收已通过归属校验的事件并返回服务应执行的效果
     * @param event - 用户命令、焦点结果或旁路观察
     * @returns 本次转换的引擎及观察效果
     */
    fun transition(event: AudioPolicyEvent): List<AudioPolicyEffect> {
        val effects = mutableListOf<AudioPolicyEffect>()
        when (event) {
            is AudioPolicyEvent.IntentChanged -> {
                preview = null
                intent = PlaybackIntent(event.desiredPlay, intent.generation + 1L)
                effects += AudioPolicyEffect.CANCEL_COMPENSATION
                effects += AudioPolicyEffect.CANCEL_WATCH
            }
            is AudioPolicyEvent.PolicyChanged -> if (event.mode != policy) {
                preview = null
                val previous = policy
                val restore = ducked
                policy = event.mode
                policyGeneration += 1L
                effects += AudioPolicyEffect.CANCEL_COMPENSATION
                effects += AudioPolicyEffect.CANCEL_WATCH
                if (policy == AudioFocusMode.COEXIST) {
                    authority = FocusAuthority.UNREQUESTED
                    effects += AudioPolicyEffect.ABANDON_FOCUS
                    if (restore) effects += AudioPolicyEffect.RESTORE_VOLUME
                    if (pausedForFocus) {
                        suppression = if (hardInterruptions.isEmpty()) OutputSuppression.NONE else OutputSuppression.HARD
                        if (mayStartPlayback) effects += AudioPolicyEffect.RESUME
                    }
                } else if (previous == AudioFocusMode.COEXIST && !held && intent.desiredPlay) {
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
                if (event.permanent) preview = null
                val keepPlaying = shouldKeepPlayingOnFocusLoss(policy, event.permanent, event.playing, intent.desiredPlay)
                authority = if (event.permanent) FocusAuthority.LOST else FocusAuthority.TRANSIENT
                suppression = when {
                    keepPlaying && hardInterruptions.isNotEmpty() -> OutputSuppression.HARD
                    preview != null && !event.permanent -> OutputSuppression.FOCUS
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
                if (event.causes.isNotEmpty()) preview = null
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
