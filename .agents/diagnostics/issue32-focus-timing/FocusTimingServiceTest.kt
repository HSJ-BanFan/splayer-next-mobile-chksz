package com.splayer.next.plugins

import android.media.AudioAttributes
import android.media.AudioFocusRequest as PlatformFocusRequest
import android.media.AudioManager
import android.media.AudioPlaybackConfiguration
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import java.time.Duration
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ServiceController
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.LooperMode
import org.robolectric.shadows.ShadowAudioManager
import org.robolectric.util.ReflectionHelpers

/** 宿主模型中的焦点持有方，仅供测试观察，不是应用可查询的公开信号 */
enum class TimingFocusOwner { NONE, SPLAYER, PEER }

/** 一次真实服务触发的焦点请求及模型裁决，不把请求获准当成先前无人持有焦点 */
data class TimingFocusRequestEvent(
    val atMs: Long,
    val caller: TimingFocusOwner,
    val before: TimingFocusOwner,
    val after: TimingFocusOwner,
    val response: Int,
    val acceptsDelayedGain: Boolean,
)

/**
 * 补足 ShadowAudioManager 未实现的普通拥有者抢占与锁定拥有者排队规则
 * 普通 GAIN 请求会抢占对端，DELAY_OK 仅在锁定拥有者存在时排队；规则来自固定 API 35 AOSP
 */
@Implements(AudioManager::class)
class TimingFocusAudioManager : ShadowAudioManager() {
    var owner = TimingFocusOwner.NONE
        private set
    var peerLocked = false
    var lossDeliveryDelayMs = 0L
    val requests = mutableListOf<TimingFocusRequestEvent>()
    private var heldRequest: PlatformFocusRequest? = null
    private var heldListener: AudioManager.OnAudioFocusChangeListener? = null
    private var queuedRequest: PlatformFocusRequest? = null
    private var queuedListener: AudioManager.OnAudioFocusChangeListener? = null

    /**
     * 按参考 AOSP 过滤活跃配置，测试内反射只用于调用真实框架的 isActive
     * @returns 普通调用方可见的活跃配置模型
     */
    @Implementation(minSdk = 26)
    override fun getActivePlaybackConfigurations(): MutableList<AudioPlaybackConfiguration> =
        super.getActivePlaybackConfigurations().filter {
            ReflectionHelpers.callInstanceMethod<Boolean>(it, "isActive")
        }.toMutableList()

    /**
     * 记录公开焦点请求并应用固定平台的普通抢占 / 锁定排队规则
     * @param request - 应用实际创建的焦点请求
     * @returns 模型的公开焦点请求结果
     */
    @Implementation(minSdk = 26)
    override fun requestAudioFocus(request: PlatformFocusRequest): Int {
        val caller = if (
            request.audioAttributes.contentType == AudioAttributes.CONTENT_TYPE_MOVIE
        ) {
            TimingFocusOwner.PEER
        } else {
            TimingFocusOwner.SPLAYER
        }
        val before = owner
        val previousListener = heldListener
        val response = if (before == TimingFocusOwner.PEER && peerLocked) {
            if (request.acceptsDelayedFocusGain()) AudioManager.AUDIOFOCUS_REQUEST_DELAYED
            else AudioManager.AUDIOFOCUS_REQUEST_FAILED
        } else {
            AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        }
        setNextFocusRequestResponse(response)
        val actualResponse = super.requestAudioFocus(request)
        if (actualResponse == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            owner = caller
            heldRequest = request
            heldListener = lastAudioFocusRequest.listener
        } else if (actualResponse == AudioManager.AUDIOFOCUS_REQUEST_DELAYED) {
            queuedRequest = request
            queuedListener = lastAudioFocusRequest.listener
        }
        requests.add(TimingFocusRequestEvent(
            SystemClock.elapsedRealtime(), caller, before, owner, actualResponse,
            request.acceptsDelayedFocusGain(),
        ))
        if (actualResponse == AudioManager.AUDIOFOCUS_REQUEST_GRANTED &&
            before != TimingFocusOwner.NONE && before != caller
        ) {
            Handler(Looper.getMainLooper()).postDelayed({
                previousListener?.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
            }, lossDeliveryDelayMs)
        }
        return actualResponse
    }

