package com.splayer.next.plugins

import android.media.AudioAttributes as PlatformAudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.BaseMediaSource
import androidx.media3.exoplayer.source.MediaPeriod
import androidx.media3.exoplayer.source.MediaSource.MediaPeriodId
import androidx.media3.exoplayer.upstream.Allocator
import androidx.media3.session.MediaSession
import java.time.Duration
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ServiceController
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowAudioManager
import org.robolectric.shadows.ShadowLog
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter

/** 只统计系统边界调用，焦点响应仍使用 Robolectric 原有实现 */
@Implements(AudioManager::class)
class CountingFocusAudioManager : ShadowAudioManager() {
    var requests = 0
        private set
    var onRequest: (() -> Unit)? = null

    /**
     * 记录普通 GAIN 申请次数并保留系统影子的请求与响应
     * @param request - 服务提交的焦点请求
     * @returns 原系统影子的响应
     */
    @Implementation
    override fun requestAudioFocus(request: android.media.AudioFocusRequest): Int {
        requests += 1
        onRequest?.invoke()
        return super.requestAudioFocus(request)
    }
}

/** 通过服务实际创建的 ExoPlayer、MediaSession 与主线程任务验证播放意愿，不模拟音频输出 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], shadows = [CountingFocusAudioManager::class])
@LooperMode(LooperMode.Mode.PAUSED)
class FocusRecoveryServiceTest {
    private lateinit var controller: ServiceController<SplayerPlaybackService>
    private lateinit var service: SplayerPlaybackService
    private lateinit var exo: ExoPlayer
    private lateinit var audio: ShadowAudioManager
    private var playTransitions = 0
    private var bufferingTransitions = 0
    private var serviceDestroyed = false

    /** 创建完整播放服务，保留生产的焦点所有权、Exo 回调与会话控制路径 */
    @Before
    fun setUp() {
        SplayerPlayerBridge.fadeDurationMs = 0L
        SplayerPlayerBridge.appInForeground = false
        SplayerPlayerBridge.sink = null
        SplayerPlayerBridge.ownRecordingSessionIds.clear()
        controller = Robolectric.buildService(SplayerPlaybackService::class.java).create()
        service = controller.get()
        exo = field("player") as ExoPlayer
        audio = shadowOf(service.getSystemService(AudioManager::class.java))
        exo.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_BUFFERING) bufferingTransitions += 1
            }

            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                if (playWhenReady) playTransitions += 1
            }
        })
    }

    /** 销毁宿主服务及其实际播放器，取消观察任务，不访问任何设备 */
    @After
    fun tearDown() {
        if (::controller.isInitialized && !serviceDestroyed) controller.destroy()
        shadowOf(Looper.getMainLooper()).idle()
        SplayerPlayerBridge.fadeDurationMs = 0L
        SplayerPlayerBridge.appInForeground = false
        SplayerPlayerBridge.sink = null
        SplayerPlayerBridge.ownRecordingSessionIds.clear()
    }

    /** 系统策略永久失焦后不根据静默重新申请焦点 */
    @Test
    fun systemPermanentLossNeverCompensates() {
        val request = beginReadyPlayback()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(150))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 共存首次播放、重复播放、会话与自动加载都不向系统申请焦点 */
    @Test
    fun coexistEveryPlaybackEntrySkipsSystemRequest() {
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        service.play()
        service.play()
        (field("session") as MediaSession).player.play()
        service.prepare("file:///coexist.wav", emptyMap(), "coexist", true, onReady = {}, onFailed = {})
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(0, focusRequests())
        assertTrue(exo.playWhenReady)
    }

    /** 共存切入放弃旧请求并恢复用户音量，旧回调不能控制输出 */
    @Test
    fun coexistEntryAbandonsDuckedRequestAndRejectsOldCallbacks() {
        service.setVolume(0.7f)
        val request = beginReadyPlayback()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(exo.playWhenReady)
        assertEquals(0.7f, exo.volume, 0.0001f)
        assertTrue(field("focusRequest") == null)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
        assertEquals(1, focusRequests())
    }

    /** 手动暂停后切入共存不恢复旧意图，明确播放仍受重叠硬原因约束 */
    @Test
    fun coexistModeChangeCannotReviveManualPauseOrBypassHardCauses() {
        service.play()
        service.pause()
        val requests = focusRequests()
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        assertFalse(exo.playWhenReady)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        audio.setActivePlaybackConfigurationsFor(
            listOf(PlatformAudioAttributes.Builder().setUsage(PlatformAudioAttributes.USAGE_ALARM).build()), true,
        )
        service.play()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        audio.setActivePlaybackConfigurationsFor(emptyList(), true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(exo.playWhenReady)
        assertEquals(requests, focusRequests())
    }

    /** 共存只靠周期巡检发现录音，录音结束后不依赖播放配置回调也能恢复 */
    @Test
    fun coexistPollingDetectsAndReleasesRecordingWithoutPlaybackCallback() {
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        service.play()
        assertTrue(exo.playWhenReady)
        val format = AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(44_100).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build()
        val recording = ReflectionHelpers.callConstructor(
            AudioRecordingConfiguration::class.java,
            ClassParameter.from(Integer.TYPE, 10_042),
            ClassParameter.from(Integer.TYPE, 901),
            ClassParameter.from(Integer.TYPE, MediaRecorder.AudioSource.MIC),
            ClassParameter.from(AudioFormat::class.java, format),
            ClassParameter.from(AudioFormat::class.java, format),
            ClassParameter.from(Integer.TYPE, 0),
            ClassParameter.from(String::class.java, "other.test.recorder"),
        )
        audio.setActiveRecordingConfigurations(listOf(recording), false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        audio.setActiveRecordingConfigurations(emptyList(), false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertTrue("无播放配置回调时也必须继续巡检并恢复", exo.playWhenReady)
        assertEquals(0, focusRequests())
        assertEquals(2, playTransitions)
    }

    /** 同一意图重排巡检后，手动执行旧任务不能取消当前任务 */
    @Test
    fun staleCoexistWatchCannotClearReplacementTask() {
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        service.play()
        val stale = field("focusWatchTask") as Runnable
        service.onAppForeground()
        val current = field("focusWatchTask") as Runnable
        assertFalse(stale === current)
        stale.run()
        assertSame(current, field("focusWatchTask"))
        service.getSystemService(AudioManager::class.java).mode = AudioManager.MODE_IN_COMMUNICATION
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        service.getSystemService(AudioManager::class.java).mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertTrue(exo.playWhenReady)
        assertEquals(0, focusRequests())
    }

    /** 原生偏好中旧续播值被持久迁移，不隐式打开实验恢复 */
    @Test
    fun legacyNativePreferenceIsPersistedAsSystem() {
        val prefs = service.getSharedPreferences("splayer_audio_focus", android.content.Context.MODE_PRIVATE)
        for (raw in listOf("resume", "invalid")) {
            prefs.edit().putString("mode", raw).commit()
            assertEquals(AudioFocusMode.SYSTEM, AudioFocusModeStore.read(service))
            assertEquals("system", prefs.getString("mode", null))
        }
        AudioFocusModeStore.write(service, AudioFocusMode.EXPERIMENTAL_RESUME)
        assertEquals(AudioFocusMode.EXPERIMENTAL_RESUME, AudioFocusModeStore.read(service))
    }

    /** 实验资格覆盖两分钟视频，等待不消耗实际申请额度 */
    @Test
    fun experimentalWaitsForLongPeerPlayback() {
        service.onAudioModeChanged(AudioFocusMode.fromWire("experimental"))
        shadowOf(Looper.getMainLooper()).idle()
        val request = beginReadyPlayback()
        audio.setActivePlaybackConfigurationsFor(
            listOf(PlatformAudioAttributes.Builder().setUsage(PlatformAudioAttributes.USAGE_MEDIA).build()),
            true,
        )
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(125))
        assertEquals(requests, focusRequests())
        audio.setActivePlaybackConfigurationsFor(emptyList(), true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertEquals(requests + 1, focusRequests())
        assertTrue(exo.playWhenReady)
    }

    /** 有效语音暂停的主歌仍拥有实验恢复资格，等待两分钟对端停止后只申请一次 */
    @Test
    fun experimentalOwnedPreviewWaitsForLongPeerAndRecovers() {
        val request = beginOwnedPreview()
        audio.setActivePlaybackConfigurationsFor(
            listOf(PlatformAudioAttributes.Builder().setUsage(PlatformAudioAttributes.USAGE_MEDIA).build()), true,
        )
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        val requests = focusRequests()
        assertTrue("预览暂停不能丢失原主歌补偿资格", field("focusCompensation") != null)
        assertEquals(null, (field("audioPolicy") as AudioPolicyStateMachine).preview)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(125))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
        audio.setActivePlaybackConfigurationsFor(emptyList(), true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(1500))
        assertEquals("不足原有静默预算时不能申请", requests, focusRequests())
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(requests + 1, focusRequests())
        assertTrue(exo.playWhenReady)
    }

    /** 系统和实验模式的有效主歌预览结束于DUCK后，GAIN恢复且不额外申请焦点 */
    @Test
    fun ownedPreviewEndingDuringDuckResumesOnGain() {
        for (mode in listOf(AudioFocusMode.SYSTEM, AudioFocusMode.EXPERIMENTAL_RESUME)) {
            service.onAudioModeChanged(mode)
            shadowOf(Looper.getMainLooper()).idle()
            val request = beginReadyPlayback()
            val token = field("currentToken") as String
            assertTrue(service.beginPreview("duck-ended", token).getBoolean("ownsPause"))
            request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
            val requests = focusRequests()
            service.endPreview("duck-ended", true)
            assertFalse(exo.playWhenReady)
            request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
            assertTrue("DUCK期间结束预览后的GAIN必须恢复主歌", exo.playWhenReady)
            assertEquals(requests, focusRequests())
            assertEquals(null, field("focusCompensation"))
        }
    }

    /** 关闭产生的DUCK等待仍受手动暂停/停止/换歌撤销，不恢复旧主歌 */
    @Test
    fun manualCommandsCancelPreviewEndedDuringDuck() {
        for (action in listOf("pause", "stop", "track")) {
            val request = beginReadyPlayback()
            val token = field("currentToken") as String
            assertTrue(service.beginPreview("duck-close", token).getBoolean("ownsPause"))
            request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
            service.endPreview("duck-close", true)
            when (action) {
                "pause" -> service.pause()
                "stop" -> service.stop()
                else -> service.prepare("file:///duck-replacement.wav", emptyMap(), "duck-replacement", false, true, onReady = {}, onFailed = {})
            }
            val requests = focusRequests()
            request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
            assertFalse(action, exo.playWhenReady)
            assertEquals(requests, focusRequests())
        }
    }

    /** 原主歌手动暂停时，预览没有暂停归属也不能建立实验补偿账户 */
    @Test
    fun experimentalPrePausedPreviewHasNoCompensation() {
        service.onAudioModeChanged(AudioFocusMode.EXPERIMENTAL_RESUME)
        shadowOf(Looper.getMainLooper()).idle()
        beginReadyPlayback()
        service.pause()
        val token = field("currentToken") as String
        assertTrue(service.beginPreview("pre-paused", token).getBoolean("accepted"))
        assertFalse(service.beginPreview("stale", token).getBoolean("accepted"))
        assertFalse((field("audioPolicy") as AudioPolicyStateMachine).preview!!.ownsPause)
        deliverPermanentLoss()
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(150))
        assertEquals(null, field("focusCompensation"))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 手动暂停、停止和换歌先撤销语音归属，旧主歌不能获得补偿资格 */
    @Test
    fun experimentalRevokedPreviewCannotCreateCompensation() {
        for (action in listOf("pause", "stop", "track")) {
            beginOwnedPreview()
            when (action) {
                "pause" -> service.pause()
                "stop" -> service.stop()
                else -> service.prepare("file:///replacement.wav", emptyMap(), "replacement", false, true, onReady = {}, onFailed = {})
            }
            assertEquals(null, (field("audioPolicy") as AudioPolicyStateMachine).preview)
            deliverPermanentLoss()
            val requests = focusRequests()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
            assertEquals(null, field("focusCompensation"))
            assertEquals(action, requests, focusRequests())
            assertFalse(exo.playWhenReady)
        }
    }

    /** 已由有效预览建立的补偿仍被手动暂停、停止和换歌撤销 */
    @Test
    fun experimentalManualActionsCancelOwnedPreviewCompensation() {
        for (action in listOf("pause", "stop", "track")) {
            val request = beginOwnedPreview()
            request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
            assertTrue(field("focusCompensation") != null)
            when (action) {
                "pause" -> service.pause()
                "stop" -> service.stop()
                else -> service.prepare("file:///manual-replacement.wav", emptyMap(), "manual-replacement", false, true, onReady = {}, onFailed = {})
            }
            val requests = focusRequests()
            assertEquals(null, field("focusCompensation"))
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
            assertEquals(action, requests, focusRequests())
            assertFalse(exo.playWhenReady)
        }
    }

    /** 硬中断先撤销语音暂停归属，永久LOSS不能据此新建预算 */
    @Test
    fun experimentalHardRevokedPreviewCannotCreateCompensation() {
        beginOwnedPreview()
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        ReflectionHelpers.callInstanceMethod<Any?>(service, "observeHardInterruption")
        assertEquals(null, (field("audioPolicy") as AudioPolicyStateMachine).preview)
        deliverPermanentLoss()
        val requests = focusRequests()
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertEquals(null, field("focusCompensation"))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 预览失焦后的旧重复回调不能取消当前等待或重置已有账户 */
    @Test
    fun experimentalDuplicatePreviewLossKeepsBudgetAndWait() {
        val request = beginOwnedPreview()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        val budget = field("focusCompensation")
        val wait = field("focusCompensationWait")
        assertTrue(budget != null && wait != null)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        assertSame(budget, field("focusCompensation"))
        assertSame(wait, field("focusCompensationWait"))
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertEquals(requests + 1, focusRequests())
        assertSame(budget, field("focusCompensation"))
        assertTrue(exo.playWhenReady)
    }

    /** 同意图的每次预览永久失焦复用账户，成功恢复也不能重置三次申请额度 */
    @Test
    fun experimentalRepeatedPreviewLossDoesNotRefillBudget() {
        service.onAudioModeChanged(AudioFocusMode.EXPERIMENTAL_RESUME)
        shadowOf(Looper.getMainLooper()).idle()
        beginReadyPlayback()
        val requests = focusRequests()
        var budget: Any? = null
        repeat(4) {
            markPlayerReady()
            val token = field("currentToken") as String
            assertTrue(service.beginPreview("repeat-$it", token).getBoolean("ownsPause"))
            audio.lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
            if (it == 0) budget = field("focusCompensation") else assertSame(budget, field("focusCompensation"))
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        }
        assertEquals(requests + 3, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /**
     * 使用实际服务建立当前就绪主歌的有效语音暂停归属
     * @returns 原主歌系统焦点请求
     */
    private fun beginOwnedPreview(): ShadowAudioManager.AudioFocusRequest {
        service.onAudioModeChanged(AudioFocusMode.EXPERIMENTAL_RESUME)
        shadowOf(Looper.getMainLooper()).idle()
        val request = beginReadyPlayback()
        val token = field("currentToken") as String
        assertTrue(service.beginPreview("voice", token).getBoolean("ownsPause"))
        assertFalse(exo.isPlaying)
        assertFalse(exo.playWhenReady)
        return request
    }

    /** 直接向服务传递永久失焦输入，覆盖已经撤销旧请求的无权限归属 */
    private fun deliverPermanentLoss() {
        ReflectionHelpers.callInstanceMethod<Unit>(service, "handleFocusLoss",
            ClassParameter.from(ExoPlayer::class.java, exo),
            ClassParameter.from(Boolean::class.javaPrimitiveType, true))
    }

    /** 同一意图获焦后再次永久丢失不能续充三次额度 */
    @Test
    fun experimentalSuccessfulGainDoesNotRefillBudget() {
        service.onAudioModeChanged(AudioFocusMode.fromWire("experimental"))
        shadowOf(Looper.getMainLooper()).idle()
        beginReadyPlayback()
        val requests = focusRequests()
        repeat(4) {
            markPlayerReady()
            assertTrue(exo.isPlaying)
            audio.lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        }
        assertEquals(requests + 3, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 临时中断保留播放意愿，当前请求的 GAIN 只恢复一次且补回用户音量 */
    @Test
    fun transientLossThenGainRestoresPlayback() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        assertFalse(exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
        assertEquals(1f, exo.volume, 0f)
    }

    /** 正常播放时来回切换模式不重新申请或重复起播 */
    @Test
    fun leavingCoexistPausesWithoutRequestingFocus() {
        beginReadyPlayback()
        val requests = focusRequests()
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        service.onAudioModeChanged(AudioFocusMode.SYSTEM)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertFalse(exo.playWhenReady)
        assertTrue(field("focusRequest") == null)
        assertEquals(requests, focusRequests())
        assertEquals(1, playTransitions)
    }

    /** 临时失焦中切换策略保留有效请求，切换本身不能续播 */
    @Test
    fun coexistEntryRejectsTransientRequestGain() {
        val request = beginReadyPlayback()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val requests = focusRequests()
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertTrue(exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
        service.play()
        assertTrue(exo.playWhenReady)
        assertEquals(requests, focusRequests())
        assertEquals(2, playTransitions)
    }

    /** duck 中切换模式保留压低输出，当前 GAIN 才恢复用户音量 */
    @Test
    fun duckModeSwitchRestoresVolumeAndExitPauses() {
        service.setVolume(0.7f)
        val request = beginReadyPlayback()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        val requests = focusRequests()
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        service.onAudioModeChanged(AudioFocusMode.SYSTEM)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertFalse(exo.playWhenReady)
        assertEquals(0.7f, exo.volume, 0.0001f)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals(0.7f, exo.volume, 0.0001f)
        assertEquals(requests, focusRequests())
        assertEquals(1, playTransitions)
    }

    /** 通信与闹钟并存时解除通信不能提前恢复，切换模式也不能绕过闹钟 */
    @Test
    fun multipleHardCausesAndModeSwitchWaitForAllCauses() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        audio.setActivePlaybackConfigurationsFor(
            listOf(PlatformAudioAttributes.Builder().setUsage(PlatformAudioAttributes.USAGE_ALARM).build()),
            true,
        )
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        val requests = focusRequests()
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        audio.setActivePlaybackConfigurationsFor(emptyList(), true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(exo.playWhenReady)
        assertEquals(requests, focusRequests())
        assertEquals(2, playTransitions)
    }

    /** 用户暂停后硬条件已解除，明确播放仍能恢复且不会卡在旧观察 */
    @Test
    fun manualPlayAfterPausedHardInterruptionCanResume() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        service.pause()
        manager.mode = AudioManager.MODE_NORMAL
        service.play()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** 真实播放的永久失焦在连续静默确认后申请一次并恢复 */
    @Test
    fun permanentPlayingLossCompensatesAfterTwoSecondsQuiet() {
        val oldRequest = beginPlayingPermanentLoss()
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(1999))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(1))
        assertEquals("两秒静默后应实际申请一次补偿焦点", requests + 1, focusRequests())
        assertTrue(exo.playWhenReady)
        assertFalse(oldRequest === audio.lastAudioFocusRequest)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(requests + 1, focusRequests())
    }

    /** 停播回调刷新自身活动时间，HAL 尾波不能重置已有补偿静默计时 */
    @Test
    fun ownPlaybackStandbyTailPreservesCompensationQuietSince() {
        service.onAudioModeChanged(AudioFocusMode.EXPERIMENTAL_RESUME)
        shadowOf(Looper.getMainLooper()).idle()
        val request = beginReadyPlayback()
        val listener = field("playerListener") as Player.Listener
        listener.onIsPlayingChanged(true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(5))
        markPlayerReady()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        val stoppedAt = SystemClock.elapsedRealtime()
        val wait = field("focusCompensationWait")!!
        val quietSince = ReflectionHelpers.getField<Long?>(wait, "quietSince")
        assertTrue(quietSince != null)
        audio.setIsMusicActive(true)
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1))
        assertTrue(
            "HAL 尾波不应打断停播后的静默确认",
            quietSince == ReflectionHelpers.getField<Long?>(wait, "quietSince"),
        )
        assertEquals(stoppedAt, field("lastOwnAudioActiveAt"))
        assertEquals(requests, focusRequests())
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1))
        assertEquals(requests + 1, focusRequests())
        assertTrue(exo.playWhenReady)
    }

    /** 观察开始时账户已耗尽应保留额度记录，并准确记录预算耗尽原因 */
    @Test
    fun exhaustedCompensationStopsObservationWithoutInvalidatingOwner() {
        beginPlayingPermanentLoss()
        val budget = field("focusCompensation")!!
        ReflectionHelpers.setField(budget, "requests", 3)
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1))
        assertSame(budget, field("focusCompensation"))
        assertTrue(field("focusCompensationWait") == null)
        assertTrue(field("focusCompensationTask") == null)
        assertEquals(requests, focusRequests())
        val stops = ShadowLog.getLogsForTag("SplayerRecovery")
            .filter { it.msg.contains("event=compensation_observation_stop") }
        assertTrue(stops.last().msg.contains("source=request_budget_exhausted"))
        assertFalse(stops.any { it.msg.contains("source=owner_changed") })
    }

    /** 对端持续发声期间不补偿，静默后才申请新焦点，旧回调不能恢复 */
    @Test
    fun permanentCompensationWaitsWhilePeerStaysActive() {
        val oldRequest = beginPlayingPermanentLoss()
        audio.setActivePlaybackConfigurationsFor(
            listOf(PlatformAudioAttributes.Builder().setUsage(PlatformAudioAttributes.USAGE_MEDIA).build()),
            true,
        )
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(125))
        audio.setActivePlaybackConfigurationsFor(emptyList(), true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        oldRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals(requests + 1, focusRequests())
        assertTrue(exo.playWhenReady)
    }

    /** 静默不足两秒时恢复发声，连续确认必须重新计时 */
    @Test
    fun briefQuietDoesNotTriggerPermanentCompensation() {
        beginPlayingPermanentLoss()
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(1500))
        audio.setActivePlaybackConfigurationsFor(
            listOf(PlatformAudioAttributes.Builder().setUsage(PlatformAudioAttributes.USAGE_MEDIA).build()),
            true,
        )
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(30))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 连续拒绝时严格只发起三次补偿，不接受已拒绝请求的迟到 GAIN */
    @Test
    fun deniedCompensationMakesExactlyThreeRequests() {
        beginPlayingPermanentLoss()
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(8))
        assertEquals("实际补偿申请必须恰好三次", requests + 3, focusRequests())
        val denied = audio.lastAudioFocusRequest
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(120))
        denied.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals(requests + 3, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 用户暂停立即撤销静默等待 */
    @Test
    fun pauseCancelsPermanentCompensationBeforeFirstRequest() {
        beginPlayingPermanentLoss()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1))
        service.pause()
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 系统媒体暂停撤销已拒绝申请后的补偿重试 */
    @Test
    fun mediaSessionPauseCancelsPermanentCompensationRetry() {
        beginPlayingPermanentLoss()
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        val session = field("session") as MediaSession
        session.player.pause()
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 服务销毁撤销补偿重试 */
    @Test
    fun destroyCancelsPermanentCompensationRetry() {
        beginPlayingPermanentLoss()
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        val requests = focusRequests()
        controller.destroy()
        serviceDestroyed = true
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(requests, focusRequests())
    }

    /** 临时失焦的真实播放持续静默时仍只等待原请求 GAIN */
    @Test
    fun playingTransientLossNeverStartsCompensation() {
        val request = beginReadyPlayback()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
    }

    /** 通信模式阻止补偿申请，解除后仍在窗口内可恢复 */
    @Test
    fun hardModeBlocksCompensationUntilItEnds() {
        beginPlayingPermanentLoss()
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertEquals(requests + 1, focusRequests())
        assertTrue(exo.playWhenReady)
    }

    /** 通信模式覆盖整个窗口后解除也不会补偿 */
    @Test
    fun hardModeWaitDoesNotExpireCompensation() {
        beginPlayingPermanentLoss()
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(125))
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertEquals(requests + 1, focusRequests())
        assertTrue(exo.playWhenReady)
    }

    /** 补偿获准时新增的通信状态仍须等待，解除后不能再申请焦点 */
    @Test
    fun compensationGrantedDuringHardModeWaitsWithoutRequestingAgain() {
        beginPlayingPermanentLoss()
        val manager = service.getSystemService(AudioManager::class.java)
        val counting = Shadow.extract<CountingFocusAudioManager>(manager)
        counting.onRequest = { manager.mode = AudioManager.MODE_IN_COMMUNICATION }
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(requests + 1, focusRequests())
        assertFalse(exo.playWhenReady)
        audio.lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertTrue(exo.playWhenReady)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(requests + 1, focusRequests())
    }

    /** 补偿获准后的硬中断等待仍由用户暂停彻底取消 */
    @Test
    fun pauseCancelsCompensationGrantedDuringHardMode() {
        beginPlayingPermanentLoss()
        val manager = service.getSystemService(AudioManager::class.java)
        val counting = Shadow.extract<CountingFocusAudioManager>(manager)
        counting.onRequest = { manager.mode = AudioManager.MODE_IN_COMMUNICATION }
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        val granted = audio.lastAudioFocusRequest
        service.pause()
        val requests = focusRequests()
        manager.mode = AudioManager.MODE_NORMAL
        granted.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 补偿尚未申请时旧请求的 GAIN 无权提前播放 */
    @Test
    fun staleGainCannotBypassCompensationQuietConfirmation() {
        val stale = beginPlayingPermanentLoss()
        val requests = focusRequests()
        stale.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(1999))
        assertFalse(exo.playWhenReady)
        assertEquals(requests, focusRequests())
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(1))
        assertTrue(exo.playWhenReady)
        assertEquals(requests + 1, focusRequests())
    }

    /** 停止在第一次申请前撤销窗口 */
    @Test
    fun stopCancelsPermanentCompensation() {
        beginPlayingPermanentLoss()
        service.stop()
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 切换模式不会保留原等待恢复模式的补偿资格 */
    @Test
    fun modeChangeCancelsPermanentCompensation() {
        beginPlayingPermanentLoss()
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(requests, focusRequests())
        assertTrue(exo.playWhenReady)
    }

    /** 明确选歌替换当前意图后旧补偿窗口不得继续申请 */
    @Test
    fun replacementCancelsPermanentCompensation() {
        beginPlayingPermanentLoss()
        service.prepare("file:///new.wav", emptyMap(), "new", false, true, onReady = {}, onFailed = {})
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(requests, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /** 冷启动自动加载不拥有永久打断补偿资格 */
    @Test
    fun coldAutomaticPrepareDoesNotStartCompensation() {
        service.prepare("file:///restore.wav", emptyMap(), "restore", true, onReady = {}, onFailed = {})
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(60))
        assertEquals(0, focusRequests())
        assertFalse(exo.playWhenReady)
    }

    /**
     * 使用真实 Exo 的就绪状态建立播放，JVM 不测声学输出
     * @returns 当前系统焦点请求
     */
    private fun beginReadyPlayback(): ShadowAudioManager.AudioFocusRequest {
        service.play()
        markPlayerReady()
        assertTrue("测试前提为真实 Exo 就绪且播放", exo.isPlaying)
        return audio.lastAudioFocusRequest
    }

    /** 设置实际 Exo 的就绪状态，不创建或替换用户播放意图 */
    private fun markPlayerReady() {
        val playbackInfo = ReflectionHelpers.getField<Any>(exo, "playbackInfo")
        val readyInfo = ReflectionHelpers.callInstanceMethod<Any>(playbackInfo, "copyWithPlaybackState",
            ClassParameter.from(Integer.TYPE, Player.STATE_READY))
        ReflectionHelpers.setField(exo, "playbackInfo", readyInfo)
    }

    /**
     * 从就绪播放进入真实永久 LOSS 回调
     * @returns 已作废的旧焦点请求
     */
    private fun beginPlayingPermanentLoss(): ShadowAudioManager.AudioFocusRequest {
        service.onAudioModeChanged(AudioFocusMode.EXPERIMENTAL_RESUME)
        shadowOf(Looper.getMainLooper()).idle()
        val request = beginReadyPlayback()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        assertFalse(exo.playWhenReady)
        return request
    }

    /** 已观察与未观察到输出的永久失焦都不能凭 30 或 120 秒静默重新申请焦点 */
    @Test
    fun permanentBufferSilenceNeverRequestsFocus() {
        for (observed in listOf(false, true)) {
            service.play()
            val request = audio.lastAudioFocusRequest
            request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
            audio.setIsMusicActive(observed)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(600))
            audio.setIsMusicActive(false)
            val requests = focusRequests()
            for (seconds in listOf(30L, 120L)) {
                shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(seconds))
                assertEquals("永久失焦的缓冲静默不能重新申请 GAIN observed=$observed seconds=$seconds", requests, focusRequests())
                assertFalse("静默不能解除焦点暂停", exo.playWhenReady)
            }
            service.onAppForeground()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
            assertEquals("前台不是夺回焦点的授权", requests, focusRequests())
            assertFalse(exo.playWhenReady)
            request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
            assertFalse("永久失焦的旧 GAIN 仍应失效", exo.playWhenReady)
            service.play()
            assertTrue("明确播放可以接管", exo.playWhenReady)
            assertEquals(requests + 1, focusRequests())
        }
    }

    /** 短暂失焦在缓冲静默期间保持当前请求，只由有效 GAIN 恢复 */
    @Test
    fun transientBufferSilenceWaitsForCurrentGain() {
        for (observed in listOf(false, true)) {
            service.play()
            val request = audio.lastAudioFocusRequest
            request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
            audio.setIsMusicActive(observed)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(600))
            audio.setIsMusicActive(false)
            val requests = focusRequests()
            for (seconds in listOf(30L, 120L)) {
                shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(seconds))
                assertEquals("短暂失焦不能把原请求当作静默探针再次申请", requests, focusRequests())
                assertFalse(exo.playWhenReady)
            }
            service.onAppForeground()
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
            assertFalse(exo.playWhenReady)
            request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
            assertTrue(exo.playWhenReady)
            assertEquals(requests, focusRequests())
            assertSame(request, audio.lastAudioFocusRequest)
        }
    }

    /** 对端 duck 后缓冲静默不能恢复音量，当前 GAIN 才能解除压低 */
    @Test
    fun duckBufferSilenceKeepsSuppressedVolume() {
        service.setVolume(0.7f)
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(120))
        service.onAppForeground()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(0.14f, exo.volume, 0.0001f)
        assertEquals(requests, focusRequests())
        assertEquals(1, playTransitions)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals(0.7f, exo.volume, 0.0001f)
    }

    /** 共存保持播放但静默与切模式不能拿回对端焦点 */
    @Test
    fun coexistBufferAndModeChangeNeverReclaimFocus() {
        service.play()
        val request = audio.lastAudioFocusRequest
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        service.play()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(120))
        assertTrue(exo.playWhenReady)
        assertEquals("共存不得在对端缓冲时申请焦点", requests, focusRequests())
        service.onAudioModeChanged(AudioFocusMode.SYSTEM)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        assertEquals(requests, focusRequests())
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue("显式切入共存解除焦点暂停", exo.playWhenReady)
        service.play()
        assertTrue(exo.playWhenReady)
    }

    /** 自动换源和用户暂停后的后台重载都不能清掉夺焦点门禁 */
    @Test
    fun automaticPreparePreservesFocusAuthorityAcrossCancel() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        val requests = focusRequests()
        service.prepare("file:///replacement.wav", emptyMap(), "replacement", true, onReady = {}, onFailed = {})
        assertEquals("自动 autoPlay 换源不是明确播放", requests, focusRequests())
        assertFalse(exo.playWhenReady)
        service.pause()
        service.prepare("file:///background.wav", emptyMap(), "background", true, onReady = {}, onFailed = {})
        assertEquals("取消不能让后台重载重新申请焦点", requests, focusRequests())
        assertFalse(exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertFalse(exo.playWhenReady)
        service.play()
        assertTrue(exo.playWhenReady)
    }

    /** 硬条件先解除但系统未归还焦点时不能自动播放 */
    @Test
    fun hardInterruptionEndingBeforeGainKeepsPaused() {
        service.play()
        val request = audio.lastAudioFocusRequest
        val manager = service.getSystemService(AudioManager::class.java)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        manager.mode = AudioManager.MODE_NORMAL
        val requests = focusRequests()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(30))
        assertFalse(exo.playWhenReady)
        assertEquals(requests, focusRequests())
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
    }

    /** 读取实际交给系统影子的焦点请求次数，复用同一请求也计数 */
    private fun focusRequests(): Int =
        Shadow.extract<CountingFocusAudioManager>(service.getSystemService(AudioManager::class.java)).requests

    /** 共存断流在静默缓冲期间允许重连，但不能申请焦点 */
    @Test
    fun coexistNetworkRecoveryNeverReclaimsBufferFocus() {
        service.play()
        val request = audio.lastAudioFocusRequest
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        markNetworkError()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        val requests = focusRequests()
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(1, bufferingTransitions)
        assertTrue(exo.playWhenReady)
        assertEquals("共存静默重连不能夺回焦点", requests, focusRequests())
    }

    /** 通用停止后自动 Play 仍被阻止，明确点播新媒体可接管 */
    @Test
    fun stopAndAutomaticPlayCannotAuthorizeTakeover() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        val requests = focusRequests()
        service.stop()
        service.play(userInitiated = false)
        assertFalse(exo.playWhenReady)
        assertEquals(requests, focusRequests())
        service.prepare(
            "file:///selected.wav", emptyMap(), "selected", true,
            userInitiated = true, onReady = {}, onFailed = {},
        )
        assertTrue("明确点播保持一次操作即可播放", exo.playWhenReady)
        assertEquals(requests + 1, focusRequests())
    }

    /** 冷启动自动加载没有当前焦点时也不能把缓冲静默当成夺焦点许可 */
    @Test
    fun coldAutomaticPrepareNeedsExplicitPlay() {
        service.prepare("file:///startup.wav", emptyMap(), "startup", true, onReady = {}, onFailed = {})
        assertEquals(0, focusRequests())
        assertFalse(exo.playWhenReady)
        service.onAppForeground()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(30))
        assertEquals(0, focusRequests())
        assertFalse(exo.playWhenReady)
        service.prepare(
            "file:///selected-paused.wav", emptyMap(), "selected-paused", false,
            userInitiated = true, onReady = {}, onFailed = {},
        )
        service.prepare("file:///automatic.wav", emptyMap(), "automatic", true, onReady = {}, onFailed = {})
        assertEquals("暂停载入不授权后续自动接管", 0, focusRequests())
        assertFalse(exo.playWhenReady)
        service.prepare(
            "file:///selected.wav", emptyMap(), "selected", true,
            userInitiated = true, onReady = {}, onFailed = {},
        )
        assertEquals(1, focusRequests())
        assertTrue(exo.playWhenReady)
    }

    /** duck 中自动换源被焦点暂停时，当前 GAIN 仍恢复新媒体一次 */
    @Test
    fun duckAutomaticPrepareResumesOnCurrentGain() {
        service.setVolume(0.7f)
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        service.prepare("file:///duck-reload.wav", emptyMap(), "duck-reload", true, onReady = {}, onFailed = {})
        assertFalse(exo.playWhenReady)
        val requests = focusRequests()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue("当前 GAIN 应恢复因自动换源被暂停的新媒体", exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals(2, playTransitions)
        assertEquals(requests, focusRequests())
        assertEquals(0.7f, exo.volume, 0.0001f)
    }

    /** 已持有焦点的自动换曲继续播放且不重复向系统申请 */
    @Test
    fun ownedAutomaticPrepareKeepsCurrentFocus() {
        service.play()
        val request = audio.lastAudioFocusRequest
        val requests = focusRequests()
        service.prepare("file:///owned-next.wav", emptyMap(), "owned-next", true, onReady = {}, onFailed = {})
        assertTrue(exo.playWhenReady)
        assertEquals(requests, focusRequests())
        assertSame(request, audio.lastAudioFocusRequest)
    }

    /** 当前 GAIN 不能越过通信模式，模式解除后只续播一次且不重申已持有焦点 */
    @Test
    fun validGainWaitsForCommunicationModeToClear() {
        assertHardModeBlocksGain(AudioManager.MODE_IN_COMMUNICATION)
    }

    /** 当前 GAIN 不能越过通话模式，通话结束后保留续播意愿 */
    @Test
    fun validGainWaitsForCallModeToClear() {
        assertHardModeBlocksGain(AudioManager.MODE_IN_CALL)
    }

    /** 当前 GAIN 不能越过铃声模式，铃声结束后保留续播意愿 */
    @Test
    fun validGainWaitsForRingtoneModeToClear() {
        assertHardModeBlocksGain(AudioManager.MODE_RINGTONE)
    }

    /** 外部录音仍活跃时有效 GAIN 保持暂停，录音结束后使用已有焦点续播 */
    @Test
    fun validGainWaitsForRecordingToStop() {
        val format = AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(44_100).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build()
        val recording = ReflectionHelpers.callConstructor(
            AudioRecordingConfiguration::class.java,
            ClassParameter.from(Integer.TYPE, 10_042),
            ClassParameter.from(Integer.TYPE, 901),
            ClassParameter.from(Integer.TYPE, MediaRecorder.AudioSource.MIC),
            ClassParameter.from(AudioFormat::class.java, format),
            ClassParameter.from(AudioFormat::class.java, format),
            ClassParameter.from(Integer.TYPE, 0),
            ClassParameter.from(String::class.java, "other.test.recorder"),
        )
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        audio.setActiveRecordingConfigurations(listOf(recording), false)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertFalse("有效 GAIN 不应越过外部录音", exo.playWhenReady)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        audio.setActiveRecordingConfigurations(emptyList(), false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(exo.playWhenReady)
        assertSame(request, audio.lastAudioFocusRequest)
        assertEquals(2, playTransitions)
    }

    /** 闹钟仍发声时有效 GAIN 保持暂停，闹钟结束后使用已有焦点续播 */
    @Test
    fun validGainWaitsForAlarmToStop() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        audio.setActivePlaybackConfigurationsFor(
            listOf(PlatformAudioAttributes.Builder().setUsage(PlatformAudioAttributes.USAGE_ALARM).build()),
            true,
        )
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertFalse("有效 GAIN 不应越过闹钟播放", exo.playWhenReady)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        audio.setActivePlaybackConfigurationsFor(emptyList(), true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(exo.playWhenReady)
        assertSame(request, audio.lastAudioFocusRequest)
        assertEquals(2, playTransitions)
    }

    /** 已转为旁路暂停时再次收到有效 GAIN，仍须等待硬条件解除 */
    @Test
    fun repeatedValidGainKeepsHardInterruptionPaused() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse("重复 GAIN 不得绕过仍在生效的硬中断", exo.playWhenReady)
        assertEquals(1, playTransitions)
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(exo.playWhenReady)
        assertSame(request, audio.lastAudioFocusRequest)
        assertEquals(2, playTransitions)
    }

    /** GAIN 后等待硬中断期间主动暂停，硬条件解除也不能重新开播 */
    @Test
    fun userPauseCancelsHardInterruptionDeferredGain() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        service.pause()
        manager.mode = AudioManager.MODE_NORMAL
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
    }

    /** 系统媒体暂停取消已获得焦点但仍被硬中断压制的续播 */
    @Test
    fun sessionPauseCancelsHardInterruptionDeferredGain() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        (field("session") as MediaSession).player.pause()
        manager.mode = AudioManager.MODE_NORMAL
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
    }

    /** 系统停止取消硬中断等待并清空媒体，迟到 GAIN 不能重启 */
    @Test
    fun sessionStopCancelsHardInterruptionDeferredGain() {
        exo.setMediaItem(MediaItem.Builder().setUri("file:///stopped.wav").setMediaId("stopped").build())
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        (field("session") as MediaSession).player.stop()
        manager.mode = AudioManager.MODE_NORMAL
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(0, exo.mediaItemCount)
        assertEquals(1, playTransitions)
    }

    /** 同令牌非自动播放替换取消硬中断等待，旧任务不得开播替换媒体 */
    @Test
    fun replacementCancelsHardInterruptionDeferredGain() {
        exo.setMediaItem(MediaItem.Builder().setUri("file:///original.wav").setMediaId("same").build())
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        service.prepare("file:///replacement.wav", emptyMap(), "same", false, onReady = {}, onFailed = {})
        manager.mode = AudioManager.MODE_NORMAL
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals("same", exo.currentMediaItem?.mediaId)
        assertEquals("file:///replacement.wav", exo.currentMediaItem?.localConfiguration?.uri.toString())
        assertEquals(1, playTransitions)
    }

    /** 销毁服务取消有效 GAIN 留下的硬中断任务，旧回调不再起播 */
    @Test
    fun destroyedServiceCancelsHardInterruptionDeferredGain() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        controller.destroy()
        serviceDestroyed = true
        manager.mode = AudioManager.MODE_NORMAL
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertEquals(1, playTransitions)
    }

    /** 延迟 GAIN 之后的新 LOSS 仍须等待新的当前 GAIN */
    @Test
    fun latestLossStillSuppressesHardInterruptionDeferredGain() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        audio.setIsMusicActive(true)
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
        audio.setIsMusicActive(false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** 硬中断延迟 GAIN 保留原生错误恢复归属，解除后仍能准备当前错误媒体 */
    @Test
    fun hardInterruptionDeferredGainPreservesNetworkRecovery() {
        markNetworkError()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        assertEquals(0, bufferingTransitions)
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(1, bufferingTransitions)
        assertEquals("network", exo.currentMediaItem?.mediaId)
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** 永久失焦后旧请求已不再拥有恢复资格，迟到 GAIN 不能打断仍在播的视频 */
    @Test
    fun permanentLossRejectsLateGainFromRemovedRequest() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        audio.setIsMusicActive(true)
        assertFalse(exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertFalse("永久失焦的旧 GAIN 不应重新调用播放", exo.playWhenReady)
        assertEquals(1, playTransitions)
    }

    /** 永久失焦后明确播放才能接管，旧 LOSS 不能暂停新一轮播放 */
    @Test
    fun permanentLossRecoveryRejectsOldLoss() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        audio.setIsMusicActive(true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(600))
        assertFalse(exo.playWhenReady)
        audio.setIsMusicActive(false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse("永久失焦静默后仍等待手动播放", exo.playWhenReady)
        service.play()
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        assertTrue("旧 LOSS 不应暂停新请求的播放", exo.playWhenReady)
    }

    /** 打断中用户主动暂停取消续播，旧 GAIN 与剩余观察任务都不能开播 */
    @Test
    fun userPauseDuringInterruptionCancelsRecovery() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        service.pause()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
    }

    /** 实际媒体会话对已暂停的 Exo 再发暂停指令，也必须取消本次续播意愿 */
    @Test
    fun sessionPauseDuringInterruptionCancelsRecovery() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val session = field("session") as MediaSession
        session.player.pause()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse("系统媒体暂停不能因 Exo 已暂停而丢失用户意愿", exo.playWhenReady)
        assertEquals(1, playTransitions)
    }

    /** 控制器设置播放意愿为 false，即使 Exo 已暂停也取消恢复 */
    @Test
    fun sessionSetPlayWhenReadyFalseCancelsRecovery() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val session = field("session") as MediaSession
        session.player.playWhenReady = false
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
    }

    /** 系统停止必须取消中断恢复并清空媒体，不能让旧焦点任务重新播放 */
    @Test
    fun sessionStopDuringInterruptionCancelsRecovery() {
        exo.setMediaItem(MediaItem.Builder().setUri("file:///stopped.wav").setMediaId("stopped").build())
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val session = field("session") as MediaSession
        session.player.stop()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse("系统停止后旧 GAIN 不得重新播放", exo.playWhenReady)
        assertEquals(0, exo.mediaItemCount)
        assertEquals(1, playTransitions)
    }

    /** 网络恢复不能越过仍在生效的焦点压制 */
    @Test
    fun networkRecoveryDoesNotBypassFocusInterruption() {
        markNetworkError()
        audio.lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        audio.setIsMusicActive(true)
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse("网络恢复不得在焦点中断期间开播", exo.playWhenReady)
        assertEquals(1, playTransitions)
    }

    /** 渲染层确认接管错误后，当前与后续网络通知都不能抢先恢复原音源 */
    @Test
    fun acknowledgedErrorCancelsNetworkRecoveryOwnership() {
        markNetworkError()
        networkRestored()
        service.acknowledgeError("")
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals("渲染层接管后原生不得重新准备错误音源", 0, bufferingTransitions)
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(0, bufferingTransitions)
        assertEquals(1, playTransitions)
    }

    /** 断流后先等待焦点，GAIN 解除压制后仍能准备当前媒体项 */
    @Test
    fun networkRecoveryAfterFocusReturnsPreparesCurrentMedia() {
        markNetworkError()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        audio.setIsMusicActive(true)
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(0, bufferingTransitions)
        audio.setIsMusicActive(false)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(1, bufferingTransitions)
        assertEquals("network", exo.currentMediaItem?.mediaId)
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** RESUME 模式网络重连拿不到焦点时不能准备错误音源 */
    @Test
    fun deniedNetworkRecoveryDoesNotPrepareMedia() {
        markNetworkError()
        ReflectionHelpers.callInstanceMethod<Unit>(service, "abandonAudioFocus")
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(0, bufferingTransitions)
        assertEquals("network", exo.currentMediaItem?.mediaId)
    }

    /** 共存模式允许在其他媒体占用焦点时重连，保持原有不抢焦点策略 */
    @Test
    fun coexistNetworkRecoveryCanPrepareWithoutGrantedFocus() {
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        audio.setIsMusicActive(true)
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        markNetworkError()
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(1, bufferingTransitions)
        assertTrue(exo.playWhenReady)
        assertEquals("network", exo.currentMediaItem?.mediaId)
    }

    /** 共存模式的旁路硬中断仍压制网络恢复 */
    @Test
    fun networkRecoveryDoesNotBypassSideChannelPause() {
        service.play()
        val request = audio.lastAudioFocusRequest
        service.onAudioModeChanged(AudioFocusMode.COEXIST)
        shadowOf(Looper.getMainLooper()).idle()
        markNetworkError()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        service.getSystemService(AudioManager::class.java).mode = AudioManager.MODE_IN_CALL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1))
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        assertEquals(0, bufferingTransitions)
        assertEquals(1, playTransitions)
    }

    /** 暂停再播放建立新归属，同媒体项的旧网络任务也不能准备新一轮错误 */
    @Test
    fun oldNetworkTaskCannotRecoverNewPlayIntent() {
        markNetworkError()
        networkRestored()
        val oldTask = field("networkRecoverTask") as Runnable
        service.pause()
        service.play()
        markNetworkError(startPlayback = false)
        oldTask.run()
        assertEquals(0, bufferingTransitions)
        assertEquals("network", exo.currentMediaItem?.mediaId)
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(1, bufferingTransitions)
        assertEquals(2, playTransitions)
    }

    /** 静默收尾已排队后暂停再播，旧任务不能提前恢复新一轮中断 */
    @Test
    fun oldReclaimTaskCannotResumeNewInterruption() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(500))
        val oldTask = field("focusReclaimTask") as Runnable
        service.pause()
        service.play()
        val currentRequest = audio.lastAudioFocusRequest
        currentRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        oldTask.run()
        assertFalse(exo.playWhenReady)
        assertEquals(2, playTransitions)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6))
        assertFalse(exo.playWhenReady)
        currentRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
        assertEquals(3, playTransitions)
    }

    /** 相同媒体令牌的非自动播放替换不会被旧网络任务或 GAIN 开播 */
    @Test
    fun sameIdAutoplayFalseReplacementCancelsRecovery() {
        markNetworkError()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        networkRestored()
        val oldTask = field("networkRecoverTask") as Runnable
        service.prepare("file:///replacement.wav", emptyMap(), "network", false, onReady = {}, onFailed = {})
        oldTask.run()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        assertEquals("network", exo.currentMediaItem?.mediaId)
        assertEquals("file:///replacement.wav", exo.currentMediaItem?.localConfiguration?.uri.toString())
        assertEquals(1, playTransitions)
    }

    /** 同令牌旧确认已入主线程队列时，不能撤销新媒体发生的错误恢复 */
    @Test
    fun queuedOldAcknowledgementDoesNotCancelNewOccurrence() {
        markNetworkError()
        service.acknowledgeError("")
        service.play()
        markNetworkError(startPlayback = false)
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(1, bufferingTransitions)
        assertEquals("network", exo.currentMediaItem?.mediaId)
    }

    /** 同一播放意图中的新错误不能被上一错误已排队的确认撤销 */
    @Test
    fun queuedAcknowledgementDoesNotCancelLaterError() {
        markNetworkError()
        service.acknowledgeError("")
        markNetworkError(startPlayback = false)
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals("旧错误确认不得撤销新错误恢复", 1, bufferingTransitions)
    }

    /** 同一播放意图中的旧网络任务不能取得后来错误的恢复资格 */
    @Test
    fun oldNetworkTaskCannotClaimLaterError() {
        markNetworkError()
        networkRestored()
        val oldTask = field("networkRecoverTask") as Runnable
        markNetworkError(startPlayback = false)
        oldTask.run()
        assertEquals("旧网络任务不得准备后来错误的媒体", 0, bufferingTransitions)
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(1, bufferingTransitions)
    }

    /** 原生切到下一项时保留焦点压制，GAIN 之后才恢复新曲目和用户音量 */
    @Test
    fun nativeTransitionPreservesSuppressionUntilGain() {
        exo.setMediaItems(listOf(
            MediaItem.Builder().setUri("file:///first.wav").setMediaId("first").build(),
            MediaItem.Builder().setUri("file:///next.wav").setMediaId("next").build(),
        ))
        service.setVolume(0.7f)
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        assertEquals("普通焦点等待不轮询静默", null, field("focusWatchTask"))
        audio.setIsMusicActive(true)
        exo.seekToNextMediaItem()
        ReflectionHelpers.callInstanceMethod<Unit>(service, "handleFocusQuietReached")
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals("next", exo.currentMediaItem?.mediaId)
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
        assertEquals(0.7f, exo.volume, 0.0001f)
    }

    /** 同媒体令牌的下一项也有独立恢复归属，旧任务不能准备新的错误 */
    @Test
    fun nativeSameIdTransitionCancelsOldNetworkTask() {
        markNetworkError()
        exo.addMediaItem(MediaItem.Builder().setUri("file:///same-id-next.wav").setMediaId("network").build())
        networkRestored()
        val oldTask = field("networkRecoverTask") as Runnable
        exo.seekToNextMediaItem()
        markNetworkError(startPlayback = false)
        oldTask.run()
        assertEquals(0, bufferingTransitions)
        assertEquals("file:///same-id-next.wav", exo.currentMediaItem?.localConfiguration?.uri.toString())
        networkRestored()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(1, bufferingTransitions)
    }

    /** 重复系统播放不产生 Exo 状态变化，当前原生切歌仍须在十二秒后停止并报告超时 */
    @Test
    fun repeatedSessionPlayStillTimesOutBufferingTransition() {
        exo.setMediaSources(listOf(BufferingMediaSource("first"), BufferingMediaSource("next")))
        exo.prepare()
        service.play()
        exo.seekToNextMediaItem()
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals("next", exo.currentMediaItem?.mediaId)
        assertEquals(Player.STATE_BUFFERING, exo.playbackState)
        assertTrue(exo.playWhenReady)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        val transitions = bufferingTransitions
        (field("session") as MediaSession).player.play()
        assertEquals("重复播放不能依赖新的缓冲回调", transitions, bufferingTransitions)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(9))
        assertEquals("新播放意图不能沿用旧超时期限", Player.STATE_BUFFERING, exo.playbackState)
        assertFalse(service.statusSnapshot().has("lastError"))
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertEquals("当前切歌超时必须停流", Player.STATE_IDLE, exo.playbackState)
        assertEquals(
            "预置切歌缓冲超时 (timeout)",
            service.statusSnapshot().getJSONObject("lastError").getString("message"),
        )
        assertEquals("next", exo.currentMediaItem?.mediaId)
    }

    /** 相同令牌的后一媒体项不能被已取消的切歌任务提前停止，但仍保留自身超时 */
    @Test
    fun canceledTransitionWatchdogCannotStopLaterSameIdMedia() {
        exo.setMediaSources(listOf(
            BufferingMediaSource("first"), BufferingMediaSource("next"), BufferingMediaSource("next"),
        ))
        exo.prepare()
        service.play()
        exo.seekToNextMediaItem()
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(Player.STATE_BUFFERING, exo.playbackState)
        val oldTask = field("transitionWatchdogTask") as Runnable
        exo.seekToNextMediaItem()
        shadowOf(Looper.getMainLooper()).idle()
        oldTask.run()
        assertEquals(2, exo.currentMediaItemIndex)
        assertEquals("next", exo.currentMediaItem?.mediaId)
        assertEquals("旧切歌超时不得停止后来的同令牌媒体", Player.STATE_BUFFERING, exo.playbackState)
        assertFalse(service.statusSnapshot().has("lastError"))
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(12))
        assertEquals(Player.STATE_IDLE, exo.playbackState)
        assertEquals(
            "预置切歌缓冲超时 (timeout)",
            service.statusSnapshot().getJSONObject("lastError").getString("message"),
        )
    }

    /** 销毁时撤销恢复，即使已取得任务引用再执行也不能产生新播放 */
    @Test
    fun destroyedServiceRejectsCapturedRecoveryTasks() {
        markNetworkError()
        networkRestored()
        val networkTask = field("networkRecoverTask") as Runnable
        audio.lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        service.getSystemService(AudioManager::class.java).mode = AudioManager.MODE_IN_COMMUNICATION
        audio.lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        val watchTask = field("focusWatchTask") as Runnable
        controller.destroy()
        serviceDestroyed = true
        networkTask.run()
        watchTask.run()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertEquals(1, playTransitions)
        assertEquals(0, bufferingTransitions)
    }

    /** 耳机断开广播是真实取消事件，旧 GAIN 与网络恢复都不能重播 */
    @Test
    fun becomingNoisyCancelsNetworkAndFocusRecovery() {
        markNetworkError()
        val request = audio.lastAudioFocusRequest
        networkRestored()
        service.sendBroadcast(Intent(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
        shadowOf(Looper.getMainLooper()).idle()
        assertFalse(exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
        assertEquals(0, bufferingTransitions)
    }

    /** 更新会话元数据后的新替身也必须保留系统暂停对播放意愿的控制 */
    @Test
    fun metadataReplacementKeepsSessionPauseOwnership() {
        service.play()
        service.applyNowPlaying(MediaMetadata.Builder().setTitle("Focus recovery").build(), false)
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val session = field("session") as MediaSession
        session.player.pause()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
    }

    /** 系统会话的播放与暂停通过服务生效，已主动暂停时旧 GAIN 不得起播 */
    @Test
    fun sessionPlayPauseAndAlreadyPausedGainRespectIntent() {
        val session = field("session") as MediaSession
        session.player.play()
        val request = audio.lastAudioFocusRequest
        assertTrue(exo.playWhenReady)
        session.player.pause()
        assertFalse(exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
        session.player.playWhenReady = true
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** duck 只压低实际 Exo 音量，GAIN 恢复用户音量且不重启播放 */
    @Test
    fun duckThenGainRestoresVolumeWithoutRestart() {
        service.setVolume(0.7f)
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        assertTrue(exo.playWhenReady)
        assertEquals(0.14f, exo.volume, 0.0001f)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertEquals(0.7f, exo.volume, 0.0001f)
        assertEquals(1, playTransitions)
    }

    /** duck 动画中主动暂停会取消恢复任务，迟到 GAIN 不得使旧淡入再次起播 */
    @Test
    fun userPauseDuringDuckFadeCancelsRecovery() {
        service.setVolume(0.7f)
        SplayerPlayerBridge.fadeDurationMs = 120L
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(30))
        service.pause()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        assertEquals(0.7f, exo.volume, 0.0001f)
        assertEquals(1, playTransitions)
    }

    /** 永久失焦未观察到对端发声时同样等待明确播放 */
    @Test
    fun unobservedPermanentLossStillRecovers() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6))
        assertFalse("永久失焦静默后仍等待手动播放", exo.playWhenReady)
        service.play()
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** 活跃媒体配置消失与前台都不能授权，明确播放才恢复 */
    @Test
    fun activeMediaConfigBlocksRecoveryInForegroundAndBackground() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        audio.setIsMusicActive(false)
        audio.setActivePlaybackConfigurationsFor(
            listOf(
                PlatformAudioAttributes.Builder().setUsage(PlatformAudioAttributes.USAGE_MEDIA).build(),
            ),
            true,
        )
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        service.onAppForeground()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        audio.setActivePlaybackConfigurationsFor(emptyList(), true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse("永久失焦静默后仍等待手动播放", exo.playWhenReady)
        service.play()
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** 竞争媒体停声再发声都保持暂停，明确播放才接管 */
    @Test
    fun reclaimRechecksAudioThatReturnsDuringDebounce() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        audio.setIsMusicActive(true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(600))
        audio.setIsMusicActive(false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(500))
        audio.setIsMusicActive(true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        audio.setIsMusicActive(false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse("永久失焦静默后仍等待手动播放", exo.playWhenReady)
        service.play()
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** 用户暂停取消已经安排的静默收尾，旧请求不能绕过取消结果 */
    @Test
    fun pauseCancelsScheduledReclaim() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        audio.setIsMusicActive(true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(600))
        audio.setIsMusicActive(false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(500))
        service.pause()
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
    }

    /** 通话模式持续存在时不得自动恢复 */
    @Test
    fun callModeBlocksRecovery() {
        assertHardModeBlocksRecovery(AudioManager.MODE_IN_CALL)
    }

    /** 通信音频模式持续存在时不得自动恢复 */
    @Test
    fun communicationModeBlocksRecovery() {
        assertHardModeBlocksRecovery(AudioManager.MODE_IN_COMMUNICATION)
    }

    /** 来电铃声模式持续存在时不得自动恢复 */
    @Test
    fun ringtoneModeBlocksRecovery() {
        assertHardModeBlocksRecovery(AudioManager.MODE_RINGTONE)
    }

    /** 录音已活跃时明确播放必须保持无输出，解除后明确播放可以起播 */
    @Test
    fun manualPlaybackWhileRecordingNeverStartsOutput() {
        val format = AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(44_100).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build()
        val recording = ReflectionHelpers.callConstructor(
            AudioRecordingConfiguration::class.java,
            ClassParameter.from(Integer.TYPE, 10_042),
            ClassParameter.from(Integer.TYPE, 901),
            ClassParameter.from(Integer.TYPE, MediaRecorder.AudioSource.MIC),
            ClassParameter.from(AudioFormat::class.java, format),
            ClassParameter.from(AudioFormat::class.java, format),
            ClassParameter.from(Integer.TYPE, 0),
            ClassParameter.from(String::class.java, "other.test.recorder"),
        )
        audio.setActiveRecordingConfigurations(listOf(recording), false)
        service.play()
        assertFalse("明确播放不能越过已活跃录音", exo.playWhenReady)
        assertEquals(0, playTransitions)
        audio.setActiveRecordingConfigurations(emptyList(), false)
        service.play()
        assertTrue(exo.playWhenReady)
        assertEquals(1, playTransitions)
    }

    /** 外部录音阻止恢复，结束后仍须当前 GAIN */
    @Test
    fun recordingBlocksRecoveryUntilItStops() {
        service.play()
        val request = audio.lastAudioFocusRequest
        assertEquals(1, playTransitions)
        val format = AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(44_100).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build()
        val recording = ReflectionHelpers.callConstructor(
            AudioRecordingConfiguration::class.java,
            ClassParameter.from(Integer.TYPE, 10_042),
            ClassParameter.from(Integer.TYPE, 901),
            ClassParameter.from(Integer.TYPE, MediaRecorder.AudioSource.MIC),
            ClassParameter.from(AudioFormat::class.java, format),
            ClassParameter.from(AudioFormat::class.java, format),
            ClassParameter.from(Integer.TYPE, 0),
            ClassParameter.from(String::class.java, "other.test.recorder"),
        )
        audio.setActiveRecordingConfigurations(listOf(recording), false)
        service.play()
        assertFalse("明确播放也必须避让已观察到的录音", exo.playWhenReady)
        assertEquals(1, playTransitions)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        audio.setActiveRecordingConfigurations(emptyList(), false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6))
        assertFalse("硬条件解除不能替代当前 GAIN", exo.playWhenReady)
        assertEquals(1, playTransitions)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** 闹钟用途的音频活动阻止恢复，结束后仍须当前 GAIN */
    @Test
    fun alarmBlocksRecoveryUntilItStops() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        audio.setActivePlaybackConfigurationsFor(
            listOf(
                PlatformAudioAttributes.Builder().setUsage(PlatformAudioAttributes.USAGE_ALARM).build(),
            ),
            true,
        )
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        audio.setActivePlaybackConfigurationsFor(emptyList(), true)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6))
        assertFalse("硬条件解除不能替代当前 GAIN", exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** 明确播放申请被拒后保留意愿，下一次明确播放可恢复 */
    @Test
    fun deniedReclaimPreservesRecoveryIntent() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        service.play()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6))
        assertFalse(exo.playWhenReady)
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(3))
        assertFalse("申请失败不能靠静默自动重试", exo.playWhenReady)
        service.play()
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** 同一临时请求重复丢失与恢复不会吞掉意愿或重启已经恢复的播放 */
    @Test
    fun duplicateTransientLossAndGainResumeOnce() {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /** 重复永久打断时，排队晚到的旧 GAIN 与 LOSS 不得影响当前打断或恢复 */
    @Test
    fun queuedOldCallbacksDoNotAffectRepeatedInterruption() {
        service.play()
        val oldRequest = audio.lastAudioFocusRequest
        oldRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6))
        assertFalse(exo.playWhenReady)
        service.play()
        val currentRequest = audio.lastAudioFocusRequest
        currentRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        audio.setIsMusicActive(true)
        Handler(Looper.getMainLooper()).postDelayed({
            oldRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
            oldRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        }, 200L)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse(exo.playWhenReady)
        audio.setIsMusicActive(false)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertFalse("永久失焦静默后仍等待手动播放", exo.playWhenReady)
        service.play()
        assertTrue(exo.playWhenReady)
        assertEquals(3, playTransitions)
        currentRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        assertTrue(exo.playWhenReady)
    }

    /**
     * 验证有效 GAIN 仍受硬音频模式压制，解除后使用已持有焦点续播
     * @param mode - 通话、通信或铃声音频模式
     */
    private fun assertHardModeBlocksGain(mode: Int) {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = mode
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertFalse("有效 GAIN 不应越过仍在生效的硬音频模式", exo.playWhenReady)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        assertEquals(1, playTransitions)
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(400))
        assertFalse("硬条件解除仍须经过现有静默去抖", exo.playWhenReady)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(exo.playWhenReady)
        assertSame(request, audio.lastAudioFocusRequest)
        assertEquals(2, playTransitions)
    }

    /**
     * 验证硬音频模式与焦点归还都满足后恢复
     * @param mode - 通话、通信或铃声音频模式
     */
    private fun assertHardModeBlocksRecovery(mode: Int) {
        service.play()
        val request = audio.lastAudioFocusRequest
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val manager = service.getSystemService(AudioManager::class.java)
        manager.mode = mode
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(10))
        assertFalse(exo.playWhenReady)
        manager.mode = AudioManager.MODE_NORMAL
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6))
        assertFalse("硬条件解除不能替代当前 GAIN", exo.playWhenReady)
        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertTrue(exo.playWhenReady)
        assertEquals(2, playTransitions)
    }

    /**
     * 读取服务实际创建的播放器或会话，不重写生产状态判定
     * @param name - 字段名
     * @returns 当前字段值
     */
    private fun field(name: String): Any? =
        SplayerPlaybackService::class.java.getDeclaredField(name)
            .apply { isAccessible = true }
            .get(service)

    /**
     * 合成断流错误，错误记录仍由真实服务监听器处理，播放器保持实际 IDLE 状态
     * @param startPlayback - 是否建立首次播放意愿
     */
    private fun markNetworkError(startPlayback: Boolean = true) {
        if (startPlayback) {
            exo.setMediaItem(MediaItem.Builder().setUri("file:///network.wav").setMediaId("network").build())
            service.play()
        }
        exo.stop()
        (field("playerListener") as Player.Listener).onPlayerError(
            PlaybackException("network offline", null, PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED),
        )
        assertEquals(Player.STATE_IDLE, exo.playbackState)
    }

    /** 触发系统联网入口，延迟重连由服务真实主线程任务执行 */
    private fun networkRestored() {
        val callback = field("networkCallback") as ConnectivityManager.NetworkCallback
        val network = ReflectionHelpers.callConstructor(Network::class.java, ClassParameter.from(Integer.TYPE, 1))
        callback.onLost(network)
        callback.onAvailable(network)
        shadowOf(Looper.getMainLooper()).idle()
    }

    /**
     * 不发布媒体时间轴，让真实 Exo 保持等待音源的缓冲状态，无网络或音频输出
     * @param mediaId - 媒体项令牌
     */
    private class BufferingMediaSource(private val mediaId: String) : BaseMediaSource() {
        /** 返回带独立令牌的占位媒体项 */
        override fun getMediaItem(): MediaItem =
            MediaItem.Builder().setUri("file:///$mediaId.wav").setMediaId(mediaId).build()

        /**
         * 保持时间轴未就绪以模拟音源等待
         * @param mediaTransferListener - Exo 传输观察器
         */
        override fun prepareSourceInternal(mediaTransferListener: TransferListener?) = Unit

        /** 时间轴等待期间没有音源异常 */
        override fun maybeThrowSourceInfoRefreshError() = Unit

        /**
         * 未发布时间轴的音源不应进入媒体周期创建
         * @param id - 媒体周期标识
         * @param allocator - Exo 缓冲分配器
         * @param startPositionUs - 起始位置微秒
         */
        override fun createPeriod(id: MediaPeriodId, allocator: Allocator, startPositionUs: Long): MediaPeriod =
            error("等待时间轴的音源不应创建媒体周期")

        /**
         * 未创建媒体周期，无需释放
         * @param mediaPeriod - 待释放媒体周期
         */
        override fun releasePeriod(mediaPeriod: MediaPeriod) = Unit

        /** 占位音源没有需要释放的资源 */
        override fun releaseSourceInternal() = Unit
    }
}