    /**
     * 仅在放弃当前持有请求时清除模型拥有者，旧请求 abandon 不删除对端
     * @param request - 实际放弃的请求
     * @returns ShadowAudioManager 的结果
     */
    @Implementation(minSdk = 26)
    override fun abandonAudioFocusRequest(request: PlatformFocusRequest): Int {
        setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
        val result = super.abandonAudioFocusRequest(request)
        if (heldRequest === request) {
            owner = TimingFocusOwner.NONE
            heldRequest = null
            heldListener = null
            val delayed = queuedRequest
            val listener = queuedListener
            if (delayed != null) {
                owner = TimingFocusOwner.SPLAYER
                heldRequest = delayed
                heldListener = listener
                queuedRequest = null
                queuedListener = null
                Handler(Looper.getMainLooper()).post {
                    listener?.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
                }
            }
        }
        return result
    }
}

/**
 * 保留真实服务、Exo、会话与计时器，单独建模系统焦点裁决和延迟投递
 * 公开音频输入不包含模型拥有者；仅显式诊断入口保留未修复的缓冲安全失败
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], shadows = [TimingFocusAudioManager::class])
@LooperMode(LooperMode.Mode.PAUSED)
class FocusTimingServiceTest {
    private lateinit var controller: ServiceController<SplayerPlaybackService>
    private lateinit var service: SplayerPlaybackService
    private lateinit var exo: ExoPlayer
    private lateinit var manager: AudioManager
    private lateinit var audio: TimingFocusAudioManager
    private var peerLosses = 0

    /** 创建生产服务及其实际 Exo 和媒体会话，不装载音源或操作设备 */
    @Before
    fun setUp() {
        SplayerPlayerBridge.fadeDurationMs = 0L
        SplayerPlayerBridge.appInForeground = false
        SplayerPlayerBridge.sink = null
        controller = Robolectric.buildService(SplayerPlaybackService::class.java).create()
        service = controller.get()
        exo = ReflectionHelpers.getField(service, "player")
        manager = service.getSystemService(AudioManager::class.java)
        audio = shadowOf(manager) as TimingFocusAudioManager
        audio.setIsMusicActive(false)
        audio.setActivePlaybackConfigurationsFor(emptyList(), false)
        audio.setActiveRecordingConfigurations(emptyList(), false)
    }

    /** 销毁本轮宿主服务，取消所有生产观察与重申任务 */
    @After
    fun tearDown() {
        if (::controller.isInitialized) controller.destroy()
        shadowOf(Looper.getMainLooper()).idle()
        SplayerPlayerBridge.fadeDurationMs = 0L
        SplayerPlayerBridge.appInForeground = false
        SplayerPlayerBridge.sink = null
    }

    /** 对端仍持有焦点且缓冲没有音轨时，音乐不得主动抢回；这是尚未满足的产品要求 */
    @Test
    fun bufferingOwnerMustNotBePreemptedByBlindFallback() {
        service.play()
        takePeerFocus(17L)
        assertEquals(TimingFocusOwner.PEER, audio.owner)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(4_500))
        println("SAFETY expectedPlayWhenReady=false actual=${exo.playWhenReady} " +
            "owner=${audio.owner} requests=${audio.requests}")
        assertFalse("B站仍在缓冲且未释放焦点，SPlayer 不应自行起播", exo.playWhenReady)
        assertEquals("B站仍在缓冲且未释放焦点，不应被静默兜底抢占",
            TimingFocusOwner.PEER, audio.owner)
    }

    /** 重放 A 的请求到起播间隔，确认实际服务在对端起播前抢回焦点 */
    @Test
    fun currentServicePreemptsBeforeEmpiricalPeerStart() {
        service.play()
        val requestedAt = SystemClock.elapsedRealtime()
        takePeerFocus(17L)
        val before = publicObservation()
        assertEquals(TimingFocusOwner.PEER, audio.owner)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(5_968))
        val reclaim = audio.requests.last { it.caller == TimingFocusOwner.SPLAYER }
        assertEquals(AudioManager.AUDIOFOCUS_REQUEST_GRANTED, reclaim.response)
        assertEquals(TimingFocusOwner.PEER, reclaim.before)
        assertTrue(reclaim.atMs - requestedAt < 5_968L)
        assertTrue(exo.playWhenReady)
        assertEquals(1, peerLosses)
        peerAudioActive(true)
        assertTrue("已经恢复的服务不会仅因后来对端发声而重新进入焦点等待", exo.playWhenReady)
        println("A requestToReclaimMs=${reclaim.atMs - requestedAt} peerStartMs=5968 " +
            "previousOwner=${reclaim.before} observation=$before")
    }

    /** 重放 B 的有效 LOSS 晚到，c02 不应误当旧请求丢弃，但会等待现有四秒兜底 */
    @Test
    fun delayedValidLossAfterReleaseStillWaitsFallback() {
        service.play()
        val requestedAt = SystemClock.elapsedRealtime()
        val peer = takePeerFocus(5_168L)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(4_733))
        manager.abandonAudioFocusRequest(peer)
        assertEquals(TimingFocusOwner.NONE, audio.owner)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(435))
        assertFalse(exo.playWhenReady)
        val atLoss = publicObservation()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6))
        assertTrue(exo.playWhenReady)
        val reclaim = audio.requests.last { it.caller == TimingFocusOwner.SPLAYER }
        assertEquals(TimingFocusOwner.NONE, reclaim.before)
        assertTrue(reclaim.atMs - requestedAt - 5_168L >= 4_000L)
        println("B abandonToLossMs=435 lossToReclaimMs=${reclaim.atMs - requestedAt - 5168} " +
            "abandonToReclaimMs=${reclaim.atMs - requestedAt - 4733} observation=$atLoss")
    }

    /** 同一有效 LOSS 与相同公开输入，无法区分仍缓冲的拥有者和已经释放的拥有者 */
    @Test
    fun bufferingAndReleasedOwnersHaveIdenticalPublicInputs() {
        service.play()
        val peer = takePeerFocus(0L)
        shadowOf(Looper.getMainLooper()).idle()
        val buffering = publicObservation()
        assertEquals(TimingFocusOwner.PEER, audio.owner)
        assertFalse(exo.playWhenReady)
        manager.abandonAudioFocusRequest(peer)
        val released = publicObservation()
        assertEquals(TimingFocusOwner.NONE, audio.owner)
        assertEquals(buffering, released)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6))
        assertTrue(exo.playWhenReady)
        println("AMBIGUITY buffering=$buffering released=$released")
    }

    /** DELAY_OK 不会在普通媒体拥有者后被动等待，公开请求仍获准并抢占 */
    @Test
    fun acceptsDelayedGainStillPreemptsOrdinaryOwner() {
        service.play()
        takePeerFocus(0L)
        shadowOf(Looper.getMainLooper()).idle()
        val observation = publicObservation()
        val delayed = recoveryProbe(true)
        val result = manager.requestAudioFocus(delayed)
        assertEquals(AudioManager.AUDIOFOCUS_REQUEST_GRANTED, result)
        assertEquals(TimingFocusOwner.SPLAYER, audio.owner)
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(1, peerLosses)
        println("DELAY_OK ordinary result=$result preempted=true observation=$observation")
    }

    /** 锁定焦点拥有者才让 DELAY_OK 排队，没有该标志时请求被拒 */
    @Test
    fun delayedGainQueuesOnlyBehindLockedOwner() {
        service.play()
        val peer = takePeerFocus(0L)
        shadowOf(Looper.getMainLooper()).idle()
        audio.peerLocked = true
        var delayedGains = 0
        assertEquals(AudioManager.AUDIOFOCUS_REQUEST_FAILED,
            manager.requestAudioFocus(recoveryProbe(false)))
        assertEquals(AudioManager.AUDIOFOCUS_REQUEST_DELAYED,
            manager.requestAudioFocus(recoveryProbe(true) { delayedGains += 1 }))
        assertEquals(TimingFocusOwner.PEER, audio.owner)
        assertEquals(0, peerLosses)
        assertEquals(0, delayedGains)
        manager.abandonAudioFocusRequest(peer)
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(TimingFocusOwner.SPLAYER, audio.owner)
        assertEquals(1, delayedGains)
    }

    /** 观察过发声仍不能证明后续静默意味着焦点已释放，短暂缓冲也会被重申抢占 */
    @Test
    fun observedAudioThenQuietStillCanPreemptBufferingOwner() {
        service.play()
        takePeerFocus(0L)
        peerAudioActive(true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(600))
        peerAudioActive(false)
        val quietAt = SystemClock.elapsedRealtime()
        assertEquals(TimingFocusOwner.PEER, audio.owner)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(exo.playWhenReady)
        val reclaim = audio.requests.last { it.caller == TimingFocusOwner.SPLAYER }
        assertEquals(TimingFocusOwner.PEER, reclaim.before)
        assertEquals(1, peerLosses)
        println("ARMED quietToReclaimMs=${reclaim.atMs - quietAt} preempted=true")
    }

    /** 无焦点但仍活跃发声的媒体也应让服务等待，不能仅凭焦点归属忽略媒体活动 */
    @Test
    fun activeMediaStillBlocksProductionReclaim() {
        service.play()
        val peer = takePeerFocus(0L)
        peerAudioActive(true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(TimingFocusOwner.PEER, audio.owner)
        val audible = publicObservation()
        manager.abandonAudioFocusRequest(peer)
        val activeNoFocus = publicObservation()
        assertEquals(audible, activeNoFocus)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        peerAudioActive(false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(exo.playWhenReady)
        println("ACTIVE_NO_FOCUS audible=$audible activeNoFocus=$activeNoFocus")
    }

    /** clientVolume 静音轨被参考框架过滤，独立的 isMusicActive 为真仍阻止当前服务恢复 */
    @Test
    fun referenceClientMuteFilterIsSeparateFromMusicActivityFlag() {
        service.play()
        val peer = takePeerFocus(0L)
        peerAudioActive(true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(600))
        val configuration = manager.activePlaybackConfigurations.single()
        assertTrue(ReflectionHelpers.callInstanceMethod(configuration, "isActive"))
        val clientMute: Int = ReflectionHelpers.getStaticField(
            AudioPlaybackConfiguration::class.java, "MUTED_BY_CLIENT_VOLUME",
        )
        ReflectionHelpers.setField(configuration, "mMutedState", clientMute)
        assertFalse(ReflectionHelpers.callInstanceMethod(configuration, "isActive"))
        manager.abandonAudioFocusRequest(peer)
        assertEquals(TimingFocusOwner.NONE, audio.owner)
        assertTrue(manager.activePlaybackConfigurations.isEmpty())
        assertTrue(manager.isMusicActive)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        println("CLIENT_MUTED referenceActive=false configs=0 " +
            "musicActiveControlled=true owner=NONE autoResume=false")
        audio.setIsMusicActive(false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(exo.playWhenReady)
    }

    /** 缓冲时用户明确暂停取消盲兜底，不抢占尚未释放的对端 */
    @Test
    fun explicitPauseCancelsBufferingReclaim() {
        service.play()
        takePeerFocus(0L)
        shadowOf(Looper.getMainLooper()).idle()
        val session: MediaSession = ReflectionHelpers.getField(service, "session")
        session.player.pause()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(TimingFocusOwner.PEER, audio.owner)
        assertEquals(0, peerLosses)
    }

    /**
     * 用公开请求建立对端模型拥有者，并按原日志投递有效 LOSS
     * @param lossDelayMs - 从对端请求到服务处理 LOSS 的延迟
     * @returns 对端实际创建的请求，供模拟正常 abandon
     */
    private fun takePeerFocus(lossDelayMs: Long): PlatformFocusRequest {
        audio.lossDeliveryDelayMs = lossDelayMs
        val peer = PlatformFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build())
            .setAcceptsDelayedFocusGain(true)
            .setWillPauseWhenDucked(true)
            .setOnAudioFocusChangeListener({ change ->
                if (change == AudioManager.AUDIOFOCUS_LOSS) peerLosses += 1
            }, Handler(Looper.getMainLooper()))
            .build()
        assertEquals(AudioManager.AUDIOFOCUS_REQUEST_GRANTED, manager.requestAudioFocus(peer))
        return peer
    }

    /**
     * 构造仅用于实验的恢复请求，未接入生产代码
     * @param delayed - 是否允许锁定拥有者后的延迟焦点
     * @param onGain - 延迟焦点真正获准后的观察回调
     * @returns 公开焦点请求
     */
    private fun recoveryProbe(delayed: Boolean, onGain: () -> Unit = {}): PlatformFocusRequest =
        PlatformFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
            .setAcceptsDelayedFocusGain(delayed)
            .setOnAudioFocusChangeListener({ change ->
                if (change == AudioManager.AUDIOFOCUS_GAIN) onGain()
            }, Handler(Looper.getMainLooper()))
            .build()

    /**
     * 提供普通应用实际可读取的音频观察，不含模型拥有者或音量
     * @returns 音频模式、活跃标志与可见配置的用途 / 内容类型
     */
    private fun publicObservation(): String =
        "mode=${manager.mode},music=${manager.isMusicActive},configs=" +
            manager.activePlaybackConfigurations.map {
                it.audioAttributes.usage to it.audioAttributes.contentType
            } + ",recordings=${manager.activeRecordingConfigurations.size}"

    /**
     * 设置对端公开可见的活跃音频输入，同时触发生产播放配置回调
     * @param active - 是否存在活跃媒体轨
     */
    private fun peerAudioActive(active: Boolean) {
        audio.setIsMusicActive(active)
        val configs = if (active) {
            listOf(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_UNKNOWN).build())
        } else emptyList()
        audio.setActivePlaybackConfigurationsFor(configs, true)
    }
}
