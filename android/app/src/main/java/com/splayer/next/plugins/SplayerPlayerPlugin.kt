package com.splayer.next.plugins

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioPlaybackConfiguration
import android.media.MediaMetadataRetriever
import android.media.audiofx.Equalizer
import android.media.audiofx.LoudnessEnhancer
import android.media.audiofx.Visualizer
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.service.notification.StatusBarNotification
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.BitmapLoader
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.session.CommandButton
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaNotification
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.ListeningExecutorService
import com.google.common.util.concurrent.MoreExecutors
import com.splayer.next.BuildConfig
import com.splayer.next.R
import com.splayer.next.RendererKeepAlive
import com.splayer.next.overlay.PlaybackSample
import com.splayer.next.plugins.quickjs.FileNativePluginStorage
import com.splayer.next.plugins.quickjs.NativePluginLoader
import com.splayer.next.plugins.quickjs.NativePluginSandbox
import com.splayer.next.plugins.quickjs.NativePluginUrlResolver
import com.splayer.next.plugins.quickjs.PluginScriptSpec
import java.io.File
import java.io.IOException
import java.util.concurrent.Callable
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

/** 原生当前媒体项的身份，供后台浮窗与通知预取对齐歌词归属 */
internal data class PlaybackItemSnapshot(
    val itemKey: String,
    val trackId: String,
)

/**
 * 原生播放事件出口
 *
 * 播放实现在前台服务里，插件只负责把服务的事件转发给 WebView。两者同一进程，
 * 通过这个单例挂载引用，避免为一次事件走 AIDL 或广播
 */
internal object SplayerPlayerBridge {
    /** 事件接收方，由插件在加载时注册 */
    interface Sink {
        /**
         * 推送一条原生事件
         * @param event - 事件名，与渲染层 `plugins/player.ts` 中的事件名一致
         * @param payload - 事件负载
         */
        fun emit(event: String, payload: JSObject)
    }

    /** 当前插件的事件接收方，未注册时事件直接丢弃 */
    @Volatile
    var sink: Sink? = null

    /** 当前播放服务实例，未启动时为 null */
    @Volatile
    var service: SplayerPlaybackService? = null

    /** 应用当前是否在前台，供可能先于界面启动或被系统单独重建的播放服务恢复状态 */
    @Volatile
    var appInForeground: Boolean = false

    /** 浮窗的媒体项归属监听，后台切歌时用于同步预取歌词 */
    private val playbackItemObservers = CopyOnWriteArraySet<(PlaybackItemSnapshot) -> Unit>()

    /** 原生预取歌词时间轴变更监听，供浮窗在 WebView 冻结时直接取用 */
    private val nativeLyricObservers = CopyOnWriteArraySet<(String) -> Unit>()

    /**
     * 返回当前媒体项快照，便于浮窗首次显示时补读原生已切到的曲目
     * @returns 当前媒体项身份，服务尚未启动或未装载时为 null
     */
    fun playbackItemSnapshot(): PlaybackItemSnapshot? =
        service?.playbackItemSnapshot()?.takeIf { it.itemKey.isNotEmpty() }

    /**
     * 注册媒体项切换监听并立即回放当前项，避免插件加载晚于切歌时漏接
     * @param observer - 接收当前媒体项身份的回调
     * @returns 取消注册的回调
     */
    fun addPlaybackItemObserver(observer: (PlaybackItemSnapshot) -> Unit): () -> Unit {
        playbackItemObservers.add(observer)
        playbackItemSnapshot()?.let(observer)
        return { playbackItemObservers.remove(observer) }
    }

    /** 通知后台监听方当前媒体项已切换 */
    fun notifyPlaybackItemChanged() {
        val snapshot = playbackItemSnapshot() ?: return
        playbackItemObservers.forEach { it(snapshot) }
    }

    /**
     * 注册原生预取歌词时间轴变更监听
     * @param observer - 收到歌词归属键变化的回调
     * @returns 取消注册的回调
     */
    fun addNativeLyricObserver(observer: (String) -> Unit): () -> Unit {
        nativeLyricObservers.add(observer)
        return { nativeLyricObservers.remove(observer) }
    }

    /**
     * 通知监听方原生预取时间轴已更新
     * @param itemKey - 变化的歌词归属键
     */
    fun notifyNativeLyricChanged(itemKey: String) {
        nativeLyricObservers.forEach { it(itemKey) }
    }

    /**
     * 读取当前曲目可供浮窗兜底的通知栏歌词时间轴
     * @param itemKey - 歌词归属键
     * @returns 时间轴，不存在时为 null
     */
    fun nativeNotificationLyricTimeline(itemKey: String): NotificationLyricTimeline? =
        service?.notificationLyricTimelineForOverlay(itemKey)

    /**
     * 读取当前曲目的展示标题与歌手，供浮窗无歌词时占位
     * @returns 标题与歌手
     */
    fun currentTrackDisplayForOverlay(): Pair<String, String> =
        service?.currentTrackDisplayForOverlay() ?: ("" to "")

    /**
     * 淡入淡出时长，单位毫秒，0 表示播放与暂停直接切换
     *
     * 放在桥接单例而不是服务里：渲染层启动时就会下发这个设置，为存一个数字去绑定服务会顺带拉起前台通知
     */
    @Volatile
    var fadeDurationMs: Long = 0L

    /**
     * 推送事件
     * @param event - 事件名
     * @param payload - 事件负载
     */
    fun emit(event: String, payload: JSObject) {
        sink?.emit(event, payload)
    }

    /**
     * 当前音频焦点模式，设置页切换时直接更新
     *
     * 与淡入淡出时长一样放在桥接单例：渲染层启动时会主动下发，不需要为存一个值绑定服务
     */
    @Volatile
    var audioMode: AudioFocusMode = AudioFocusMode.RESUME

    /** 自身采集服务正在使用的录音会话，旁路识别其他应用录音时据此排除自己 */
    val ownRecordingSessionIds: MutableSet<Int> =
        java.util.concurrent.ConcurrentHashMap.newKeySet()

    /** 进程级共享原生元数据队列，服务尚未启动时也可安全缓存渲染层推送的快照 */
    val nativeTrackQueue: NativeTrackQueue = NativeTrackQueue()

    /** 进程级待确认原生追加曲目 delta 存储，供回前台或 WebView 重建后重放 */
    val nativeQueueDeltaStore: NativeQueueDeltaStore = NativeQueueDeltaStore()

    /** 渲染层同步的原生心动模式续推配置 */
    @Volatile
    var nativeHeartModeConfig: NativeHeartModeConfig = NativeHeartModeConfig()

    /** 渲染层同步的原生后台取址配置快照（含运行时总开关） */
    @Volatile
    var nativeResolveConfig: NativeResolveConfig = NativeResolveConfig()

    /** 渲染层同步的内存内置插件脚本（如 Vite `?raw` 注入的 chksz），供原生后台沙箱懒加载 */
    @Volatile
    var nativePluginSpecs: List<PluginScriptSpec> = emptyList()
}

/**
 * 预置窗口里的一首曲目
 *
 * 音源地址与鉴权头由渲染层解析好再交过来：原生侧不掌握队列真值，
 * 冻结期间只能按这份清单逐首前进
 */
class NextWindowItem(
    val url: String,
    val headers: Map<String, String>,
    val mediaId: String,
    val metadata: MediaMetadata,
    val lyricKey: String = "",
)

/** 焦点暂停后先等自身音频轨停稳，避免把暂停前的自身活跃状态当成其他应用 */
private const val FOCUS_SETTLE_MS = 400L

/** 用户回到应用且系统已安静时的续播去抖，尽快接上同时避开瞬间静音 */
private const val FOCUS_FOREGROUND_RESUME_DELAY_MS = 200L

/** 永久丢失后对方停声的续播去抖，避开视频短暂缓冲与停顿 */
private const val FOCUS_PERMANENT_RESUME_DELAY_MS = 700L

/** 短暂丢失没等到系统递回 GAIN 时的兜底去抖，避免和仍在缓冲的视频抢焦点 */
private const val FOCUS_TRANSIENT_RESUME_DELAY_MS = 1_500L

/** 中断期间观察其他应用播放活动的巡检间隔 */
private const val FOCUS_WATCH_INTERVAL_MS = 500L

/** 永久丢焦点后始终未观察到对方发声（静音视频广告/短促提示音）时的兜底续播等待（毫秒） */
internal const val FOCUS_PERMANENT_UNARMED_RESUME_DELAY_MS = 4_000L

/** 短暂丢焦点后既未收到 GAIN 又未观察到对方发声时的兜底续播等待（毫秒） */
internal const val FOCUS_TRANSIENT_UNARMED_RESUME_DELAY_MS = 6_000L

/** 流媒体网络重试最少次数，吸收 Wi-Fi 与蜂窝切换时的短暂抖动 */
private const val MEDIA_LOAD_MIN_RETRY_COUNT = 5

/** 预置下一首的最小重试次数：预置直链可能已提前解析数分钟，快速失败交由渲染层刷新新链更稳妥 */
private const val PREARM_LOAD_MIN_RETRY_COUNT = 2

/**
 * 判断原生预置切歌后是否已触发起播缓冲看门狗超时
 * @param expectedToken - 切歌时登记的曲目令牌
 * @param currentToken - 当前曲目令牌
 * @param playWhenReady - 播放器是否仍处于起播意图
 * @param playbackState - 当前 Media3 播放状态
 * @returns 需要强制终止卡死缓冲并抛错交由渲染层刷源时返回 true
 */
internal fun shouldTriggerTransitionWatchdog(
    expectedToken: String,
    currentToken: String,
    playWhenReady: Boolean,
    playbackState: Int,
): Boolean =
    expectedToken.isNotEmpty() &&
        expectedToken == currentToken &&
        playWhenReady &&
        playbackState != Player.STATE_READY &&
        playbackState != Player.STATE_ENDED

/**
 * 未观察到对方发声时，需要连续静默多久才触发兜底续播
 * @param permanentLoss - 是否收到过永久丢失
 * @returns 连续静默阈值（毫秒）
 */
internal fun unarmedFocusResumeDelayMs(permanentLoss: Boolean): Long =
    if (permanentLoss) FOCUS_PERMANENT_UNARMED_RESUME_DELAY_MS
    else FOCUS_TRANSIENT_UNARMED_RESUME_DELAY_MS

/**
 * 判断尚未观察到对方发声时是否已满足兜底续播条件
 *
 * 静音自动播放广告或短于 400ms 的提示音抢占焦点后，系统里不会出现其他活跃音频配置；
 * 确认当前没有通话、录音、闹钟等硬中断后，前台立即放行、后台连续静默达阈值即兜底恢复，
 * 避免焦点状态机无限空转导致永久停播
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
 * 其他应用还在发声时不抢焦点；只有对方确实静默了足够久，且已观察到对方发声或回到前台时才续播
 * @param wantsPlay - 用户是否仍希望播放
 * @param interrupted - 当前是否处于焦点中断
 * @param otherAudioActive - 当前是否还有其他应用在发声
 * @param resumeArmed - 是否已观察到对方发声，或永久丢失后用户已回到前台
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
 * 判断是否处于需要观察其他应用播放活动的中断状态
 * @param wantsPlay - 用户是否仍希望播放
 * @param interrupted - 当前是否处于焦点中断
 * @param hasPlayer - 原生播放器是否已创建
 * @returns 是否需要观察续播时机
 */
internal fun shouldWatchAudioFocusRecovery(
    wantsPlay: Boolean,
    interrupted: Boolean,
    hasPlayer: Boolean,
): Boolean = wantsPlay && interrupted && hasPlayer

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

/**
 * 前台播放服务
 *
 * 播放器必须活在服务里：WebView 退到后台甚至 Activity 被回收后，音频与通知栏控制要继续可用。
 * MediaSessionService 会在开始播放时把自身提升为前台服务，通知栏与锁屏控制由 Media3 生成
 */
class SplayerPlaybackService : MediaSessionService() {
    companion object {
        /** 位置推送间隔，与渲染层 5Hz 的节流节奏保持一致 */
        private const val POSITION_INTERVAL_MS = 200L

        /** 载入超时，超过后按失败返回，避免渲染层一直等待 */
        private const val PREPARE_TIMEOUT_MS = 15_000L

        /** 预置切歌后的起播缓冲看门狗时长，避免过期/卡死预置链在 0:00 无限无声缓冲 */
        private const val TRANSITION_PREPARE_TIMEOUT_MS = 12_000L

        /** 系统网络恢复后等待渲染层先刷源的宽限时间，超时未接管则由原生兜底重连 */
        private const val NATIVE_NETWORK_RECOVER_DELAY_MS = 1_500L

        /** 自身刚停播后的 HAL 待机尾波容忍窗口，避免 isMusicActive 把自己的尾波误判成其他应用 */
        private const val OWN_AUDIO_STANDBY_GRACE_MS = 3_500L

        /** FFT 推送的频段数，渲染层按索引读取，缺失索引按 0 处理 */
        private const val FFT_BINS = 64

        /** 频谱归一化上限，经验值，让常见音量落在 0..1 区间 */
        private const val FFT_SCALE = 60.0

        /** 通知栏点击回到应用时的请求码 */
        private const val REQUEST_OPEN_APP = 1001

        /** 自定义会话指令：下一首，队列真值在渲染层，原生只负责把意图抛回去 */
        const val ACTION_NEXT = "com.splayer.next.action.NEXT"

        /** 自定义会话指令：上一首 */
        const val ACTION_PREVIOUS = "com.splayer.next.action.PREVIOUS"

        /** 自定义会话指令：收藏当前曲目 */
        const val ACTION_TOGGLE_LIKE = "com.splayer.next.action.TOGGLE_LIKE"

        /** 播放通知的通道与 id，占位前台通知与正式播放通知共用，正式通知出现时原地覆盖 */
        private const val PLAYBACK_CHANNEL_ID = "splayer_playback"

        /** 播放通知 id */
        private const val PLAYBACK_NOTIFICATION_ID = 1001

        /** 服务侧日志标签，与 logcat 里现存的服务日志保持一致 */
        private const val TAG_SERVICE = "SplayerPlaybackService"

        /** 通知栏歌词行最大字符数，超出截断，避免把通知栏挤坏 */
        private const val LYRIC_TEXT_LIMIT = 40

        /** 需要向控制器声明的自定义指令，通知栏按钮据此出现在会话上 */
        private val CUSTOM_SESSION_ACTIONS = listOf(ACTION_PREVIOUS, ACTION_NEXT, ACTION_TOGGLE_LIKE)

        /** 淡入淡出的推进步长，12ms 一步，200ms 的默认时长约 16 步 */
        private const val FADE_STEP_MS = 12L

        /** 通知保活间隔，必须短于 Media3 的 10 分钟前台超时，否则暂停满超时后服务已退回后台 */
        private const val NOTIFICATION_KEEPALIVE_MS = 2 * 60 * 1000L

        /** 元数据里携带曲目 id 的键，通知栏收藏靠它在渲染层不在场时定位曲目 */
        const val EXTRA_TRACK_ID = "com.splayer.next.extra.TRACK_ID"

        /** 元数据里携带曲目来源的键，决定收藏能否在原生侧闭环 */
        const val EXTRA_SOURCE = "com.splayer.next.extra.SOURCE"

        /** 渲染层收藏状态版本，用于丢弃迟到的旧回写 */
        const val EXTRA_LIKED_REVISION = "com.splayer.next.extra.LIKED_REVISION"

        /** 元数据里携带播放项歌词归属键，渲染层据此把预置时间轴绑定到具体播放项 */
        const val EXTRA_ITEM_KEY = "com.splayer.next.extra.ITEM_KEY"

        /** 元数据里携带播放项在队列里的下标，重复曲目据此恢复准确位置 */
        const val EXTRA_QUEUE_INDEX = "com.splayer.next.extra.QUEUE_INDEX"

        /** 只有本地曲目的收藏能由原生直接落盘，其余来源依赖渲染层在线 */
        private const val SOURCE_LOCAL = "local"
    }

    /** 播放器实例，服务销毁时释放 */
    private var player: ExoPlayer? = null

    /** 媒体会话，负责通知栏、锁屏与蓝牙控制 */
    private var session: MediaSession? = null

    /** 通知栏展示的当前歌词行，空串表示无歌词，由渲染层推送 */
    @Volatile
    private var lyricLine: String = ""

    /** 紧随当前行的下一条歌词，无歌词时为空串 */
    @Volatile
    private var lyricNextLine: String = ""

    /** 通知正文用的歌词文本：首句还没开始时用下一条占位，避免正文只剩歌手 */
    private val notificationLyric: String
        get() = if (lyricLine.isNotEmpty()) lyricLine else lyricNextLine

    /** 是否把歌词行当作通知标题，曲名与歌手随之移到副标题 */
    @Volatile
    private var lyricAsTitle: Boolean = false

    /** 当前播放项的歌词归属键：装载批次 token 或预置窗口项自己的 lyricKey */
    @Volatile
    private var currentItemKey: String = ""

    /** 初次装载的当前项歌词归属键，窗口循环绕回队首时它没有窗口项的 extras，靠它保留时间轴 */
    @Volatile
    private var rootItemKey: String = ""

    /** 根媒体项没有自己的 metadata，保存渲染层最近一次为根曲目下发的展示数据 */
    @Volatile
    private var rootMetadata: MediaMetadata = MediaMetadata.EMPTY

    /** 根曲目的渲染层身份，绕回根项时补回，避免通知与收藏丢失归属 */
    @Volatile
    private var rootTrackId: String = ""

    /** 根曲目来源，绕回根项时与身份一并补回 */
    @Volatile
    private var rootSource: String = ""

    /** 按播放项身份索引的歌词时间轴存储，负责渲染层与原生预取结果的版本合并 */
    private val lyricTimelineStore = NotificationLyricTimelineStore()

    /** 当前曲目是否已收藏，通知卡片据此切换爱心图标 */
    @Volatile
    private var likedCurrent: Boolean = false

    /** 当前曲目的渲染层 id，渲染层不在场时由原生据此代写收藏 */
    @Volatile
    private var currentTrackId: String = ""

    /** 当前曲目来源，非本地来源的收藏拿不到原生登录态，只能交回渲染层 */
    @Volatile
    private var currentSource: String = ""

    /** 曲目原始元数据，歌词标题模式下以它为基准派生，开关关闭后据此还原 */
    @Volatile
    private var baseMetadata: MediaMetadata = MediaMetadata.EMPTY

    /** MediaSession 当前读到的元数据，与元数据替身里那份保持一致，用来判断是否需要换替身 */
    @Volatile
    private var sessionMetadata: MediaMetadata = MediaMetadata.EMPTY

    /** 播放通知的构建入口，留一份最近产物供进不了前台时降级落地 */
    private var notificationProvider: PlaybackNotificationProvider? = null

    /** 系统均衡器，跟随播放会话 id 创建 */
    private var equalizer: Equalizer? = null

    /** 均衡器所挂的音频会话标识，会话变化后旧效果器必须重建 */
    private var equalizerSessionId: Int = C.AUDIO_SESSION_ID_UNSET

    /** 前置增益，ExoPlayer 没有独立的前置放大环节，用响度增强近似 */
    private var loudness: LoudnessEnhancer? = null

    /** 用户请求的均衡器设置，未成功落到音频会话前只作为待应用配置保留 */
    private var equalizerEnabled: Boolean = false
    private var equalizerBands: FloatArray = FloatArray(0)
    private var equalizerPreamp: Float = 0f

    /** 当前已实际写入系统效果器的状态，读取播放信息时只以它为准 */
    private var equalizerActive: Boolean = false
    private var equalizerAppliedBands: FloatArray = FloatArray(0)
    private var pitchSemitones: Int = 0
    private var pitchSync: Boolean = true

    /** 频谱采集器，仅在渲染层申请时创建 */
    private var visualizer: Visualizer? = null

    /** 当前载入批次标识，随事件一起下发，渲染层据此丢弃过期推送 */
    private var currentToken: String = ""

    /** 已预置进队列的后续曲目标识，顺序即播放顺序，非空时原生可以在曲尾自行前进 */
    private var armedMediaIds: List<String> = emptyList()

    /** 预置窗口是否覆盖完整一轮队列，为 true 时曲尾交给播放器整体循环 */
    private var loopWindow: Boolean = false

    /** 单曲循环开关，与窗口循环互斥，两者都由 applyPlaybackMode 落到播放器上 */
    private var repeatOne: Boolean = false

    /** 上一个生效的曲目标识，用来分辨同一首重播与整轮队列回到开头 */
    private var lastPlayedMediaId: String = ""

    /** 最近一次观察到的当前媒体项下标：重复曲目共享规范歌词身份，只能用具体队列位置判断是否跨项循环 */
    private var lastObservedItemIndex: Int = -1

    /** 初次装载曲目在队列里的下标，窗口绕回根项时用来回填 */
    private var rootQueueIndex: Int = -1

    /** 原生当前媒体项对应的队列下标，渲染层重建后据此恢复播放项身份 */
    private var currentQueueIndex: Int = -1

    /** 载入结果回调，非 null 表示正在等待 READY */
    private var onPrepared: ((JSObject) -> Unit)? = null

    /** 载入失败回调 */
    private var onPrepareFailed: ((String) -> Unit)? = null

    /** 载入超时任务，就绪、失败或重新载入时必须取消，避免旧任务误杀新曲加载 */
    private var prepareTimeoutTask: Runnable? = null

    /** 原生预置切歌后的起播看门狗，防止预置源卡死在 BUFFERING 导致切歌后无声 */
    private var transitionWatchdogTask: Runnable? = null

    /** 最近一次原生自动切歌尚未真正出声的曲目令牌，用于在切歌后迟到的 BUFFERING 时补挂看门狗 */
    private var pendingTransitionToken: String = ""

    /** 后台 JIT 补窗专用单线程 IO 执行器，严禁阻塞 ExoPlayer 主线程或 Binder */
    private val nativeReplenishExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "splayer-native-jit").apply { isDaemon = true }
    }

    /** 后台心动模式续推专用单线程 IO 执行器，避免与 JIT 补窗网络请求互相阻塞 */
    private val nativeHeartReplenishExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "splayer-native-heart").apply { isDaemon = true }
    }

    /** 后台原生歌词预取专用单线程 IO 执行器，避免阻塞 ExoPlayer 主线程或 Binder */
    private val nativeLyricPrefetchExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "splayer-native-lyric").apply { isDaemon = true }
    }

    /** 进程级共享网易云原生 eapi 客户端，复用 SplayerHttpClients 的持久化 CookieJar */
    private val neteaseEapiClient by lazy { NeteaseEapiClient.forContext(applicationContext) }

    /** 原生 QuickJS 插件沙箱（仅使用 anonymousClient，禁止携带宿主 Cookie） */
    private var nativePluginUrlResolverInstance: NativePluginUrlResolver? = null

    private fun obtainNativePluginUrlResolver(): NativePluginUrlResolver {
        nativePluginUrlResolverInstance?.let { return it }
        return synchronized(this) {
            nativePluginUrlResolverInstance ?: run {
                val appContext = applicationContext
                val dataRoot = appContext.getExternalFilesDir(null) ?: appContext.filesDir
                val anonymousClient = SplayerHttpClients.get(appContext).anonymousClient
                val sandbox = NativePluginSandbox.createAnonymous(
                    anonymousClient = anonymousClient,
                    storage = FileNativePluginStorage(dataRoot),
                    onLog = { pluginId, level, message ->
                        ProcessGuard.note(appContext, "[plugin:$pluginId:$level] $message")
                    },
                )
                NativePluginUrlResolver(
                    sandbox = sandbox,
                    pluginsProvider = {
                        NativePluginLoader.loadEnabledFromContext(
                            context = appContext,
                            builtinSpecs = SplayerPlayerBridge.nativePluginSpecs,
                        )
                    },
                    onLog = { note -> ProcessGuard.note(appContext, note) },
                ).also { nativePluginUrlResolverInstance = it }
            }
        }
    }

    /** 原生后台补窗共用的播放器桥接，统一回传当前曲目与追加增量事件 */
    private val nativeReplenishBridge = object : NativeReplenishPlayerBridge {
        override fun isAppInForeground(): Boolean = appInForeground
        override fun wantsPlay(): Boolean = wantsPlay
        override fun isRepeatOne(): Boolean = repeatOne
        override fun isLoopWindowArmed(): Boolean = loopWindow
        override fun breakLoopWindowForHeartAppend(): Boolean {
            if (!loopWindow) return false
            loopWindow = false
            applyPlaybackMode()
            return true
        }
        override fun currentMediaId(): String = player?.currentMediaItem?.mediaId.orEmpty()
        override fun currentTrackId(): String = this@SplayerPlaybackService.currentTrackId
        override fun tailMediaIds(): List<String> = player?.let { tailIds(it) }.orEmpty()

        override fun appendResolvedItems(items: List<NativeResolvedWindowItem>) {
            appendNativeReplenishedItems(items)
        }

        override fun onNativeAppendedTracks(deltas: List<NativeAppendedTrackDelta>) {
            if (deltas.isEmpty()) return
            val payload = JSObject()
            payload.put("revision", SplayerPlayerBridge.nativeQueueDeltaStore.revision())
            payload.put("count", deltas.size)
            SplayerPlayerBridge.emit("nativeQueueDelta", payload)
        }

        override fun logNote(message: String) {
            ProcessGuard.note(this@SplayerPlaybackService, message)
        }
    }

    /** 原生后台补窗共用的主线程调度器 */
    private val nativeReplenishScheduler = object : NativeMainScheduler {
        override fun postDelayed(delayMs: Long, task: Runnable): NativeCancellable {
            mainHandler.postDelayed(task, delayMs)
            return NativeCancellable { mainHandler.removeCallbacks(task) }
        }

        override fun post(task: Runnable) {
            mainHandler.post(task)
        }
    }

    /** 原生后台补窗共用的插件沙箱兜底解析器 */
    private val nativeReplenishPluginFallback = object : NativePluginFallbackResolver {
        override fun resolve(
            stub: NativeTrackStub,
            config: NativeResolveConfig,
            fallbackReason: String,
        ): NeteaseResolveResult =
            obtainNativePluginUrlResolver().resolve(stub, config, fallbackReason)

        override fun cancelAll() {
            nativePluginUrlResolverInstance?.cancelAll()
        }
    }

    /** 后台按需窗口补齐器，WebView 冻结后按 JS 优先策略在后台接管补窗 */
    private val nativeWindowReplenisher by lazy {
        NativeWindowReplenisher(
            queue = SplayerPlayerBridge.nativeTrackQueue,
            bridge = nativeReplenishBridge,
            scheduler = nativeReplenishScheduler,
            ioExecutor = nativeReplenishExecutor,
            resolver = NativeStubResolver { stub, cfg ->
                neteaseEapiClient.resolveSongUrl(stub.trackId, cfg, stub.durationMs)
            },
            pluginFallbackResolver = nativeReplenishPluginFallback,
        )
    }

    /** 后台心动模式续推器，WebView 冻结后按需拉取并追加推荐曲目 */
    private val nativeHeartModeReplenisher by lazy {
        NativeHeartModeReplenisher(
            queue = SplayerPlayerBridge.nativeTrackQueue,
            bridge = nativeReplenishBridge,
            scheduler = nativeReplenishScheduler,
            ioExecutor = nativeHeartReplenishExecutor,
            resolver = NativeStubResolver { stub, cfg ->
                neteaseEapiClient.resolveSongUrl(stub.trackId, cfg, stub.durationMs)
            },
            recommendationSource = NeteaseHeartRecommendationSource.forContext(applicationContext),
            deltaStore = SplayerPlayerBridge.nativeQueueDeltaStore,
            pluginFallbackResolver = nativeReplenishPluginFallback,
            initialConfig = SplayerPlayerBridge.nativeHeartModeConfig,
            initialResolveConfig = SplayerPlayerBridge.nativeResolveConfig,
        )
    }

    /** 原生歌词预取器与播放器服务之间的桥接 */
    private val nativeLyricPrefetchBridge = object : NativeLyricPrefetchBridge {
        override fun isAppInForeground(): Boolean = appInForeground

        override fun lyricTargets(): List<Pair<String, String>> {
            val exo = player ?: return emptyList()
            val current = exo.currentMediaItemIndex
            if (current < 0) return emptyList()
            val out = ArrayList<Pair<String, String>>()
            val currentItem = exo.getMediaItemAt(current)
            out.add(currentItem.mediaId to currentItemKey)
            for (index in current + 1 until exo.mediaItemCount) {
                val item = exo.getMediaItemAt(index)
                val key = itemKeyOf(item.mediaMetadata).ifEmpty { item.mediaId }
                out.add(item.mediaId to key)
            }
            return out
        }

        override fun hasTimeline(itemKey: String, preferenceVersion: Long): Boolean =
            lyricTimelineStore.hasTimeline(itemKey, preferenceVersion)

        override fun applyPrefetchedTimeline(
            itemKey: String,
            marks: List<NotificationLyricMark>,
            preferenceVersion: Long,
        ): Boolean {
            val prefs = lyricTimelineStore.preferences
            if (!prefs.enabled || prefs.preferenceVersion != preferenceVersion) return false
            return updateNotificationLyricTimeline(
                itemKey = itemKey,
                marks = marks,
                offsetMs = prefs.offsetMs,
                asTitle = true,
                showTranslation = prefs.showTranslation,
                source = LYRIC_TIMELINE_SOURCE_NATIVE,
                version = preferenceVersion,
                preferenceVersion = preferenceVersion,
            )
        }

        override fun logNote(message: String) {
            ProcessGuard.note(this@SplayerPlaybackService, message)
        }
    }

    /** 后台原生歌词预取器，WebView 冻结后为当前缺失曲目与 JIT 追加曲目提前准备时间轴 */
    private val nativeLyricPrefetcher by lazy {
        NativeLyricPrefetcher(
            queue = SplayerPlayerBridge.nativeTrackQueue,
            bridge = nativeLyricPrefetchBridge,
            scheduler = nativeReplenishScheduler,
            ioExecutor = nativeLyricPrefetchExecutor,
            fetcher = DefaultNativeLyricFetcher(
                neteaseClient = neteaseEapiClient,
                resolveConfigProvider = { SplayerPlayerBridge.nativeResolveConfig },
                pluginLyricResolver = { stub, config ->
                    obtainNativePluginUrlResolver().resolveLyric(stub, config)
                },
                pluginCancel = { nativePluginUrlResolverInstance?.cancelAll() },
                localLyricReader = { stub ->
                    val localUrl = stub.localUrl
                    if (localUrl == null || !isLocalMediaUri(localUrl)) {
                        null
                    } else {
                        EmbeddedLyrics.extract(applicationContext, resolveCompatUri(localUrl))
                    }
                },
            ),
        )
    }

    /** 后台播放出错后延迟执行的原生兜底跳下一首任务 */
    private var backgroundErrorSkipTask: Runnable? = null

    /** 本轮连续后台自动跳过的次数，重新载入、暂停、停止、回前台或播放恢复时清零 */
    private var consecutiveBackgroundErrorSkips: Int = 0

    /** 最近一次未恢复的播放错误，供 WebView 后台冻结回前台后经快照补发恢复 */
    private var lastErrorMessage: String? = null
    private var lastErrorHttpStatus: Int? = null
    private var lastErrorPositionMs: Long = 0L
    private var lastErrorToken: String = ""

    /** 服务级复用的 OkHttp 客户端，共享连接池并放宽移动网络超时 */
    private val sharedHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
    }

    /** 位置轮询句柄 */
    private val mainHandler = Handler(Looper.getMainLooper())

    /** 用户设定的音量，淡入淡出只改瞬时音量，状态快照与动画终点都以它为准 */
    private var userVolume: Float = 1f

    /** 进行中的淡入淡出任务，null 表示没有动画 */
    private var fadeRunnable: Runnable? = null

    /** 进行中动画的目标音量，等于用户音量时是淡入，0 时是淡出 */
    private var fadeTarget: Float = 0f

    /** 是否等真正出声时再淡入：缓冲期间先把动画跑完，听感上等于没有淡入 */
    private var fadeInPending: Boolean = false

    /** 当前生效的淡入淡出时长，0 表示直接切换 */
    private val fadeDuration: Long
        get() = SplayerPlayerBridge.fadeDurationMs

    /** 位置轮询任务，仅在播放中运行 */
    private val positionTask = object : Runnable {
        override fun run() {
            val exo = player ?: return
            if (!exo.isPlaying) return
            // 播放推进时由原生时间轴直接推进歌词，渲染层被冻结也不受影响
            if (syncTimelineLyricAt(exo.currentPosition)) pushSessionMetadata()
            val payload = JSObject()
            payload.put("position", exo.currentPosition)
            payload.put("duration", max(0L, exo.duration))
            payload.put("token", currentToken)
            // 渲染进程冻结时推送会在 WebView 队列里积压，带出原始时刻供渲染层丢弃过期帧
            payload.put("emittedAt", System.currentTimeMillis())
            SplayerPlayerBridge.emit("position", payload)
            mainHandler.postDelayed(this, POSITION_INTERVAL_MS)
        }
    }

    /** 上一次保活检查的时刻，用来发现主线程被整段冻结 */
    private var lastKeepAliveAt = 0L

    /**
     * 通知保活任务
     *
     * 进程被系统当作缓存应用时主线程会被整段冻结，Media3 这期间的增量推送会整批丢掉，
     * 卡片就停在冻结前那一帧。这里按期对账：卡片被划掉就重建一条，主线程明显被冻结过就
     * 整份重发一次会话状态，其余情况只确认前台身份还在
     */
    private val notificationKeepAliveTask = object : Runnable {
        override fun run() {
            val now = SystemClock.elapsedRealtime()
            traceRecovery("keepalive")
            val gap = now - lastKeepAliveAt
            lastKeepAliveAt = now
            val exo = player
            if (exo != null && exo.mediaItemCount > 0) {
                // 定时任务迟到两轮以上只可能是主线程被冻结，正常调度差不了这么多
                val frozen = gap > NOTIFICATION_KEEPALIVE_MS * 2
                if (frozen) {
                    ProcessGuard.note(
                        this@SplayerPlaybackService,
                        "通知保活迟到 ${gap}ms，按冻结处理并整份重发会话状态",
                    )
                    // 冻结期间会话推送可能整批丢失，换一个替身让 Media3 把状态与元数据整份重读一遍
                    pushSessionMetadata(force = true)
                    refreshNotification()
                } else if (postedPlaybackNotification() == null) {
                    refreshNotification()
                } else {
                    keepForegroundWhileLoaded()
                }
            }
            mainHandler.postDelayed(this, NOTIFICATION_KEEPALIVE_MS)
        }
    }

    /** 自管的焦点请求，永久失焦后作废，续播时重新创建 */
    private var focusRequest: AudioFocusRequest? = null

    /** 焦点请求代次追踪器，过滤放弃焦点后系统迟到的旧回调 */
    private val focusRequestTracker = AudioFocusRequestTracker()

    /** 仅调试构建镜像请求代次，不参与任何焦点判断 */
    private var traceRequestGeneration = 0L

    /**
     * 输出恢复诊断，调试构建才读取播放器状态和生成日志
     * @param event - 固定事件名
     * @param details - 已有观察值与任务归属，不含媒体标识或凭据
     */
    private inline fun traceRecovery(event: String, details: () -> String = { "" }) {
        if (BuildConfig.DEBUG) {
            val exo = player?.takeIf { Looper.myLooper() == it.applicationLooper }
            Log.d(
                "SplayerRecovery",
                "event=$event elapsed=${SystemClock.elapsedRealtime()} uptime=${SystemClock.uptimeMillis()} " +
                    "intentGen=${playbackIntent.generation} desiredPlay=$wantsPlay requestGen=$traceRequestGeneration " +
                    "foreground=$appInForeground mode=$activeAudioMode kind=${focusWatchKind()} armed=$resumeArmed " +
                    "quietSince=$otherAudioQuietSince watchSince=$focusWatchSince interrupted=$focusInterrupted " +
                    "permanent=$focusLostPermanently ducked=$focusDucked sidePaused=$sideChannelPaused focus=$hasAudioFocus " +
                    "watchTask=${focusWatchTask != null} reclaimTask=${focusReclaimTask != null} " +
                    "networkTask=${networkRecoverTask != null} errorOwner=${nativeErrorRecoveryOwner != null} " +
                    "errorIntentGen=${nativeErrorRecoveryOwner?.intent?.generation} " +
                    "playerThread=${exo != null} ready=${exo?.playWhenReady} playing=${exo?.isPlaying} state=${exo?.playbackState} " +
                    "position=${exo?.currentPosition} volume=${exo?.volume} userVolume=$userVolume fadePending=$fadeInPending " +
                    details(),
            )
        }
    }

    /** 当前生效的音频模式，切换设置后立即更新 */
    private var activeAudioMode = AudioFocusMode.RESUME

    /** 用户意图与媒体项的单一快照，焦点暂停和实际播放变化不能重建它 */
    @Volatile
    private var playbackIntent = PlaybackIntent(desiredPlay = false, generation = 0L)

    /** 供队列、焦点与状态观察读取的播放意愿 */
    private val wantsPlay: Boolean get() = playbackIntent.desiredPlay

    /**
     * 每次错误的独立恢复归属，同一媒体项连续出错时也不共用旧确认或任务
     * @param intent - 错误发生时的用户意图与媒体项快照
     */
    private class ErrorRecoveryOwner(val intent: PlaybackIntent)

    /** 当前错误允许原生恢复的归属，渲染层接管后仍保留错误记录 */
    @Volatile
    private var nativeErrorRecoveryOwner: ErrorRecoveryOwner? = null

    /** 是否因焦点丢失暂停，恢复时据此决定能不能自动续播 */
    @Volatile
    private var focusInterrupted = false

    /** 是否收到过永久丢失：请求已被移出焦点栈，系统不会再递回 GAIN，只能自己重新申请 */
    private var focusLostPermanently = false

    /** 是否因对方允许 duck 而压低输出，仍在继续播放 */
    @Volatile
    private var focusDucked = false

    /** 共存模式下是否已失去焦点但保持播放，等待对方安静后拿回焦点 */
    @Volatile
    private var coexistFocusLost = false

    /** 共存盲区里旁路识别到通话、录音或闹钟而暂停，等待条件解除后续播 */
    @Volatile
    private var sideChannelPaused = false

    /** 是否已观察到对方发声，或永久丢失后用户回到前台，具备静默后续播或恢复的条件 */
    private var resumeArmed = false

    /** 开始观察焦点中断的时刻，用来跳过自身音频轨停稳前的假活跃 */
    private var focusWatchSince = 0L

    /** 连续没有其他应用发声的起点，0 表示尚未进入静默计时 */
    private var otherAudioQuietSince = 0L

    /** 应用当前是否在前台，决定其他应用停声后的续播去抖时长 */
    private var appInForeground = false

    /** 焦点处理内部发起的暂停标记，避免把焦点暂停误记成用户暂停 */
    private var pausingForFocus = false

    /** 自身是否正持有系统音频焦点，避免 play()/load() 与 onPlayWhenReadyChanged 重复申请焦点 */
    @Volatile
    private var hasAudioFocus = false

    /** 最近一次自身音频出声的单调时钟，用于避开刚停播后 HAL standby 导致的 isMusicActive 假阳性 */
    private var lastOwnAudioActiveAt = 0L

    /** 当前默认网络是否连通，用于断网恢复时去重触发 */
    @Volatile
    private var networkConnected = true

    /** 当前默认网络是否已通过系统连通性校验（VALIDATED），切网/重连时在可用与已校验两个节点都能兜底触发 */
    @Volatile
    private var networkValidated = true

    /** 上一次默认网络的句柄，用于识别 Wi-Fi 与蜂窝直接切换（不经过 onLost）的场景 */
    @Volatile
    private var lastNetworkHandle = 0L

    /** 默认网络回调是否已注册 */
    private var networkCallbackRegistered = false

    /** 联网恢复后的原生兜底续播任务，仅在渲染层冻结未接管时重连当前断点 */
    private var networkRecoverTask: Runnable? = null

    /** 系统默认网络监听：切网或走出盲区恢复联网时第一时间通知渲染层，并在后台冻结时由原生兜底续播 */
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val handle = network.networkHandle
            val changed = !networkConnected || (lastNetworkHandle != 0L && handle != lastNetworkHandle)
            networkConnected = true
            networkValidated = false
            lastNetworkHandle = handle
            if (changed) {
                val owner = playbackIntent
                mainHandler.post {
                    onNetworkRestored("onAvailable", owner)
                }
            }
        }

        override fun onLost(network: Network) {
            // registerDefaultNetworkCallback 只在所有默认网络全部消失时回调 onLost，
            // 回调瞬间 cm.activeNetwork 可能尚未清零，因此必须无条件记为断网
            networkConnected = false
            networkValidated = false
            lastNetworkHandle = 0L
            val owner = playbackIntent
            mainHandler.post {
                if (playbackIntent == owner && !networkConnected) {
                    traceRecovery("task_cancel") { "source=onLost task=networkRecoverTask present=${networkRecoverTask != null}" }
                    networkRecoverTask?.let { mainHandler.removeCallbacks(it) }
                    networkRecoverTask = null
                }
            }
            ProcessGuard.note(this@SplayerPlaybackService, "系统默认网络断开")
        }

        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            val validated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            if (validated && !networkValidated) {
                val handle = network.networkHandle
                networkConnected = true
                networkValidated = true
                lastNetworkHandle = handle
                val owner = playbackIntent
                mainHandler.post {
                    onNetworkRestored("validated", owner)
                }
            } else if (!validated) {
                networkValidated = false
            }
        }
    }

    /** 焦点观察任务当前要处理的状态，同时只会有一种生效 */
    private enum class FocusWatchKind {
        NONE,
        PAUSED,
        DUCKED,
        COEXIST,
        SIDE_PAUSED,
    }

    /** 静默等待结束后的收尾任务 */
    private var focusReclaimTask: Runnable? = null

    /** 中断期间的巡检任务，兜底不触发播放活动回调的播放器 */
    private var focusWatchTask: Runnable? = null

    /**
     * 其他应用播放活动变化
     *
     * 丢失焦点后系统可能不会再递回 GAIN，借这份回调及时感知对方开始或停止发声，
     * 并在停声去抖后重新申请焦点，同时避开视频缓冲的空窗
     */
    private val playbackCallback = object : AudioManager.AudioPlaybackCallback() {
        /**
         * 记录系统已提供的配置并按原有逻辑检查恢复
         * @param configs - 本次回调提供的播放配置
         */
        override fun onPlaybackConfigChanged(configs: MutableList<AudioPlaybackConfiguration>) {
            traceRecovery("playback_configs_callback") {
                "configCount=${configs.size} usages=${configs.map { runCatching { it.audioAttributes?.usage }.getOrNull() }}"
            }
            evaluateFocusRecovery(SystemClock.elapsedRealtime())
        }
    }

    /**
     * 处理仍在有效期内的焦点变化
     *
     * 允许 duck 的短暂提示只压低输出；来电、录音、闹钟等中断先暂停，结束后按模式续播；
     * 共存模式只忽略其他媒体造成的永久丢失，硬中断与短暂提示仍按同一套规则处理
     * @param token - 请求代次，迟到的旧请求回调直接丢弃
     * @param change - 系统焦点变化类型
     */
    private fun handleFocusChange(token: Long, change: Int) {
        val accepted = focusRequestTracker.isCurrentRequest(token)
        traceRecovery("focus_callback") { "callbackRequestGen=$token accepted=$accepted change=$change" }
        if (!accepted) return
        val exo = player ?: return
        when (change) {
            AudioManager.AUDIOFOCUS_GAIN -> handleFocusGain()
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> handleFocusDuck()
            AudioManager.AUDIOFOCUS_LOSS,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ->
                handleFocusLoss(exo, change == AudioManager.AUDIOFOCUS_LOSS)
        }
    }

    /** 当前焦点观察任务的类型，没有待观察状态时为 NONE */
    private fun focusWatchKind(): FocusWatchKind {
        if (player == null || !wantsPlay) return FocusWatchKind.NONE
        return when {
            focusInterrupted -> FocusWatchKind.PAUSED
            sideChannelPaused -> FocusWatchKind.SIDE_PAUSED
            focusDucked -> FocusWatchKind.DUCKED
            coexistFocusLost -> FocusWatchKind.COEXIST
            else -> FocusWatchKind.NONE
        }
    }

    /**
     * 统计竞争用途配置，并记录本次查询已取得的用途
     * @param manager - 系统音频管理器
     * @returns 竞争用途的播放配置数量
     */
    private fun competingPlaybackConfigCount(manager: AudioManager): Int {
        val configs = manager.activePlaybackConfigurations
        val count = configs?.count { config ->
            runCatching {
                isCompetingPlaybackUsage(
                    config.audioAttributes?.usage ?: android.media.AudioAttributes.USAGE_MEDIA,
                )
            }.getOrDefault(true)
        } ?: 0
        traceRecovery("competing_configs") {
            "configCount=${configs?.size} competingCount=$count usages=${configs?.map { runCatching { it.audioAttributes?.usage }.getOrNull() }}"
        }
        return count
    }

    /**
     * 判断是否还有其他应用正在发声
     * @param excludeSelf - 自身仍在播放时按活跃播放配置数量排除自身那一条，公开 API 不暴露归属与状态
     * @returns 其他应用正在发声时为 true
     */
    private fun hasOtherAudioPlaying(excludeSelf: Boolean = false): Boolean {
        val manager = getSystemService(AudioManager::class.java) ?: return false
        val competingCount = competingPlaybackConfigCount(manager)
        if (!excludeSelf) {
            val musicActive = manager.isMusicActive
            val active = musicActive || competingCount > 0
            traceRecovery("other_audio") { "excludeSelf=false musicActive=$musicActive competingCount=$competingCount active=$active" }
            return active
        }
        val active = hasOtherPlaybackAmongConfigs(competingCount)
        traceRecovery("other_audio") { "excludeSelf=true competingCount=$competingCount active=$active" }
        return active
    }

    /**
     * 起播前按现有竞争配置、闹钟与自身尾波判断其他播放
     * @returns 是否观察到其他应用正在发声
     */
    private fun hasOtherAudioBeforePlayback(): Boolean {
        val manager = getSystemService(AudioManager::class.java) ?: return false
        if (competingPlaybackConfigCount(manager) > 0 || hasAlarmPlaying(manager)) {
            traceRecovery("before_playback_audio") { "active=true source=config_or_alarm" }
            return true
        }
        val elapsedSinceOwn = SystemClock.elapsedRealtime() - lastOwnAudioActiveAt
        if (lastOwnAudioActiveAt > 0L && elapsedSinceOwn in 0L..OWN_AUDIO_STANDBY_GRACE_MS) {
            traceRecovery("before_playback_audio") { "active=false source=own_standby elapsedSinceOwn=$elapsedSinceOwn" }
            return false
        }
        val musicActive = manager.isMusicActive
        traceRecovery("before_playback_audio") { "active=$musicActive musicActive=$musicActive elapsedSinceOwn=$elapsedSinceOwn" }
        return musicActive
    }

    /**
     * 是否还有其他应用正在录音
     *
     * 公开录音配置不暴露包名与 UID，只能按录音会话 id 排除自身采集服务，
     * 同时过滤语音助手常驻唤醒等非独占系统录音源，避免误触发旁路停播
     * @param manager - 音频管理器
     * @returns 存在非自身硬录音会话时为 true
     */
    private fun hasOtherRecording(manager: AudioManager): Boolean {
        val recordings = manager.activeRecordingConfigurations ?: return false
        val ownSessions = SplayerPlayerBridge.ownRecordingSessionIds
        return recordings.any { config ->
            config.clientAudioSessionId !in ownSessions &&
                runCatching { isHardRecordingSource(config.clientAudioSource) }.getOrDefault(true)
        }
    }

    /**
     * 是否正在播放闹钟用途音频
     * @param manager - 音频管理器
     * @returns 存在闹钟用途的活跃播放配置时为 true
     */
    private fun hasAlarmPlaying(manager: AudioManager): Boolean =
        manager.activePlaybackConfigurations?.any { config ->
            runCatching {
                config.audioAttributes?.usage == android.media.AudioAttributes.USAGE_ALARM
            }.getOrDefault(false)
        } == true

    /**
     * 旁路识别共存盲区里的硬中断
     *
     * 焦点被其他媒体永久拿走后就掉出焦点栈，之后的来电、录音、闹钟不再有焦点回调，
     * 只能借音频模式、活跃录音与闹钟用途播放配置尽力识别；公开 API 看不到来源归属，
     * 不同 ROM 对上报名单和可见性也不一致
     * @returns 识别到的中断说明，没有时为 null
     */
    private fun describeSideInterruption(): String? = runCatching {
        val manager = getSystemService(AudioManager::class.java) ?: return@runCatching null
        if (manager.mode == AudioManager.MODE_IN_CALL ||
            manager.mode == AudioManager.MODE_IN_COMMUNICATION ||
            manager.mode == AudioManager.MODE_RINGTONE
        ) {
            traceRecovery("side_interruption") { "hard=true source=audio_mode" }
            return@runCatching "通话音频模式"
        }
        if (hasOtherRecording(manager)) {
            traceRecovery("side_interruption") { "hard=true source=recording" }
            return@runCatching "其他应用录音"
        }
        if (hasAlarmPlaying(manager)) {
            traceRecovery("side_interruption") { "hard=true source=alarm" }
            return@runCatching "其他应用闹钟"
        }
        traceRecovery("side_interruption") { "hard=false" }
        null
    }.getOrNull()

    /**
     * 查询现有旁路中断并记录本次判定
     * @returns 是否存在通话、录音或闹钟硬中断
     */
    private fun hasHardSideInterruption(): Boolean {
        val reason = describeSideInterruption()
        traceRecovery("hard_interruption") { "hard=${reason != null} reason=$reason" }
        return reason != null
    }

    /** 开始观察焦点中断后的其他应用播放活动 */
    private fun startFocusWatch() {
        traceRecovery("watch_start")
        clearFocusWatch("startFocusWatch")
        val kind = focusWatchKind()
        if (kind == FocusWatchKind.NONE) return
        focusWatchSince = SystemClock.elapsedRealtime()
        // duck 请求与旁路中断本身已证明对方在占用，不依赖能否看到对方的播放配置
        if (kind == FocusWatchKind.DUCKED || kind == FocusWatchKind.SIDE_PAUSED) {
            resumeArmed = true
        }
        rescheduleFocusWatch(FOCUS_SETTLE_MS)
    }

    /**
     * 清掉观察定时器与静默标记，不改变中断标志本身
     * @param source - 发起取消的固定调用来源
     */
    private fun clearFocusWatch(source: String) {
        traceRecovery("clearFocusWatch") { "source=$source" }
        resumeArmed = false
        otherAudioQuietSince = 0L
        traceRecovery("task_cancel") { "source=clearFocusWatch task=focusWatchTask present=${focusWatchTask != null}" }
        focusWatchTask?.let { mainHandler.removeCallbacks(it) }
        traceRecovery("task_cancel") { "source=clearFocusWatch task=focusReclaimTask present=${focusReclaimTask != null}" }
        focusReclaimTask?.let { mainHandler.removeCallbacks(it) }
        focusWatchTask = null
        focusReclaimTask = null
    }

    /**
     * 按新的间隔重排观察任务
     * @param delayMs - 延时毫秒
     */
    private fun rescheduleFocusWatch(delayMs: Long) {
        traceRecovery("task_cancel") { "source=rescheduleFocusWatch task=focusWatchTask present=${focusWatchTask != null}" }
        focusWatchTask?.let { mainHandler.removeCallbacks(it) }
        val owner = playbackIntent
        val scheduledElapsed = if (BuildConfig.DEBUG) SystemClock.elapsedRealtime() else 0L
        val scheduledUptime = if (BuildConfig.DEBUG) SystemClock.uptimeMillis() else 0L
        val task = Runnable {
            traceRecovery("watch_run") { "ownerIntentGen=${owner.generation} ownerMatches=${playbackIntent == owner} scheduledElapsed=$scheduledElapsed scheduledUptime=$scheduledUptime delay=$delayMs" }
            if (playbackIntent == owner) evaluateFocusRecovery(SystemClock.elapsedRealtime())
        }
        focusWatchTask = task
        traceRecovery("watch_schedule") { "ownerIntentGen=${owner.generation} scheduledElapsed=$scheduledElapsed scheduledUptime=$scheduledUptime delay=$delayMs" }
        mainHandler.postDelayed(task, max(0L, delayMs))
    }

    /** 标记可以重新申请焦点，只在首次置位时记日志 */
    private fun armResume() {
        if (resumeArmed) return
        resumeArmed = true
        Log.i(TAG_SERVICE, "其他应用正在发声，等待其停止后恢复")
    }

    /**
     * 清掉焦点、压低、共存与旁路中断的全部观察状态，用户接管播放或主动暂停时调用
     * @param source - 发起取消的固定调用来源
     */
    private fun clearFocusObservationState(source: String) {
        traceRecovery("clearFocusObservationState") { "source=$source" }
        focusInterrupted = false
        focusLostPermanently = false
        focusDucked = false
        coexistFocusLost = false
        sideChannelPaused = false
        clearFocusWatch("clearFocusObservationState")
    }

    /**
     * 撤销当前错误的原生恢复资格，同时取消网络重连和后台跳曲
     * @param source - 发起取消的固定调用来源
     */
    private fun cancelNativeErrorRecovery(source: String) {
        traceRecovery("cancelNativeErrorRecovery") { "source=$source" }
        nativeErrorRecoveryOwner = null
        traceRecovery("task_cancel") { "source=cancelNativeErrorRecovery task=networkRecoverTask present=${networkRecoverTask != null}" }
        networkRecoverTask?.let { mainHandler.removeCallbacks(it) }
        networkRecoverTask = null
        cancelBackgroundErrorSkip()
    }

    /**
     * 撤销旧恢复任务并替换播放意图，焦点压制由调用方按命令处理
     * @param desiredPlay - 新的播放意愿
     * @param source - 发起意图替换的固定调用来源
     */
    private fun replacePlaybackIntent(desiredPlay: Boolean, source: String) {
        traceRecovery("intent_replace") { "source=$source nextIntentGen=${playbackIntent.generation + 1L} nextDesiredPlay=$desiredPlay" }
        clearFocusWatch(source)
        cancelNativeErrorRecovery(source)
        cancelTransitionWatchdog()
        playbackIntent = PlaybackIntent(desiredPlay, playbackIntent.generation + 1L)
    }

    /**
     * 安排一次静默检查
     * @param delayMs - 延时毫秒
     */
    private fun scheduleFocusReclaim(delayMs: Long) {
        traceRecovery("task_cancel") { "source=scheduleFocusReclaim task=focusReclaimTask present=${focusReclaimTask != null}" }
        focusReclaimTask?.let { mainHandler.removeCallbacks(it) }
        val owner = playbackIntent
        val scheduledElapsed = if (BuildConfig.DEBUG) SystemClock.elapsedRealtime() else 0L
        val scheduledUptime = if (BuildConfig.DEBUG) SystemClock.uptimeMillis() else 0L
        val task = Runnable {
            traceRecovery("reclaim_run") { "ownerIntentGen=${owner.generation} ownerMatches=${playbackIntent == owner} scheduledElapsed=$scheduledElapsed scheduledUptime=$scheduledUptime delay=$delayMs" }
            if (playbackIntent == owner) handleFocusQuietReached()
        }
        focusReclaimTask = task
        traceRecovery("reclaim_schedule") { "ownerIntentGen=${owner.generation} scheduledElapsed=$scheduledElapsed scheduledUptime=$scheduledUptime delay=$delayMs" }
        mainHandler.postDelayed(task, max(0L, delayMs))
    }

    /**
     * 当前观察类型对应的静默去抖时长
     * @param kind - 观察类型
     * @returns 需要连续安静的毫秒数
     */
    private fun quietDelayFor(kind: FocusWatchKind): Long = when (kind) {
        FocusWatchKind.PAUSED -> audioFocusResumeDelayMs(focusLostPermanently, appInForeground)
        FocusWatchKind.DUCKED -> FOCUS_DUCK_RELEASE_DELAY_MS
        FocusWatchKind.COEXIST -> audioFocusResumeDelayMs(permanentLoss = true, appInForeground)
        FocusWatchKind.SIDE_PAUSED -> SIDE_INTERRUPTION_RESUME_DELAY_MS
        FocusWatchKind.NONE -> 0L
    }

    /**
     * 当前观察状态下其他应用是否在发声
     * @param kind - 观察类型
     * @returns 其他应用正在发声时为 true
     */
    private fun otherAudioActiveFor(kind: FocusWatchKind): Boolean =
        if (kind == FocusWatchKind.PAUSED) hasOtherAudioPlaying() else hasOtherAudioPlaying(excludeSelf = true)

    /** 当前实际应写入播放器的目标音量，用户音量叠加焦点压低系数 */
    private fun targetVolume(): Float = outputVolumeOf(userVolume, focusDucked)

    /** 把输出淡到当前目标音量，用于 duck 进出而不改变播放状态 */
    private fun fadeToTargetVolume() {
        val exo = player ?: return
        if (!exo.playWhenReady) return
        fadeInPending = false
        startFade(targetVolume(), fadeDuration)
    }

    /**
     * 综合当前播放活动更新观察状态
     *
     * 其他应用在发声就重置静默计时；对方停声且具备恢复条件后，按观察类型与前后台状态去抖再行动
     * @param now - 当前单调时钟毫秒
     */
    private fun evaluateFocusRecovery(now: Long) {
        traceRecovery("recovery_evaluate") { "observedElapsed=$now" }
        val kind = focusWatchKind()
        if (kind == FocusWatchKind.NONE) return
        val settleRemaining = FOCUS_SETTLE_MS - (now - focusWatchSince)
        if (settleRemaining > 0) {
            rescheduleFocusWatch(settleRemaining)
            return
        }
        if (kind == FocusWatchKind.COEXIST) {
            val sideReason = describeSideInterruption()
            if (sideReason != null) {
                pauseForSideChannel(sideReason)
                return
            }
        }
        if (kind == FocusWatchKind.SIDE_PAUSED) {
            if (hasHardSideInterruption()) {
                otherAudioQuietSince = 0L
                traceRecovery("task_cancel") { "source=evaluateFocusRecovery task=focusReclaimTask present=${focusReclaimTask != null}" }
                focusReclaimTask?.let { mainHandler.removeCallbacks(it) }
                rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
                return
            }
            if (otherAudioQuietSince == 0L) otherAudioQuietSince = now
            val quietFor = now - otherAudioQuietSince
            traceRecovery("task_cancel") { "source=evaluateFocusRecovery task=focusWatchTask present=${focusWatchTask != null}" }
            focusWatchTask?.let { mainHandler.removeCallbacks(it) }
            if (quietFor < SIDE_INTERRUPTION_RESUME_DELAY_MS) {
                scheduleFocusReclaim(SIDE_INTERRUPTION_RESUME_DELAY_MS - quietFor)
                return
            }
            scheduleFocusReclaim(0L)
            return
        }
        if (kind == FocusWatchKind.PAUSED && hasHardSideInterruption()) {
            otherAudioQuietSince = 0L
            traceRecovery("task_cancel") { "source=evaluateFocusRecovery task=focusReclaimTask present=${focusReclaimTask != null}" }
            focusReclaimTask?.let { mainHandler.removeCallbacks(it) }
            rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
            return
        }
        if (otherAudioActiveFor(kind)) {
            armResume()
            otherAudioQuietSince = 0L
            traceRecovery("task_cancel") { "source=evaluateFocusRecovery task=focusReclaimTask present=${focusReclaimTask != null}" }
            focusReclaimTask?.let { mainHandler.removeCallbacks(it) }
            rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
            return
        }
        if (otherAudioQuietSince == 0L) otherAudioQuietSince = now
        val quietFor = now - otherAudioQuietSince
        if (!resumeArmed) {
            val permanent = kind == FocusWatchKind.COEXIST || focusLostPermanently
            if (!shouldArmUnarmedFocusResume(
                    permanentLoss = permanent,
                    silentForMs = quietFor,
                    hardSideInterruption = false,
                    appInForeground = appInForeground,
                )
            ) {
                rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
                return
            }
            resumeArmed = true
            Log.i(TAG_SERVICE, "其他应用持续静默 ${quietFor}ms，触发兜底恢复焦点 kind=$kind")
        }
        val requiredDelay = quietDelayFor(kind)
        traceRecovery("task_cancel") { "source=evaluateFocusRecovery task=focusWatchTask present=${focusWatchTask != null}" }
        focusWatchTask?.let { mainHandler.removeCallbacks(it) }
        if (quietFor < requiredDelay) {
            scheduleFocusReclaim(requiredDelay - quietFor)
            return
        }
        scheduleFocusReclaim(0L)
    }

    /** 静默去抖结束后按当前观察类型执行恢复、还原音量或拿回焦点 */
    private fun handleFocusQuietReached() {
        traceRecovery("quiet_reached")
        val kind = focusWatchKind()
        if (kind == FocusWatchKind.NONE) return
        val now = SystemClock.elapsedRealtime()
        if (kind == FocusWatchKind.SIDE_PAUSED) {
            if (hasHardSideInterruption()) {
                otherAudioQuietSince = 0L
                rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
                return
            }
            if (otherAudioQuietSince == 0L) otherAudioQuietSince = now
            val quietFor = now - otherAudioQuietSince
            if (quietFor < SIDE_INTERRUPTION_RESUME_DELAY_MS) {
                scheduleFocusReclaim(SIDE_INTERRUPTION_RESUME_DELAY_MS - quietFor)
                return
            }
            Log.i(TAG_SERVICE, "旁路中断结束，恢复播放")
            sideChannelPaused = false
            clearFocusWatch("handleFocusQuietReached")
            startPlayback()
            return
        }
        if (kind == FocusWatchKind.COEXIST) {
            val sideReason = describeSideInterruption()
            if (sideReason != null) {
                pauseForSideChannel(sideReason)
                return
            }
        }
        if (kind == FocusWatchKind.PAUSED && hasHardSideInterruption()) {
            otherAudioQuietSince = 0L
            rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
            return
        }
        val active = otherAudioActiveFor(kind)
        if (active) {
            armResume()
            otherAudioQuietSince = 0L
            rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
            return
        }
        if (otherAudioQuietSince == 0L) otherAudioQuietSince = now
        val quietFor = now - otherAudioQuietSince
        if (!resumeArmed) {
            val permanent = kind == FocusWatchKind.COEXIST || focusLostPermanently
            if (!shouldArmUnarmedFocusResume(
                    permanentLoss = permanent,
                    silentForMs = quietFor,
                    hardSideInterruption = false,
                    appInForeground = appInForeground,
                )
            ) {
                rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
                return
            }
            resumeArmed = true
            Log.i(TAG_SERVICE, "其他应用持续静默 ${quietFor}ms，触发兜底恢复焦点 kind=$kind")
        }
        val requiredDelay = quietDelayFor(kind)
        if (quietFor < requiredDelay) {
            scheduleFocusReclaim(requiredDelay - quietFor)
            return
        }
        when (kind) {
            FocusWatchKind.PAUSED -> {
                if (!shouldReclaimAudioFocus(
                        wantsPlay = wantsPlay,
                        interrupted = focusInterrupted,
                        otherAudioActive = active,
                        resumeArmed = resumeArmed,
                        quietForMs = quietFor,
                        requiredQuietMs = requiredDelay,
                    ) ||
                    !requestAudioFocus()
                ) {
                    // 焦点被通话之类的场景锁住时保留中断状态，稍后继续巡检
                    Log.w(TAG_SERVICE, "重新申请音频焦点失败，保留中断状态")
                    otherAudioQuietSince = now
                    rescheduleFocusWatch(1_000L)
                    return
                }
                Log.i(TAG_SERVICE, "重新申请音频焦点成功，继续播放")
                clearFocusObservationState("handleFocusQuietReached")
                startPlayback()
            }

            FocusWatchKind.DUCKED -> {
                Log.i(TAG_SERVICE, "其他应用未归还焦点，恢复原始音量")
                focusDucked = false
                clearFocusWatch("handleFocusQuietReached")
                fadeToTargetVolume()
                if (coexistFocusLost) startFocusWatch()
            }

            FocusWatchKind.COEXIST -> {
                if (!requestAudioFocus()) {
                    Log.w(TAG_SERVICE, "共存模式重新申请音频焦点失败，继续等待")
                    otherAudioQuietSince = now
                    rescheduleFocusWatch(1_000L)
                    return
                }
                Log.i(TAG_SERVICE, "共存模式重新拿回音频焦点，继续播放")
                coexistFocusLost = false
                clearFocusWatch("handleFocusQuietReached")
            }

            FocusWatchKind.SIDE_PAUSED, FocusWatchKind.NONE -> Unit
        }
    }

    /** 焦点返回后解除焦点压制，硬中断仍在时转为旁路等待，否则恢复播放或音量 */
    private fun handleFocusGain() {
        traceRecovery("focus_gain")
        hasAudioFocus = true
        val resume = (focusInterrupted || sideChannelPaused) && wantsPlay
        val restoreDuck = focusDucked
        Log.i(TAG_SERVICE, "音频焦点恢复 resume=$resume duck=$restoreDuck")
        clearFocusObservationState("handleFocusGain")
        if (resume) {
            val sideReason = describeSideInterruption()
            if (sideReason != null) {
                pauseForSideChannel(sideReason)
                return
            }
            startPlayback()
        } else if (restoreDuck) {
            fadeToTargetVolume()
        }
    }

    /** 对方明确允许 duck，压低 SPlayer 自身输出并继续播放 */
    private fun handleFocusDuck() {
        traceRecovery("focus_duck")
        val exo = player ?: return
        if (focusDucked || !shouldDuckForFocusLoss(wantsPlay, focusInterrupted, exo.playWhenReady)) {
            return
        }
        Log.i(TAG_SERVICE, "音频焦点允许 duck，压低输出继续播放")
        focusDucked = true
        startFocusWatch()
        fadeToTargetVolume()
    }

    /**
     * 处理不允许 duck 的短暂丢失，永久丢失时作废旧请求并保留续播意愿
     * @param exo - 当前播放器
     * @param permanent - 是否永久丢失
     */
    private fun handleFocusLoss(exo: ExoPlayer, permanent: Boolean) {
        traceRecovery("focus_loss") { "lossPermanent=$permanent" }
        hasAudioFocus = false
        if (permanent) abandonAudioFocus()
        ProcessGuard.note(
            this,
            "焦点丢失 type=${if (permanent) "LOSS" else "LOSS_TRANSIENT"} mode=$activeAudioMode wantsPlay=$wantsPlay",
        )
        if (shouldKeepPlayingOnFocusLoss(activeAudioMode, permanent, exo.playWhenReady, wantsPlay)) {
            val sideReason = describeSideInterruption()
            if (sideReason != null) {
                pauseForSideChannel(sideReason)
                return
            }
            Log.i(TAG_SERVICE, "共存模式忽略永久焦点丢失，继续播放并等待拿回焦点")
            val wasDucked = focusDucked
            clearFocusObservationState("handleFocusLoss")
            if (wasDucked) fadeToTargetVolume()
            coexistFocusLost = true
            startFocusWatch()
            return
        }
        Log.i(TAG_SERVICE, "音频焦点丢失 change=${if (permanent) "LOSS" else "LOSS_TRANSIENT"} wantsPlay=$wantsPlay mode=$activeAudioMode")
        // 焦点丢失是系统级抢占，动画收尾没有意义，作废后把音量还给用户值，回来时不会带着半截音量
        pauseForFocusInterruption(permanent)
    }

    /**
     * 暂停播放并进入焦点等待，来电、录音、闹钟或切回打断续播时使用
     * @param permanent - 是否已确认不再持有焦点
     */
    private fun pauseForFocusInterruption(permanent: Boolean) {
        val exo = player ?: return
        nativeHeartModeReplenisher.onPlaybackPaused()
        clearFocusObservationState("pauseForFocusInterruption")
        fadeInPending = false
        cancelFade()
        exo.volume = targetVolume()
        if (exo.playWhenReady) {
            pausingForFocus = true
            exo.pause()
            pausingForFocus = false
        }
        if (wantsPlay) {
            focusInterrupted = true
            focusLostPermanently = permanent
            startFocusWatch()
        }
    }

    /**
     * 共存盲区识别到硬中断后先暂停，保留待观察状态等待条件解除
     * @param reason - 识别到的中断说明
     */
    private fun pauseForSideChannel(reason: String) {
        val exo = player ?: return
        if (sideChannelPaused) return
        nativeHeartModeReplenisher.onPlaybackPaused()
        ProcessGuard.note(this, "旁路中断暂停 reason=$reason")
        Log.i(TAG_SERVICE, "共存空窗检测到$reason，先暂停等待结束")
        focusDucked = false
        fadeInPending = false
        cancelFade()
        exo.volume = targetVolume()
        clearFocusWatch("pauseForSideChannel")
        if (exo.playWhenReady) {
            pausingForFocus = true
            exo.pause()
            pausingForFocus = false
        }
        sideChannelPaused = true
        startFocusWatch()
    }

    /**
     * 按当前模式申请焦点
     *
     * 共存模式检测到其他应用在发声时先不抢焦点，只登记待回收状态；申请被拒不停止播放
     * @returns 是否拿到焦点
     */
    private fun acquireFocusForPlayback(): Boolean {
        if (hasAudioFocus && !coexistFocusLost) return true
        val exo = player
        val otherActive = if (exo?.isPlaying == true) {
            hasOtherAudioPlaying(excludeSelf = true)
        } else {
            hasOtherAudioBeforePlayback()
        }
        if (activeAudioMode == AudioFocusMode.COEXIST && otherActive) {
            Log.i(TAG_SERVICE, "共存模式检测到其他应用在播放，先不申请焦点")
            coexistFocusLost = true
            startFocusWatch()
            return false
        }
        val granted = requestAudioFocus()
        if (granted) {
            if (coexistFocusLost) {
                coexistFocusLost = false
                clearFocusWatch("acquireFocusForPlayback")
            }
        } else if (activeAudioMode == AudioFocusMode.COEXIST) {
            Log.i(TAG_SERVICE, "共存模式申请焦点未获批准，继续播放并等待回收")
            coexistFocusLost = true
            startFocusWatch()
        }
        return granted
    }

    /**
     * 设置页切换音频模式后立即生效
     * @param mode - 新选择的模式
     */
    internal fun onAudioModeChanged(mode: AudioFocusMode) {
        mainHandler.post { applyAudioModeChange(mode) }
    }

    /**
     * 应用新的音频模式，处理播放中切换的边界
     * @param mode - 新选择的模式
     */
    private fun applyAudioModeChange(mode: AudioFocusMode) {
        traceRecovery("mode_change") { "nextMode=$mode" }
        if (mode == activeAudioMode) return
        val previous = activeAudioMode
        activeAudioMode = mode
        SplayerPlayerBridge.audioMode = mode
        Log.i(TAG_SERVICE, "音频模式切换 $previous -> $mode")
        if (previous == AudioFocusMode.RESUME && mode == AudioFocusMode.COEXIST) {
            // 只结束被其他媒体永久抢占后的等待，切换设置本身不自动开播
            val exo = player ?: return
            if (focusInterrupted && focusLostPermanently && !exo.playWhenReady) {
                replacePlaybackIntent(false, "applyAudioModeChange")
                clearFocusObservationState("applyAudioModeChange")
                Log.i(TAG_SERVICE, "切到共存模式，保持暂停并结束本次等待续播")
            }
            return
        }
        if (previous == AudioFocusMode.COEXIST && mode == AudioFocusMode.RESUME) {
            enforceResumeMode()
        }
    }

    /** 共存切回打断续播时立即按 A 处理，但不主动抢正在发声的其他应用 */
    private fun enforceResumeMode() {
        val exo = player ?: return
        if (!wantsPlay) return
        if (focusInterrupted || sideChannelPaused) {
            coexistFocusLost = false
            return
        }
        if (focusDucked) return
        if (!exo.playWhenReady) {
            coexistFocusLost = false
            return
        }
        if (hasOtherAudioPlaying(excludeSelf = true)) {
            Log.i(TAG_SERVICE, "切回打断续播时其他应用仍在播放，先暂停等待")
            pauseForFocusInterruption(permanent = true)
            return
        }
        if (coexistFocusLost) {
            if (requestAudioFocus()) {
                Log.i(TAG_SERVICE, "切回打断续播并重新拿回音频焦点")
                clearFocusObservationState("enforceResumeMode")
            } else {
                Log.i(TAG_SERVICE, "切回打断续播时申请焦点失败，先暂停等待")
                pauseForFocusInterruption(permanent = true)
            }
        }
    }

    /**
     * 应用回到前台时补一次焦点恢复
     *
     * 对方可能已经停声但播放活动回调没有送达，或者永久丢失后对方从未出声，回前台后按当前是否安静直接续播
     */
    fun onAppForeground() {
        traceRecovery("app_foreground")
        appInForeground = true
        SplayerPlayerBridge.appInForeground = true
        nativeWindowReplenisher.onAppForeground()
        nativeHeartModeReplenisher.onAppForeground()
        nativeLyricPrefetcher.onAppForeground()
        cancelBackgroundErrorSkip()
        consecutiveBackgroundErrorSkips = 0
        val kind = focusWatchKind()
        if (kind == FocusWatchKind.NONE) return
        Log.i(TAG_SERVICE, "应用回到前台，检查焦点恢复 kind=$kind")
        if (kind != FocusWatchKind.PAUSED) {
            evaluateFocusRecovery(SystemClock.elapsedRealtime())
            return
        }
        if (hasHardSideInterruption()) {
            otherAudioQuietSince = 0L
            traceRecovery("task_cancel") { "source=onAppForeground task=focusReclaimTask present=${focusReclaimTask != null}" }
            focusReclaimTask?.let { mainHandler.removeCallbacks(it) }
            rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
            return
        }
        // 回到前台且没有通话、录音、闹钟等硬中断时，无论永久还是未归还的短暂丢失都放行续播检查
        if (shouldArmUnarmedFocusResume(
                permanentLoss = focusLostPermanently,
                silentForMs = 0L,
                hardSideInterruption = false,
                appInForeground = true,
            )
        ) {
            resumeArmed = true
        }
        if (hasOtherAudioPlaying()) {
            armResume()
            otherAudioQuietSince = 0L
            traceRecovery("task_cancel") { "source=onAppForeground task=focusReclaimTask present=${focusReclaimTask != null}" }
            focusReclaimTask?.let { mainHandler.removeCallbacks(it) }
            rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
            return
        }
        if (!resumeArmed) {
            otherAudioQuietSince = 0L
            rescheduleFocusWatch(FOCUS_WATCH_INTERVAL_MS)
            return
        }
        val now = SystemClock.elapsedRealtime()
        if (otherAudioQuietSince == 0L) otherAudioQuietSince = now
        val settleRemaining = max(0L, FOCUS_SETTLE_MS - (now - focusWatchSince))
        val requiredDelay = audioFocusResumeDelayMs(focusLostPermanently, appInForeground)
        val quietRemaining = max(0L, requiredDelay - (now - otherAudioQuietSince))
        traceRecovery("task_cancel") { "source=onAppForeground task=focusWatchTask present=${focusWatchTask != null}" }
        focusWatchTask?.let { mainHandler.removeCallbacks(it) }
        scheduleFocusReclaim(max(settleRemaining, quietRemaining))
    }

    /** 应用退到后台时恢复后台续播去抖，并在尾部余量偏低时启动原生 JIT 补窗观察 */
    fun onAppBackground() {
        traceRecovery("app_background")
        appInForeground = false
        SplayerPlayerBridge.appInForeground = false
        nativeWindowReplenisher.maybeSchedule("app_background")
        nativeHeartModeReplenisher.maybeSchedule("app_background")
        nativeLyricPrefetcher.maybeSchedule("app_background")
    }

    /**
     * 申请音频焦点
     * @returns 是否拿到焦点
     */
    private fun requestAudioFocus(): Boolean {
        val manager = getSystemService(AudioManager::class.java) ?: return true
        val existing = focusRequest
        val request = existing ?: run {
            val token = focusRequestTracker.beginRequest()
            if (BuildConfig.DEBUG) traceRequestGeneration = token
            val listener = AudioManager.OnAudioFocusChangeListener { change ->
                handleFocusChange(token, change)
            }
            AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(
                    android.media.AudioAttributes.Builder()
                        .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
                        .setContentType(android.media.AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build(),
                )
                // 声明由应用自己处理 duck：true 让系统不自动压音量而是把 CAN_DUCK 交给监听器，
                // 监听器据此只压低 SPlayer 自身输出；不允许 duck 的中断仍走 LOSS_TRANSIENT / LOSS
                .setWillPauseWhenDucked(true)
                .setOnAudioFocusChangeListener(listener, mainHandler)
                .build()
                .also { focusRequest = it }
        }
        val focusResult = manager.requestAudioFocus(request)
        val granted = focusResult == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        traceRecovery("focus_result") { "result=$focusResult reused=${existing != null}" }
        hasAudioFocus = granted
        if (!granted && existing == null && focusRequest === request) {
            focusRequest = null
            focusRequestTracker.invalidateRequests()
            if (BuildConfig.DEBUG) traceRequestGeneration += 1L
        }
        return granted
    }

    /** 放弃音频焦点并作废其回调，永久失焦、用户主动暂停、停止或服务销毁时调用 */
    private fun abandonAudioFocus() {
        hasAudioFocus = false
        val request = focusRequest
        focusRequest = null
        focusRequestTracker.invalidateRequests()
        if (BuildConfig.DEBUG) traceRequestGeneration += 1L
        traceRecovery("focus_abandon") { "hadRequest=${request != null}" }
        if (request != null) {
            getSystemService(AudioManager::class.java)?.abandonAudioFocusRequest(request)
        }
    }

    /**
     * 把播放变化原因转成可读标签，便于真机排查意外停播
     * @param reason - ExoPlayer 的播放变化原因
     * @returns 可读原因名称
     */
    private fun playWhenReadyReasonName(reason: Int): String = when (reason) {
        Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST -> "USER_REQUEST"
        Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS -> "AUDIO_FOCUS_LOSS"
        Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY -> "AUDIO_BECOMING_NOISY"
        Player.PLAY_WHEN_READY_CHANGE_REASON_REMOTE -> "REMOTE"
        Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM -> "END_OF_MEDIA_ITEM"
        Player.PLAY_WHEN_READY_CHANGE_REASON_SUPPRESSED_TOO_LONG -> "SUPPRESSED_TOO_LONG"
        else -> "UNKNOWN($reason)"
    }

    /**
     * 系统联网恢复后通知渲染层，并为本轮错误安排原生重连
     * @param source - 系统网络通知来源
     * @param owner - 网络通知到达时的播放意图，不影响后来新建的恢复
     */
    private fun onNetworkRestored(source: String, owner: PlaybackIntent) {
        val exo = player
        ProcessGuard.note(
            this,
            "系统默认网络恢复 source=$source wantsPlay=$wantsPlay state=${exo?.playbackState} hasErr=${lastErrorMessage != null} http=${lastErrorHttpStatus ?: "-"}",
        )
        SplayerPlayerBridge.emit("networkAvailable", JSObject().apply { put("source", source) })
        if (playbackIntent == owner) scheduleNativeNetworkRecovery()
        nativeWindowReplenisher.maybeSchedule("network_available")
        nativeHeartModeReplenisher.maybeSchedule("network_available")
        nativeLyricPrefetcher.maybeSchedule("network_available")
    }

    /** 为尚未被渲染层接管的本轮断流错误安排重连，焦点解除后也可重新安排 */
    private fun scheduleNativeNetworkRecovery() {
        val exo = player ?: return
        val errorOwner = nativeErrorRecoveryOwner ?: return
        if (!wantsPlay || errorOwner.intent != playbackIntent ||
            exo.playbackState != Player.STATE_IDLE || exo.mediaItemCount == 0 ||
            lastErrorMessage == null || lastErrorHttpStatus != null
        ) return
        traceRecovery("task_cancel") { "source=scheduleNativeNetworkRecovery task=networkRecoverTask present=${networkRecoverTask != null}" }
        networkRecoverTask?.let { mainHandler.removeCallbacks(it) }
        val owner = playbackIntent
        val scheduledElapsed = if (BuildConfig.DEBUG) SystemClock.elapsedRealtime() else 0L
        val scheduledUptime = if (BuildConfig.DEBUG) SystemClock.uptimeMillis() else 0L
        val task = Runnable {
            traceRecovery("network_run") { "ownerIntentGen=${owner.generation} ownerMatches=${playbackIntent == owner} errorOwnerMatches=${nativeErrorRecoveryOwner === errorOwner} scheduledElapsed=$scheduledElapsed scheduledUptime=$scheduledUptime delay=$NATIVE_NETWORK_RECOVER_DELAY_MS" }
            if (playbackIntent == owner && nativeErrorRecoveryOwner === errorOwner) {
                tryNativeNetworkRecovery()
            }
        }
        networkRecoverTask = task
        traceRecovery("network_schedule") { "ownerIntentGen=${owner.generation} scheduledElapsed=$scheduledElapsed scheduledUptime=$scheduledUptime delay=$NATIVE_NETWORK_RECOVER_DELAY_MS" }
        mainHandler.postDelayed(task, NATIVE_NETWORK_RECOVER_DELAY_MS)
    }

    /** WebView 冻结导致渲染层未在宽限期内接管时，由原生从断流位置重连当前媒体项 */
    private fun tryNativeNetworkRecovery() {
        traceRecovery("network_recovery_try")
        val exo = player ?: return
        if (!wantsPlay ||
            nativeErrorRecoveryOwner?.intent != playbackIntent ||
            focusInterrupted || sideChannelPaused || hasHardSideInterruption() ||
            exo.playbackState != Player.STATE_IDLE ||
            exo.mediaItemCount == 0 ||
            lastErrorMessage == null ||
            lastErrorHttpStatus != null
        ) {
            return
        }
        val pos = max(0L, lastErrorPositionMs)
        ProcessGuard.note(this, "原生断网恢复兜底重试 token=$currentToken pos=${pos}ms")
        if (!acquireFocusForPlayback() && activeAudioMode != AudioFocusMode.COEXIST) return
        clearLastError()
        if (pos > 0L) exo.seekTo(pos)
        exo.prepare()
        startPlayback()
    }

    /** 播放器监听，负责把状态变化翻译成事件 */
    private val playerListener = object : Player.Listener {
        /**
         * 记录播放器事件并执行原有状态同步
         * @param playbackState - 播放器本次提供的事件值
         */
        override fun onPlaybackStateChanged(playbackState: Int) {
            traceRecovery("player_state") { "observedState=$playbackState" }
            // 会话还在就不能让系统回收界面：暂停后退后台同样会整页重载，悬浮歌词也会被关掉
            val state = when (playbackState) {
                Player.STATE_IDLE -> "IDLE"
                Player.STATE_BUFFERING -> "BUFFERING"
                Player.STATE_READY -> "READY"
                else -> "ENDED"
            }
            RendererKeepAlive.update(playbackState != Player.STATE_IDLE, state)
            when (playbackState) {
                Player.STATE_READY -> {
                    ensureEqualizerApplied()
                    cancelTransitionWatchdog()
                    cancelBackgroundErrorSkip()
                    consecutiveBackgroundErrorSkips = 0
                    clearLastError()
                    resolvePrepared()
                    emitStateChanged()
                    // 就绪后才有时长的真值，这里回写一次给会话元数据
                    syncSessionDuration()
                }

                Player.STATE_ENDED -> {
                    cancelTransitionWatchdog()
                    emitStateChanged()
                    val payload = JSObject()
                    payload.put("token", currentToken)
                    payload.put("mediaId", player?.currentMediaItem?.mediaId.orEmpty())
                    // 预置窗口耗尽才会走到这里，明确告诉渲染层该由它续接队列而不是静默停在 IDLE
                    payload.put("queueExhausted", armedMediaIds.isEmpty())
                    SplayerPlayerBridge.emit("ended", payload)
                }

                Player.STATE_IDLE, Player.STATE_BUFFERING -> {
                    if (
                        playbackState == Player.STATE_BUFFERING &&
                        pendingTransitionToken.isNotEmpty() &&
                        pendingTransitionToken == currentToken &&
                        transitionWatchdogTask == null &&
                        player?.playWhenReady == true &&
                        (player?.currentPosition ?: 0L) <= 1_000L
                    ) {
                        armTransitionWatchdog(currentToken)
                    }
                    emitStateChanged()
                }
            }
            // 播放/暂停图标取自通知重建时的会话状态，这里补一次重建，避免图标停在上一档
            refreshNotification()
        }

        /**
         * 记录播放器事件并执行原有状态同步
         * @param isPlaying - 播放器本次提供的事件值
         */
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            traceRecovery("player_is_playing") { "observedPlaying=$isPlaying" }
            // 记录自身最后一次音频活跃时刻（包括刚切停的一刻），供起播前避开 HAL standby 的 isMusicActive 尾波
            lastOwnAudioActiveAt = SystemClock.elapsedRealtime()
            emitStateChanged()
            refreshNotification()
            mainHandler.removeCallbacks(positionTask)
            if (!isPlaying) return
            mainHandler.postDelayed(positionTask, POSITION_INTERVAL_MS)
            // 缓冲结束后才真正出声，这时起淡入才听得见
            if (fadeInPending) {
                fadeInPending = false
                startFade(targetVolume(), fadeDuration)
            }
        }

        /**
         * 记录播放器事件并执行原有状态同步
         * @param playWhenReady - 播放器本次提供的事件值
         * @param reason - 播放器本次提供的事件值
         */
        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            traceRecovery("player_ready") { "observedReady=$playWhenReady reason=${playWhenReadyReasonName(reason)} pausingForFocus=$pausingForFocus" }
            if (!playWhenReady) {
                ProcessGuard.note(
                    this@SplayerPlaybackService,
                    "播放暂停 playWhenReady=false reason=${playWhenReadyReasonName(reason)} pausingForFocus=$pausingForFocus state=${player?.playbackState} token=$currentToken",
                )
            }
            if (!pausingForFocus) {
                if (playWhenReady) {
                    nativeHeartModeReplenisher.maybeSchedule("play_when_ready")
                    nativeLyricPrefetcher.maybeSchedule("play_when_ready")
                } else if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST ||
                    reason == Player.PLAY_WHEN_READY_CHANGE_REASON_REMOTE ||
                    reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY
                ) {
                    replacePlaybackIntent(false, "onPlayWhenReadyChanged")
                    nativeHeartModeReplenisher.onPlaybackPaused()
                    clearFocusObservationState("onPlayWhenReadyChanged")
                    player?.volume = targetVolume()
                    abandonAudioFocus()
                }
            }
            refreshNotification()
        }

        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            if (mediaItem == null) return
            // SEEK 覆盖"通知栏与耳机键由原生接管前进"这一路，AUTO/REPEAT 覆盖曲尾自行前进与单曲循环
            if (reason != Player.MEDIA_ITEM_TRANSITION_REASON_AUTO &&
                reason != Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT &&
                reason != Player.MEDIA_ITEM_TRANSITION_REASON_SEEK
            ) {
                return
            }
            handleMediaItemTransition(mediaItem, reason)
        }

        override fun onEvents(player: Player, events: Player.Events) {
            // 时间轴增删窗口项会让下标平移，这里持续对齐当前媒体项位置，避免误判循环回绕
            lastObservedItemIndex = player.currentMediaItemIndex
        }

        /**
         * 记录播放器事件并执行原有状态同步
         * @param error - 播放器本次提供的事件值
         */
        override fun onPlayerError(error: PlaybackException) {
            traceRecovery("player_error") { "errorCode=${error.errorCode}" }
            cancelTransitionWatchdog()
            cancelNativeErrorRecovery("onPlayerError")
            val failed = onPrepareFailed
            clearPrepared()
            val message = describeError(error)
            val status = httpStatusOf(error)
            val position = max(0L, player?.currentPosition ?: 0L)
            lastErrorMessage = message
            lastErrorHttpStatus = status
            lastErrorPositionMs = position
            lastErrorToken = currentToken
            nativeErrorRecoveryOwner = ErrorRecoveryOwner(playbackIntent)
            traceRecovery("error_owner_created") { "source=onPlayerError" }
            Log.w(TAG_SERVICE, "播放出错 token=$currentToken pos=${position}ms msg=$message")
            ProcessGuard.note(
                this@SplayerPlaybackService,
                "播放出错 token=$currentToken pos=${position}ms http=${status ?: "-"} msg=$message",
            )
            val payload = JSObject()
            payload.put("message", message)
            payload.put("token", currentToken)
            payload.put("position", position)
            status?.let { payload.put("httpStatus", it) }
            SplayerPlayerBridge.emit("error", payload)
            failed?.invoke(message)
            emitStateChanged()
            scheduleBackgroundErrorSkip(currentToken)
        }
    }

    /** 会话回调，接受控制器并把自定义指令转成事件 */
    private val sessionCallback = object : MediaSession.Callback {
        /**
         * 接受控制器并声明自定义指令
         *
         * 通知栏的上一首、下一首、收藏走自定义会话指令，不在这里声明的话控制器看不到这些指令，
         * 对应的按钮会被 Media3 的显示约束过滤掉
         * @param session - 当前会话
         * @param controller - 发起连接的控制器
         * @returns 连接结果
         */
        override fun onConnect(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
        ): MediaSession.ConnectionResult {
            val commands = MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS.buildUpon()
            for (action in CUSTOM_SESSION_ACTIONS) commands.add(SessionCommand(action, Bundle.EMPTY))
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(commands.build())
                .build()
        }

        /**
         * 拦截通知栏与锁屏的上一首、下一首
         *
         * 队列真值在渲染层，窗口里没有预置项时把指令转成事件由渲染层裁决切哪一首。
         * 窗口里还有下一首时不在这里代跑：Media3 会把同一按键的请求在放行后再交给
         * LyricTitlePlayer.seekToNextMediaItem 执行一次，两处都 seek 就会跳两首
         * @param session - 当前会话
         * @param controller - 发起指令的控制器
         * @param playerCommand - 被请求的播放器指令
         * @returns 转给渲染层时返回失败以阻止 Media3 再执行一遍，其余放行
         */
        override fun onPlayerCommandRequest(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            playerCommand: Int,
        ): Int {
            val type = when (playerCommand) {
                Player.COMMAND_SEEK_TO_NEXT,
                Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
                -> "next"

                Player.COMMAND_SEEK_TO_PREVIOUS,
                Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
                -> "prev"

                else -> return SessionResult.RESULT_SUCCESS
            }
            val exo = player
            Log.i("SplayerSkip", "skip via onPlayerCommandRequest type=$type hasNext=${exo?.hasNextMediaItem()}")
            if (type == "next" && exo != null && exo.hasNextMediaItem()) return SessionResult.RESULT_SUCCESS
            val payload = JSObject()
            payload.put("type", type)
            SplayerPlayerBridge.emit("command", payload)
            return SessionResult.RESULT_ERROR_NOT_SUPPORTED
        }

        override fun onAddMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
        ): ListenableFuture<MutableList<MediaItem>> {
            val resolved = mediaItems.map { item ->
                val uri = item.requestMetadata.mediaUri ?: item.localConfiguration?.uri
                if (uri == null) item else item.buildUpon().setUri(uri).build()
            }
            return Futures.immediateFuture(resolved.toMutableList())
        }

        override fun onCustomCommand(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            customCommand: SessionCommand,
            args: Bundle,
        ): ListenableFuture<SessionResult> {
            val action = customCommand.customAction
            // 本地曲目的收藏由服务自己翻转并落盘，渲染层被冻结时也能立刻生效
            if (action == ACTION_TOGGLE_LIKE && toggleLikeFromNotification()) {
                return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
            }
            val type = when (action) {
                ACTION_NEXT -> "next"
                ACTION_PREVIOUS -> "prev"
                ACTION_TOGGLE_LIKE -> "toggleLike"
                else -> null
            }
            if (type != null) {
                // 渲染层被冻结时通知栏的下一首也得能走，预置窗口里还有下一首就直接由原生前进
                val exo = player
                Log.i("SplayerSkip", "skip via onCustomCommand type=$type hasNext=${exo?.hasNextMediaItem()}")
                if (type == "next" && exo != null && exo.hasNextMediaItem()) {
                    exo.seekToNextMediaItem()
                    return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
                }
                val payload = JSObject()
                payload.put("type", type)
                SplayerPlayerBridge.emit("command", payload)
            }
            return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        }
    }

    /** 创建播放服务与媒体会话，让会话控制和焦点恢复共享用户播放意愿 */
    override fun onCreate() {
        super.onCreate()
        traceRecovery("service_create")
        SplayerPlayerBridge.service = this
        // 播放服务可能先于 Activity 启动或被系统单独重建，冷启动时从桥接单例恢复前后台状态
        appInForeground = SplayerPlayerBridge.appInForeground
        nativeWindowReplenisher.updateConfig(SplayerPlayerBridge.nativeResolveConfig)
        nativeLyricPrefetcher.updateKillSwitch(SplayerPlayerBridge.nativeResolveConfig.enabled)
        // 进程重启后渲染层可能晚于服务恢复，先从偏好里读回上次选择的音频模式
        activeAudioMode = AudioFocusModeStore.read(this)
        SplayerPlayerBridge.audioMode = activeAudioMode
        ProcessGuard.onProcessStart(this)
        startForegroundPlaceholder()

        val attributes = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        val exo = ExoPlayer.Builder(this).build()
        // 第二个参数是 handleAudioFocus，这里必须为 false：焦点统一由服务自管，
        // ExoPlayer 自管时一丢焦点就会 abandon，短暂中断也收不到后续 GAIN
        exo.setAudioAttributes(attributes, false)
        exo.setHandleAudioBecomingNoisy(true)
        // 息屏后 CPU 与网络会被系统挂起，缓冲耗尽就会断流；清单已声明 WAKE_LOCK，这里让播放期间持有唤醒锁
        exo.setWakeMode(C.WAKE_MODE_NETWORK)
        exo.addListener(playerListener)
        player = exo
        // 永久丢失焦点后系统不再递回 GAIN，靠播放活动回调判断其他应用何时真正停声
        getSystemService(AudioManager::class.java)?.registerAudioPlaybackCallback(playbackCallback, mainHandler)
        runCatching {
            val cm = getSystemService(ConnectivityManager::class.java)
            val active = cm?.activeNetwork
            val caps = active?.let { cm.getNetworkCapabilities(it) }
            networkConnected = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            networkValidated = networkConnected &&
                caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
            lastNetworkHandle = active?.networkHandle ?: 0L
            cm?.registerDefaultNetworkCallback(networkCallback)
            networkCallbackRegistered = cm != null
        }.onFailure {
            Log.w(TAG_SERVICE, "注册默认网络回调失败：${it.message}")
        }

        // 会话替身把播放意愿交给服务，换替身仍只重发元数据，不重建音频
        val sessionBuilder = MediaSession.Builder(
            this,
            LyricTitlePlayer(exo, sessionMetadata, ::dispatchSkip, ::stop) { ready ->
                if (ready) play() else pause()
            },
        )
            .setCallback(sessionCallback)
        val loader = NotificationBitmapLoader(this, httpClient())
        sessionBuilder.setBitmapLoader(loader)
        val mediaSession = sessionBuilder.build()
        packageManager.getLaunchIntentForPackage(packageName)?.let { launch ->
            val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            val pending = PendingIntent.getActivity(this, REQUEST_OPEN_APP, launch, flags)
            mediaSession.setSessionActivity(pending)
        }
        session = mediaSession
        mediaSession.setMediaButtonPreferences(buildMediaButtons(liked = false))
        // 通知卡交给 Media3 默认 provider：Android 13 的系统媒体卡自带原生进度条与拖动，
        // 旧的自绘卡没有进度条、每帧还要做模糊，构建一次要十几秒，前台服务状态被拖到播放开始后 20 秒才建立
        val defaultProvider = DefaultMediaNotificationProvider.Builder(this)
            .setNotificationId(PLAYBACK_NOTIFICATION_ID)
            .setChannelId(PLAYBACK_CHANNEL_ID)
            .setChannelName(R.string.notification_channel_playback)
            .build()
            .apply { setSmallIcon(R.drawable.ic_stat_music) }
        val recordingProvider = PlaybackNotificationProvider(defaultProvider)
        notificationProvider = recordingProvider
        setMediaNotificationProvider(recordingProvider)
        addSession(mediaSession)
        // 默认策略在播放器 IDLE（曲终、报错、被系统打断）时就撤掉卡片，用户看到的是控件自己消失；
        // 改成始终保留，主动 stop 会清空媒体项、时间线为空，那时照样撤，语义不变
        setShowNotificationForIdlePlayer(MediaSessionService.SHOW_NOTIFICATION_FOR_IDLE_PLAYER_ALWAYS)
        lastKeepAliveAt = SystemClock.elapsedRealtime()
        mainHandler.postDelayed(notificationKeepAliveTask, NOTIFICATION_KEEPALIVE_MS)
        // Android 12+ 禁止后台应用重新进入前台服务，Media3 遇到该异常默认静默吞掉；
        // 接一份日志，真机复现时能直接从 logcat 判断后台播放是否被系统拦下
        setListener(
            object : MediaSessionService.Listener {
                override fun onForegroundServiceStartNotAllowedException() {
                    Log.w(
                        "SplayerPlaybackService",
                        "系统拒绝重新进入前台服务，后台播放可能随时被回收",
                    )
                    // 这一次更新已经被 Media3 丢掉了，改用普通 notify 把卡片内容补上
                    fallbackToNotify()
                }
            },
        )
    }

    /**
     * 提前进入前台服务状态
     *
     * Media3 要等通知构建完成才调用 startForeground，真机上这段空窗期里服务没有前台身份，
     * 别的应用冷启动占内存时最先被系统回收；先用一条占位通知占住位置，
     * 正式播放通知随后以同一个 id 原地覆盖
     */
    private fun startForegroundPlaceholder() {
        ensurePlaybackChannel()
        val notification = NotificationCompat.Builder(this, PLAYBACK_CHANNEL_ID)
            .setContentTitle(getString(R.string.app_name))
            .setSmallIcon(R.drawable.ic_stat_music)
            .setOngoing(true)
            .setSilent(true)
            .setShowWhen(false)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    PLAYBACK_NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
                )
            } else {
                startForeground(PLAYBACK_NOTIFICATION_ID, notification)
            }
        }.onFailure { Log.w(TAG_SERVICE, "进入前台服务失败：${it.message}") }
    }

    /**
     * 创建播放通知通道
     *
     * 通道只在自绘卡里创建过，改成系统卡后没人建，这里补齐；优先级保持低，避免出声干扰
     */
    private fun ensurePlaybackChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(PLAYBACK_CHANNEL_ID) != null) {
            return
        }
        val channel = NotificationChannel(
            PLAYBACK_CHANNEL_ID,
            getString(R.string.notification_channel_playback),
            NotificationManager.IMPORTANCE_LOW,
        )
        channel.setShowBadge(false)
        manager.createNotificationChannel(channel)
    }

    /**
     * 让 Media3 按当前状态重画一次通知
     *
     * 图标由通知重建时读到的会话状态决定：暂停只改 playWhenReady、真正出声才改 isPlaying，
     * 中间没有通知重建，图标就停在上一次的样子。重建时要不要留前台由
     * [onUpdateNotificationAsync] 统一裁决，这里不抢前台身份，免得和 Media3 自己的判定打架
     */
    private fun refreshNotification() {
        if (session == null) return
        mainHandler.post {
            if (session != null) triggerNotificationUpdate()
        }
    }

    /**
     * 把服务重新顶回前台
     *
     * 前台身份正常由通知更新自己维持，这里只兜住 Media3 判定无需前台却仍留着队列的情况：
     * 服务一掉前台身份，应用被缓存后连进程带通知一起回收，表现就是暂停一段时间后控件失效
     */
    private fun keepForegroundWhileLoaded() {
        val exo = player ?: return
        // 主动 stop 后队列为空，这里不再续命，让服务按正常路径退场
        if (exo.mediaItemCount == 0 || isPlaybackOngoing()) return
        val posted = postedPlaybackNotification() ?: return
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    posted.id,
                    posted.notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
                )
            } else {
                startForeground(posted.id, posted.notification)
            }
        }.onFailure { ProcessGuard.note(this, "重新进入前台服务失败：${it.message}") }
    }

    /** 取回 Media3 自己发出去的那条播放通知，重占前台要复用同一 id 与内容，不能再造一条 */
    private fun postedPlaybackNotification(): StatusBarNotification? {
        val manager = getSystemService(NotificationManager::class.java) ?: return null
        return manager.activeNotifications.firstOrNull { it.id == PLAYBACK_NOTIFICATION_ID }
    }

    /**
     * 裁决通知更新时要不要留在前台
     *
     * 默认实现只在播放进行中留前台：暂停满 10 分钟（DEFAULT_FOREGROUND_SERVICE_TIMEOUT_MS）就
     * stopForeground(DETACH)，通知还在、前台身份却没了，应用随后被系统当成缓存进程冻结，
     * 这期间的会话推送与通知重建全部停摆，卡片就停在冻结前那一帧。队列里还有歌时一律留前台，
     * 由 Media3 自己维持，状态变化与控件重绘才不会依赖进程是否还在活跃
     * @param session - 需要更新通知的会话
     * @param startInForegroundRequired - Media3 建议本次是否进入前台
     * @returns 通知更新完成的 future
     */
    override fun onUpdateNotificationAsync(
        session: MediaSession,
        startInForegroundRequired: Boolean,
    ): ListenableFuture<Void?> {
        val keepForeground = startInForegroundRequired || (player?.mediaItemCount ?: 0) > 0
        // 只在「本该退回后台、却仍留着队列」的这一次记一笔，避免每次通知重建都刷日志
        if (keepForeground && !startInForegroundRequired && !isPlaybackOngoing()) {
            Log.i(TAG_SERVICE, "暂停中仍留前台：队列里还有歌")
        }
        return super.onUpdateNotificationAsync(session, keepForeground)
    }

    /**
     * 进不了前台时改用普通通知更新落地
     *
     * Media3 发现需要前台却起不来时，整次更新连同卡片内容一起作废（异常只经
     * MediaSessionService.Listener 露一次面，triggerNotificationUpdate 内部吞掉返回值），
     * 通知栏就停在旧曲目上。notify() 不要求前台资格，用它把最后构建的内容补上
     */
    private fun fallbackToNotify() {
        val built = notificationProvider?.latest ?: return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        runCatching { manager.notify(built.notificationId, built.notification) }
            .onFailure { ProcessGuard.note(this, "通知降级落地失败：${it.message}") }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        // 进程被回收后系统会以空 intent 重启服务，只有队列真的空了才该收摊：
        // 重启时列表还在的话 Media3 会从会话状态把播放接着拉起来，先自停就会把这一手弄丢
        if (intent == null) {
            val items = player?.mediaItemCount ?: 0
            ProcessGuard.note(this, "服务被系统以空 intent 重启，剩余媒体项 $items")
            if (items == 0) {
                stopSelf()
                return START_NOT_STICKY
            }
        }
        return START_STICKY
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

    override fun onTaskRemoved(rootIntent: Intent?) {
        // 划掉最近任务不等于停止播放：暂停态也要留住会话与通知，等用户回来继续播
        ProcessGuard.note(this, "从最近任务移除，剩余媒体项 ${player?.mediaItemCount ?: 0}")
        if (player?.mediaItemCount == 0) {
            // 服务马上要停，动画的收尾回调不能再落到这里
            fadeInPending = false
            cancelFade()
            stopSelf()
        }
    }

    /** 销毁服务时先撤销用户意图与恢复任务，再释放播放器和系统监听 */
    override fun onDestroy() {
        traceRecovery("service_destroy")
        replacePlaybackIntent(false, "onDestroy")
        // 服务没了就没有会话，界面回到可牺牲状态
        RendererKeepAlive.update(false, "IDLE")
        // 动画回调晚于播放器释放会往已释放的实例写音量，先作废
        fadeInPending = false
        cancelFade(restoreVolume = false)
        mainHandler.removeCallbacks(positionTask)
        mainHandler.removeCallbacks(notificationKeepAliveTask)
        nativeWindowReplenisher.release()
        nativeHeartModeReplenisher.release()
        nativeLyricPrefetcher.release()
        nativePluginUrlResolverInstance?.release()
        nativePluginUrlResolverInstance = null
        nativeReplenishExecutor.shutdownNow()
        nativeHeartReplenishExecutor.shutdownNow()
        nativeLyricPrefetchExecutor.shutdownNow()
        lyricTimelineStore.clear()
        if (networkCallbackRegistered) {
            networkCallbackRegistered = false
            runCatching {
                getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(networkCallback)
            }
        }
        clearFocusObservationState("onDestroy")
        abandonAudioFocus()
        runCatching {
            getSystemService(AudioManager::class.java)?.unregisterAudioPlaybackCallback(playbackCallback)
        }
        clearPrepared()
        releaseVisualizer()
        releaseEqualizer()
        session?.release()
        session = null
        player?.release()
        player = null
        if (SplayerPlayerBridge.service === this) {
            SplayerPlayerBridge.service = null
        }
        ProcessGuard.onCleanExit(this)
        super.onDestroy()
    }

    /**
     * 载入一个音源并等待可播
     * @param url - 已解析的音源地址，可为 http(s)、file、content
     * @param headers - 流媒体鉴权头，本地文件传空表
     * @param token - 批次标识，随事件回传
     * @param autoPlay - 就绪后是否立即播放
     * @param queueIndex - 根曲目在队列里的下标，未知为 -1
     * @param onReady - 可播放回调，携带时长与格式
     * @param onFailed - 失败回调
     */
    fun prepare(
        url: String,
        headers: Map<String, String>,
        token: String,
        autoPlay: Boolean,
        queueIndex: Int = -1,
        onReady: (JSObject) -> Unit,
        onFailed: (String) -> Unit,
    ) {
        val exo = player
        if (exo == null) {
            onFailed("播放器尚未初始化")
            return
        }
        replacePlaybackIntent(autoPlay, "prepare")
        // 新的载入请求取代尚未结束的旧请求，同时作废旧的超时任务，避免 15 秒后误杀本次加载
        failPrepared("载入已取消")
        clearLastError()
        currentToken = token
        currentQueueIndex = queueIndex
        rootQueueIndex = queueIndex
        // 新装载会换掉整个播放列表，旧归属键与预取时间轴一并作废，等渲染层重新下发
        currentItemKey = token
        rootItemKey = token
        rootMetadata = MediaMetadata.EMPTY
        rootTrackId = ""
        rootSource = ""
        lyricTimelineStore.clear()
        onPrepared = onReady
        onPrepareFailed = onFailed
        // 换曲前还在跑的淡入淡出与旧中断观察必须作废，否则收尾回调会把新曲的音量改掉
        nativeWindowReplenisher.onQueueReset()
        nativeHeartModeReplenisher.onPlaybackReplaced()
        nativeLyricPrefetcher.onQueueReset("prepare")
        consecutiveBackgroundErrorSkips = 0
        clearFocusObservationState("prepare")
        fadeInPending = false
        cancelFade()
        // 换歌立刻清掉上一首的歌词，等渲染层推送新歌词后再显示
        lyricLine = ""
        lyricNextLine = ""
        // 载入会替换整条播放列表，之前预置的窗口与窗口循环随之失效
        armedMediaIds = emptyList()
        loopWindow = false
        // 换歌后的第一次切歌一律按前进处理，避免把单曲循环误判成整轮回到开头
        lastPlayedMediaId = token
        applyPlaybackMode()
        SplayerPlayerBridge.notifyPlaybackItemChanged()

        val item = MediaItem.Builder()
            .setUri(resolveUri(url))
            .setMediaId(token)
            .setMediaMetadata(MediaMetadata.EMPTY)
            .build()
        val httpFactory = OkHttpDataSource.Factory(httpClient())
            .setDefaultRequestProperties(headers)
        val dataSource = DefaultDataSource.Factory(this, httpFactory)
        val source = ProgressiveMediaSource.Factory(dataSource)
            .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(MEDIA_LOAD_MIN_RETRY_COUNT))
            .createMediaSource(item)

        exo.setMediaSource(source)
        // 只有确定会淡入时才先静音，关掉淡入淡出时必须直接给用户音量
        if (autoPlay && userVolume > 0f && fadeDuration > 0L) {
            exo.volume = 0f
            fadeInPending = true
        } else {
            exo.volume = targetVolume()
            fadeInPending = false
        }
        if (autoPlay) {
            acquireFocusForPlayback()
        } else {
            abandonAudioFocus()
        }
        exo.playWhenReady = autoPlay
        exo.prepare()
        if (autoPlay) {
            nativeWindowReplenisher.maybeSchedule("prepare")
            nativeHeartModeReplenisher.maybeSchedule("prepare")
            nativeLyricPrefetcher.maybeSchedule("prepare")
        }

        val timeout = Runnable { failPrepared("载入超时") }
        prepareTimeoutTask = timeout
        mainHandler.postDelayed(timeout, PREPARE_TIMEOUT_MS)
    }

    /** 开始播放，重建仍在缓冲的切歌超时，按设置淡入并补查后台原生 JIT 窗口 */
    fun play() {
        val exo = player ?: return
        val transitionPending = transitionWatchdogTask != null ||
            (pendingTransitionToken.isNotEmpty() && pendingTransitionToken == currentToken)
        ensureEqualizerApplied()
        replacePlaybackIntent(true, "play")
        clearLastError()
        clearFocusObservationState("play")
        acquireFocusForPlayback()
        startPlayback()
        if (transitionPending && exo.playWhenReady && exo.playbackState == Player.STATE_BUFFERING) {
            armTransitionWatchdog(currentToken)
        }
        nativeWindowReplenisher.maybeSchedule("play")
        nativeHeartModeReplenisher.maybeSchedule("play")
        nativeLyricPrefetcher.maybeSchedule("play")
    }

    /** 在允许播放时起播，负责淡入与瞬时音量处理 */
    private fun startPlayback() {
        traceRecovery("playback_start")
        val exo = player ?: return
        scheduleNativeNetworkRecovery()
        val target = targetVolume()
        if (target <= 0f) {
            // 音量为 0 时淡入没有意义，直接按静音播放
            cancelFade()
            fadeInPending = false
            exo.volume = 0f
            exo.play()
            return
        }
        if (fadeRunnable != null) {
            if (fadeTarget == target) {
                // 淡入已经在跑，重复点播放不再重启动画
                exo.play()
                return
            }
            // 暂停淡出还没落地：就地反向淡入，不先归零再起
            fadeInPending = false
            startFade(target, fadeDuration)
            exo.play()
            return
        }
        if (exo.playWhenReady || exo.isPlaying) {
            // 已经在播，只把瞬时音量补给当前目标值
            exo.volume = target
            exo.play()
            return
        }
        // 从暂停或停止态起步：先静音，等真正出声时由 isPlaying 回调起淡入
        if (fadeDuration > 0L) {
            exo.volume = 0f
            fadeInPending = true
        } else {
            exo.volume = target
            fadeInPending = false
        }
        exo.play()
    }

    /** 暂停播放，按设置淡出后再真正暂停，用户主动暂停要放弃焦点并清掉焦点中断标记 */
    fun pause() {
        val exo = player ?: return
        replacePlaybackIntent(false, "pause")
        nativeHeartModeReplenisher.onPlaybackPaused()
        consecutiveBackgroundErrorSkips = 0
        clearFocusObservationState("pause")
        abandonAudioFocus()
        fadeInPending = false
        // 淡出已经在跑，重复点暂停不再重启动画
        if (fadeRunnable != null && fadeTarget == 0f) return
        if (!exo.playWhenReady && !exo.isPlaying) {
            // 已经停在暂停态，只需要把可能残留的瞬时音量归位
            cancelFade()
            exo.volume = targetVolume()
            return
        }
        if (userVolume <= 0f) {
            cancelFade()
            exo.volume = 0f
            exo.pause()
            return
        }
        startFade(0f, fadeDuration) {
            val current = player
            current?.pause()
            // 暂停后把瞬时音量还给用户值：通知栏与耳机键绕过这里直接 play，
            // 音量留在 0 会让那种恢复变成静音播放
            current?.volume = targetVolume()
        }
    }

    /** 停止播放并清空媒体项，事件里的 token 随之失效 */
    fun stop() {
        val exo = player ?: return
        replacePlaybackIntent(false, "stop")
        nativeWindowReplenisher.onQueueReset()
        nativeHeartModeReplenisher.onPlaybackReplaced()
        nativeLyricPrefetcher.onQueueReset("stop", clearCache = true)
        consecutiveBackgroundErrorSkips = 0
        failPrepared("播放已停止")
        clearLastError()
        clearFocusObservationState("stop")
        abandonAudioFocus()
        // 停止是硬切，动画的收尾回调必须先作废
        fadeInPending = false
        cancelFade()
        exo.volume = targetVolume()
        exo.pause()
        exo.stop()
        exo.clearMediaItems()
        mainHandler.removeCallbacks(positionTask)
        currentToken = ""
        currentQueueIndex = -1
        rootQueueIndex = -1
        currentItemKey = ""
        rootItemKey = ""
        rootMetadata = MediaMetadata.EMPTY
        rootTrackId = ""
        rootSource = ""
        lyricTimelineStore.clear()
        lyricLine = ""
        lyricNextLine = ""
        emitStateChanged()
    }

    /**
     * 跳转到指定位置
     *
     * 拖动进度条会打断淡入淡出；如果被打断的是淡出，说明这次暂停还没落地，这里补上，避免暂停被拖动吞掉
     * @param positionMs - 目标毫秒位置
     */
    fun seekTo(positionMs: Long) {
        val exo = player ?: return
        val pausePending = fadeRunnable != null && fadeTarget == 0f
        cancelFade()
        if (pausePending) exo.pause()
        exo.seekTo(max(0L, positionMs))
        // 暂停时拖动进度没有位置心跳，这里按目标位置立刻重算当前行
        if (syncTimelineLyricAt(max(0L, positionMs))) pushSessionMetadata()
    }

    /**
     * 用渲染层算好的窗口替换原生队列里的后续曲目
     *
     * 渲染层醒着时曲尾由它自己切歌，这里只是把后面几首提前备好；渲染层被冻结后曲尾由
     * Media3 直接前进，窗口耗尽前不会断播。已有尾部仍是目标窗口的前缀时只追加缺少的几首，
     * 避免每次联动都丢掉下一首已经做好的缓冲
     * @param items - 按播放顺序排列的后续曲目，音源已由渲染层解析
     * @param loop - 窗口是否覆盖完整一轮队列，为 true 时曲尾交给播放器整体循环
     */
    fun applyNextWindow(items: List<NextWindowItem>, loop: Boolean) {
        nativeWindowReplenisher.onJsWindowRefilled()
        nativeHeartModeReplenisher.onJsWindowRefilled()
        nativeLyricPrefetcher.onQueueReset("js_window_refilled")
        val exo = player ?: return
        val current = exo.currentMediaItem?.mediaId ?: return
        // 重复预置当前曲会白占一个队列项，也会让通知栏下一首原地打转
        val desired = items.filter { it.mediaId.isNotEmpty() && it.mediaId != current }
        val desiredIds = desired.map { it.mediaId }
        val tail = tailIds(exo)
        // 队列只剩当前一首时窗口为空，整轮循环只能交给播放器自己兜住
        loopWindow = loop && (desiredIds.isNotEmpty() || exo.mediaItemCount <= 1)
        applyPlaybackMode()
        val plan = planNextWindow(tail, ringIds(exo), desiredIds, loopWindow)
        when (plan.action) {
            // 播放器里已经是同一轮队列，沿用现有媒体项，切歌时不动队列才不打断缓冲
            NextWindowAction.KEEP -> Unit
            // 尾部只是目标窗口的前缀，补上后面几首并裁掉已播项，避免队列无限增长
            NextWindowAction.APPEND -> {
                desired.takeLast(plan.appendCount).forEach { exo.addMediaSource(sourceOf(it)) }
                if (plan.prunePlayed) prunePlayedItems(exo)
            }
            NextWindowAction.REPLACE -> {
                clearWindow(exo)
                desired.forEach { exo.addMediaSource(sourceOf(it)) }
            }
        }
        armedMediaIds = tailIds(exo)
        pruneLyricTimelines()
    }

    /**
     * 返回预置窗口内每个媒体项实际携带的歌词归属键
     *
     * 沿用的旧媒体项仍保留上一次写入的键，渲染层要按这里返回的键预取时间轴
     * @returns 与播放器尾部顺序一致的曲目标识与实际归属键
     */
    fun windowLyricEntries(): List<Pair<String, String>> {
        val exo = player ?: return emptyList()
        val current = exo.currentMediaItemIndex
        if (current < 0) return emptyList()
        return (current + 1 until exo.mediaItemCount).map { index ->
            val item = exo.getMediaItemAt(index)
            // 根媒体项的 metadata 为空，绕回队首时用它的歌词归属键补上，便于渲染层预取
            val key = itemKeyOf(item.mediaMetadata).ifEmpty {
                if (item.mediaId == rootItemKey) item.mediaId else ""
            }
            item.mediaId to key
        }
    }

    /** 撤销预置的整个窗口，队列变更、单曲循环或随机模式切换时调用 */
    fun clearNextItem() {
        nativeWindowReplenisher.onQueueReset()
        nativeHeartModeReplenisher.onJsWindowRefilled()
        nativeLyricPrefetcher.onQueueReset("clear_next_item")
        val exo = player ?: return
        loopWindow = false
        applyPlaybackMode()
        clearWindow(exo)
        pruneLyricTimelines()
    }

    /** 渲染层推送新的原生元数据队列快照时重置并按需触发后台 JIT 检查 */
    internal fun onNativeQueueSnapshotUpdated() {
        mainHandler.post {
            nativeWindowReplenisher.onQueueReset()
            nativeWindowReplenisher.maybeSchedule("snapshot_updated")
            nativeHeartModeReplenisher.onQueueSnapshotUpdated(SplayerPlayerBridge.nativeTrackQueue.snapshot())
            nativeHeartModeReplenisher.maybeSchedule("snapshot_updated")
            // 渲染层仍在同步快照说明 WebView 活跃或已恢复，取消旧原生预取，歌词由渲染层重新下发
            nativeLyricPrefetcher.onWebViewRecovered()
        }
    }

    /** 渲染层更新原生后台取址配置（含运行时总开关）时立即同步 */
    internal fun onNativeResolveConfigUpdated(config: NativeResolveConfig) {
        mainHandler.post {
            nativeWindowReplenisher.updateConfig(config)
            if (config.enabled) {
                nativeWindowReplenisher.maybeSchedule("config_updated")
            }
            nativeHeartModeReplenisher.updateResolveConfig(config)
            if (config.enabled) {
                nativeHeartModeReplenisher.maybeSchedule("config_updated")
            }
            nativeLyricPrefetcher.updateKillSwitch(config.enabled)
            if (config.enabled) {
                nativeLyricPrefetcher.maybeSchedule("config_updated")
            }
        }
    }

    /**
     * 渲染层更新心动模式续推配置时同步给原生续推器
     * @param config - 心动模式、自动续推开关、歌单参数与已移除曲目
     */
    internal fun onNativeHeartModeConfigUpdated(config: NativeHeartModeConfig) {
        mainHandler.post {
            nativeHeartModeReplenisher.updateConfig(config)
            if (config.active) {
                nativeHeartModeReplenisher.maybeSchedule("heart_config_updated")
            }
            if (!config.heartMode) {
                nativeLyricPrefetcher.onQueueReset("heart_mode_exit")
            } else if (config.active) {
                nativeLyricPrefetcher.maybeSchedule("heart_config_updated")
            }
        }
    }

    /** 渲染层更新内存插件脚本快照时作废旧缓存与在途插件会话 */
    internal fun onNativePluginSpecsUpdated() {
        mainHandler.post {
            nativePluginUrlResolverInstance?.invalidatePlugins()
            nativeLyricPrefetcher.invalidateCache("plugin_scripts_updated")
        }
    }

    /**
     * 在 ExoPlayer 主线程将后台 JIT 解析得到的曲目追加到队列尾部并裁剪已播项
     * @param items - 保留原 mediaId / itemKey / trackId / queueIndex 的解析结果
     */
    private fun appendNativeReplenishedItems(items: List<NativeResolvedWindowItem>) {
        val exo = player ?: return
        val current = exo.currentMediaItem?.mediaId ?: return
        val existingTail = tailIds(exo).toSet()
        var appended = false
        val appendedStubs = ArrayList<NativeTrackStub>()
        for (resolved in items) {
            val stub = resolved.stub
            if (stub.mediaId.isEmpty() || stub.mediaId == current || stub.mediaId in existingTail) {
                continue
            }
            val nextItem = NextWindowItem(
                url = resolved.resolvedUrl,
                headers = emptyMap(),
                mediaId = stub.mediaId,
                metadata = buildMetadataFromStub(stub),
                lyricKey = stub.itemKey,
            )
            exo.addMediaSource(sourceOf(nextItem))
            appended = true
            appendedStubs.add(stub)
        }
        if (appended) {
            prunePlayedItems(exo)
            armedMediaIds = tailIds(exo)
            pruneLyricTimelines()
            nativeLyricPrefetcher.maybeSchedule("jit_append", appendedStubs)
        }
    }

    /**
     * 将原生元数据存根转换为与渲染层 `buildMetadata` 等价的 MediaMetadata
     * @param stub - 原生队列存根
     * @returns 携带完整 extras 与封面 URI 的媒体元数据
     */
    private fun buildMetadataFromStub(stub: NativeTrackStub): MediaMetadata {
        val builder = MediaMetadata.Builder()
            .setTitle(stub.title.ifEmpty { null })
            .setArtist(stub.artist.ifEmpty { null })
            .setAlbumTitle(stub.album.ifEmpty { null })
            .setDurationMs(if (stub.durationMs > 0L) stub.durationMs else null)
            .setIsBrowsable(false)
            .setIsPlayable(true)
        val extras = Bundle()
        if (stub.trackId.isNotEmpty()) extras.putString(EXTRA_TRACK_ID, stub.trackId)
        if (stub.source.isNotEmpty()) extras.putString(EXTRA_SOURCE, stub.source)
        if (stub.itemKey.isNotEmpty()) extras.putString(EXTRA_ITEM_KEY, stub.itemKey)
        if (stub.queueIndex >= 0) extras.putInt(EXTRA_QUEUE_INDEX, stub.queueIndex)
        if (!extras.isEmpty) builder.setExtras(extras)
        val coverUrl = stub.coverUrl
        if (!coverUrl.isNullOrEmpty()) {
            val artwork = if (coverUrl.startsWith("http", ignoreCase = true)) {
                Uri.parse(coverUrl)
            } else {
                resolveCompatUri(coverUrl)
            }
            runCatching { builder.setArtworkUri(artwork) }
        }
        return builder.build()
    }

    /**
     * 剪掉当前曲之外的预置项，并把当前曲之前的旧项一并移除
     * @param exo - 播放器
     */
    private fun clearWindow(exo: ExoPlayer) {
        val current = exo.currentMediaItemIndex
        if (current < 0) return
        if (current + 1 < exo.mediaItemCount) exo.removeMediaItems(current + 1, exo.mediaItemCount)
        // 曲尾自行前进留下的旧项要一并剪掉，长队列反复预置避免堆积
        prunePlayedItems(exo)
        armedMediaIds = emptyList()
    }

    /**
     * 移除当前曲之前的已播项，保持当前曲与尾部预置项不变
     *
     * 裁剪会令当前媒体项下标前移，同步重算 lastObservedItemIndex，避免后续单曲循环把下标差误判成跨项回绕
     * @param exo - 播放器
     */
    private fun prunePlayedItems(exo: ExoPlayer) {
        val current = exo.currentMediaItemIndex
        if (current > 0) {
            exo.removeMediaItems(0, current)
            lastObservedItemIndex = observedIndexAfterPrune(lastObservedItemIndex, current)
        }
    }

    /**
     * 读取当前曲之后的曲目标识
     * @param exo - 播放器
     * @returns 仍在队列里的预置窗口，没有当前曲时为空表
     */
    private fun tailIds(exo: ExoPlayer): List<String> {
        val current = exo.currentMediaItemIndex
        if (current < 0) return emptyList()
        return (current + 1 until exo.mediaItemCount).map { exo.getMediaItemAt(it).mediaId }
    }

    /**
     * 读取从当前曲之后绕回队首的曲目标识
     *
     * 窗口循环时播放器会从最后一项回到第一项，只有按这个顺序比对才能判断队列是否已
     * 覆盖完整一轮，避免每次切歌都重建队列
     * @param exo - 播放器
     * @returns 绕回顺序的曲目标识列表
     */
    private fun ringIds(exo: ExoPlayer): List<String> {
        val current = exo.currentMediaItemIndex
        if (current < 0) return emptyList()
        val after = (current + 1 until exo.mediaItemCount).map { exo.getMediaItemAt(it).mediaId }
        val before = (0 until current).map { exo.getMediaItemAt(it).mediaId }
        return after + before
    }

    /**
     * 把一首预置曲目变成可播放的媒体源
     * @param item - 预置窗口里的曲目
     * @returns 渐进式媒体源
     */
    private fun sourceOf(item: NextWindowItem): ProgressiveMediaSource {
        val httpFactory = OkHttpDataSource.Factory(httpClient())
            .setDefaultRequestProperties(item.headers)
        val dataSource = DefaultDataSource.Factory(this, httpFactory)
        // 渲染层常常还不知道下一首的时长，借用当前曲时长占位，就绪后会由 syncSessionDuration 校准
        val mediaItem = MediaItem.Builder()
            .setUri(resolveUri(item.url))
            .setMediaId(item.mediaId)
            .setMediaMetadata(withDurationFallback(item.metadata, baseMetadata.durationMs))
            .build()
        return ProgressiveMediaSource.Factory(dataSource)
            .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(PREARM_LOAD_MIN_RETRY_COUNT))
            .createMediaSource(mediaItem)
    }

    /** 把单曲循环与窗口循环落到播放器上，两者互斥 */
    private fun applyPlaybackMode() {
        val exo = player ?: return
        exo.repeatMode = when {
            repeatOne -> Player.REPEAT_MODE_ONE
            loopWindow -> Player.REPEAT_MODE_ALL
            else -> Player.REPEAT_MODE_OFF
        }
    }

    /**
     * 同步循环模式
     *
     * 只有单曲循环交给播放器，顺序与随机仍由渲染层预置窗口来裁决：
     * 随机模式的后续曲目只有渲染层算得出来，交给 REPEAT_MODE_ALL 会按队列顺序播
     * @param mode - `one` 表示单曲循环，其余按顺序播放
     */
    fun setRepeatMode(mode: String) {
        repeatOne = mode == "one"
        applyPlaybackMode()
    }

    /**
     * 取消进行中的淡入淡出
     * @param restoreVolume - true 时把瞬时音量交还给用户音量，false 时留在当前音量供反向续接
     */
    private fun cancelFade(restoreVolume: Boolean = true) {
        val runnable = fadeRunnable ?: return
        mainHandler.removeCallbacks(runnable)
        fadeRunnable = null
        fadeTarget = 0f
        if (restoreVolume) player?.volume = targetVolume()
    }

    /**
     * 用约 12ms 一步的线性曲线把播放器音量推到目标值
     *
     * 不用阻塞 sleep，也不把动画跑在播放器线程上：每一步都只是一次 setVolume，
     * 期间任何播放事件都能在下一步之前把它取消掉
     * @param to - 目标音量，等于用户音量时是淡入，0 时是淡出
     * @param durationMs - 动画时长，0 或距离为 0 时直接跳到目标
     * @param onDone - 动画自然走完后的收尾，被打断时不执行
     */
    private fun startFade(to: Float, durationMs: Long, onDone: () -> Unit = {}) {
        val exo = player ?: return
        val from = exo.volume.coerceIn(0f, 1f)
        val target = to.coerceIn(0f, 1f)
        cancelFade(restoreVolume = false)
        fadeTarget = target
        val steps = if (durationMs <= 0L) 0 else max(1, (durationMs / FADE_STEP_MS).toInt())
        if (steps == 0 || from == target) {
            exo.volume = target
            fadeTarget = 0f
            onDone()
            return
        }
        val delta = (target - from) / steps
        var index = 0
        val runnable = object : Runnable {
            override fun run() {
                val current = player
                if (current == null) {
                    fadeRunnable = null
                    fadeTarget = 0f
                    return
                }
                index++
                val last = index >= steps
                current.volume = if (last) target else (from + delta * index).coerceIn(0f, 1f)
                if (!last) {
                    mainHandler.postDelayed(this, FADE_STEP_MS)
                    return
                }
                fadeRunnable = null
                fadeTarget = 0f
                onDone()
            }
        }
        fadeRunnable = runnable
        mainHandler.postDelayed(runnable, FADE_STEP_MS)
    }

    /**
     * 设置音量
     *
     * 用户音量与瞬时音量分开：这里记下目标值并立即落到播放器上，进行中的淡入淡出让位，避免把用户调好的音量冲掉
     * @param volume - 0..1 的线性音量
     */
    fun setVolume(volume: Float) {
        userVolume = volume.coerceIn(0f, 1f)
        val exo = player ?: return
        val pausePending = fadeRunnable != null && fadeTarget == 0f
        cancelFade()
        fadeInPending = false
        exo.volume = targetVolume()
        // 用户先点了暂停又去调音量时，这次暂停不能因为动画被打断而丢掉
        if (pausePending) exo.pause()
    }

    /**
     * 设置播放速度（旧桥接兼容入口，保持当前移调与同步模式）
     * @param speed - 0.5..2 之间的倍率
     */
    fun setSpeed(speed: Float) {
        val clamped = speed.coerceIn(0.25f, 4f)
        val pitch = AudioTuningPolicy.pitchFactor(clamped, pitchSemitones, pitchSync)
        player?.setPlaybackParameters(PlaybackParameters(clamped, pitch))
    }

    /**
     * 实时设置速度、独立移调与同步模式
     *
     * ExoPlayer 的 PlaybackParameters 分别控制时间倍率与音调因子，保持音调同步时按半音换算，关闭同步时音调随速度变化
     * @param speed - 0.5..2 的播放倍率
     * @param semitones - -12..12 的整数半音偏移
     * @param pitchSync - true 时按半音独立移调，false 时随速度磁带变调
     * @returns 包含实际播放参数的状态快照
     */
    fun setPlaybackParameters(speed: Float, semitones: Float, pitchSync: Boolean): JSObject {
        AudioTuningPolicy.validatePlayback(speed, semitones)
        val exo = player ?: throw IllegalStateException("播放器尚未初始化")
        val pitch = AudioTuningPolicy.pitchFactor(speed, semitones.toInt(), pitchSync)
        runCatching { exo.setPlaybackParameters(PlaybackParameters(speed, pitch)) }.getOrElse {
            throw IllegalStateException("设置播放参数失败", it)
        }
        val actual = exo.playbackParameters
        check(kotlin.math.abs(actual.speed - speed) < 0.001f && kotlin.math.abs(actual.pitch - pitch) < 0.001f) {
            "设备未接受播放参数"
        }
        pitchSemitones = semitones.toInt()
        this.pitchSync = pitchSync
        return statusSnapshot()
    }

    /**
     * 生成状态快照
     * @returns 与 `NativePlayerStatus` 对应的对象
     */
    fun statusSnapshot(): JSObject {
        val exo = player
        val payload = JSObject()
        payload.put("state", if (exo == null) "idle" else stateOf(exo))
        payload.put("position", exo?.currentPosition ?: 0L)
        payload.put("duration", max(0L, exo?.duration ?: 0L))
        // 瞬时音量在淡入淡出期间会被临时压低，对外只报用户音量，避免渲染层把半截音量当成新设置
        payload.put("volume", userVolume.toDouble())
        payload.put("token", currentToken)
        payload.put("emittedAt", System.currentTimeMillis())
        payload.put("itemKey", currentItemKey)
        payload.put("queueIndex", currentQueueIndex)
        payload.put("currentTrackId", currentTrackId)
        payload.put("currentMediaId", exo?.currentMediaItem?.mediaId.orEmpty())
        payload.put("armedMediaIds", JSArray(armedMediaIds))
        payload.put("playbackSpeed", exo?.playbackParameters?.speed?.toDouble() ?: 1.0)
        payload.put("effectivePitch", exo?.playbackParameters?.pitch?.toDouble() ?: 1.0)
        payload.put("pitchSemitones", pitchSemitones)
        payload.put("pitchSync", pitchSync)
        payload.put("equalizerRequested", equalizerEnabled)
        payload.put("equalizerActive", equalizerActive)
        val appliedBands = if (equalizerAppliedBands.isNotEmpty()) equalizerAppliedBands else equalizerBands
        payload.put("equalizerBands", JSArray(appliedBands.toList()))
        payload.put("equalizerPreamp", equalizerPreamp.toDouble())
        equalizer?.let { meter ->
            val caps = JSObject()
            val range = meter.bandLevelRange
            caps.put("bandCount", meter.numberOfBands.toInt())
            caps.put("minGainDb", range[0] / 100.0)
            caps.put("maxGainDb", range[1] / 100.0)
            caps.put("preampMinDb", AudioTuningPolicy.MIN_PREAMP_DB.toDouble())
            caps.put("preampMaxDb", AudioTuningPolicy.MAX_PREAMP_DB.toDouble())
            val centers = JSArray()
            for (index in 0 until meter.numberOfBands.toInt()) centers.put(meter.getCenterFreq(index.toShort()) / 1000.0)
            caps.put("centerFrequenciesHz", centers)
            payload.put("equalizerCapabilities", caps)
        }
        val errorMessage = lastErrorMessage
        if (errorMessage != null && lastErrorToken == currentToken) {
            val errorPayload = JSObject()
            errorPayload.put("message", errorMessage)
            errorPayload.put("position", lastErrorPositionMs)
            errorPayload.put("token", lastErrorToken)
            lastErrorHttpStatus?.let { errorPayload.put("httpStatus", it) }
            payload.put("lastError", errorPayload)
        }
        return payload
    }

    /**
     * 读取当前播放位置与状态
     *
     * 悬浮歌词在渲染层停推时用它自校准锚点：后台限流会打断重锚，
     * 这期间的位置只能从这里取
     * @returns 位置、是否正在播放与播放速度，播放器尚未创建时为 null
     */
    fun playbackSample(): PlaybackSample? {
        val exo = player ?: return null
        return PlaybackSample(exo.currentPosition, exo.isPlaying, exo.playbackParameters.speed)
    }

    /**
     * 读取当前媒体项的归属快照
     * @returns 歌词键与曲目 id，尚未开始装载时为 null
     */
    internal fun playbackItemSnapshot(): PlaybackItemSnapshot? {
        if (currentItemKey.isEmpty()) return null
        return PlaybackItemSnapshot(currentItemKey, currentTrackId)
    }

    /**
     * 读取指定播放项的歌词时间轴，供浮窗在 WebView 冻结时兜底
     * @param itemKey - 播放项歌词归属键
     * @returns 时间轴，不存在时为 null
     */
    internal fun notificationLyricTimelineForOverlay(itemKey: String): NotificationLyricTimeline? =
        lyricTimelineStore.timeline(itemKey)

    /**
     * 读取当前曲目原始标题与歌手，供浮窗无歌词时占位
     * @returns 标题与歌手
     */
    internal fun currentTrackDisplayForOverlay(): Pair<String, String> =
        baseMetadata.title?.toString().orEmpty() to baseMetadata.artist?.toString().orEmpty()

    /**
     * 开关频谱推送
     * @param enabled - true 时创建采集器，false 时释放
     */
    fun setFftEnabled(enabled: Boolean) {
        if (!enabled) {
            releaseVisualizer()
            return
        }
        val exo = player ?: return
        if (visualizer != null) return
        val sessionId = exo.audioSessionId
        if (sessionId == C.AUDIO_SESSION_ID_UNSET) {
            mainHandler.postDelayed({ setFftEnabled(true) }, POSITION_INTERVAL_MS)
            return
        }
        val meter = runCatching { Visualizer(sessionId) }.getOrNull()
        if (meter == null) {
            // 输出设备切换后音频会话可能已不可挂载效果器，构造或初始化失败不应让进程崩溃
            Log.w("SplayerPlaybackService", "频谱采集器创建失败，已跳过")
            return
        }
        val configured = runCatching {
            meter.captureSize = Visualizer.getCaptureSizeRange()[1]
            meter.setDataCaptureListener(
                object : Visualizer.OnDataCaptureListener {
                    override fun onWaveFormDataCapture(
                        visualizer: Visualizer?,
                        waveform: ByteArray?,
                        samplingRate: Int,
                    ) {
                        if (waveform == null) return
                        val spectrum = spectrumOf(waveform)
                        val payload = JSObject()
                        payload.put("ldata", spectrum)
                        payload.put("rdata", spectrum)
                        SplayerPlayerBridge.emit("fftData", payload)
                    }

                    override fun onFftDataCapture(
                        visualizer: Visualizer?,
                        fft: ByteArray?,
                        samplingRate: Int,
                    ) = Unit
                },
                Visualizer.getMaxCaptureRate() / 2,
                true,
                false,
            )
            meter.enabled = true
        }
        if (configured.isFailure) {
            runCatching { meter.release() }
            Log.w("SplayerPlaybackService", "频谱采集器初始化失败，已跳过", configured.exceptionOrNull())
            return
        }
        visualizer = meter
    }

    /**
     * 实时下发均衡器设置并返回实际生效状态
     *
     * 音频会话尚未就绪时只保存待应用配置并如实报告未生效；就绪后应用失败会抛出给调用方并释放失效效果器
     * @param enabled - 是否启用均衡
     * @param bands - 请求频段增益 dB，应用时映射并裁剪到设备范围
     * @param preamp - 前置增益 dB，仅支持 0..12
     * @returns 应用后的状态快照
     */
    fun applyEqualizer(enabled: Boolean, bands: FloatArray, preamp: Float): JSObject {
        AudioTuningPolicy.validateEqualizerRequest(bands, preamp)
        val exo = player
        val sessionId = exo?.audioSessionId ?: C.AUDIO_SESSION_ID_UNSET
        if (exo == null || sessionId == C.AUDIO_SESSION_ID_UNSET) {
            releaseEqualizer()
            equalizerEnabled = enabled
            equalizerBands = bands.copyOf()
            equalizerPreamp = preamp
            return statusSnapshot()
        }
        // 音频会话随播放器重建而变化，挂在旧会话上的效果器已失效，必须释放后重建
        if (equalizer != null && equalizerSessionId != sessionId) releaseEqualizer()
        val applied = runCatching { applyEqualizerOnSession(sessionId, enabled, bands, preamp) }
        if (applied.isFailure) {
            // 系统剥离 AudioEffect 后读参数可能抛异常，释放失效句柄并让调用方保留上次成功的缓存
            releaseEqualizer()
            throw IllegalStateException(
                applied.exceptionOrNull()?.message ?: "均衡器应用失败",
                applied.exceptionOrNull(),
            )
        }
        equalizerEnabled = enabled
        equalizerBands = bands.copyOf()
        equalizerPreamp = preamp
        return statusSnapshot()
    }

    /**
     * 在指定音频会话上写入均衡参数
     * @param sessionId - 音频会话标识
     * @param enabled - 是否启用均衡
     * @param bands - 频段增益，单位 dB
     * @param preamp - 前置增益，单位 dB
     */
    private fun applyEqualizerOnSession(
        sessionId: Int,
        enabled: Boolean,
        bands: FloatArray,
        preamp: Float,
    ) {
        val meter = equalizer ?: Equalizer(0, sessionId).also {
            equalizer = it
            equalizerSessionId = sessionId
        }
        val range = meter.bandLevelRange
        val minLevel = range[0].toInt()
        val maxLevel = range[1].toInt()
        val count = meter.numberOfBands.toInt()
        check(count > 0 && count <= AudioTuningPolicy.MAX_BANDS) { "设备均衡器频段数量无效" }
        val centers = DoubleArray(count) { index -> meter.getCenterFreq(index.toShort()) / 1000.0 }
        val minDb = minLevel / 100f
        val maxDb = maxLevel / 100f
        val mapped = AudioTuningPolicy.mapBandGains(bands, centers, minDb, maxDb)
        for (index in 0 until count) {
            val level = (mapped[index] * 100).toInt().coerceIn(minLevel, maxLevel)
            meter.setBandLevel(index.toShort(), level.toShort())
            check(kotlin.math.abs(meter.getBandLevel(index.toShort()).toInt() - level) <= 1) {
                "系统均衡器未接受频段增益"
            }
        }

        loudness?.release()
        loudness = null
        val targetGain = (preamp * 100).toInt()
        if (enabled && targetGain > 0) {
            val gain = runCatching { LoudnessEnhancer(sessionId) }.getOrElse {
                throw IllegalStateException("当前输出不支持前置增益", it)
            }
            loudness = gain
            gain.setTargetGain(targetGain)
            check(kotlin.math.abs(gain.targetGain - targetGain) <= 1) { "系统未接受前置增益" }
            gain.enabled = true
        }

        val active = enabled && count > 0
        meter.enabled = active
        check(meter.enabled == active) { "系统均衡器未能切换启用状态" }
        equalizerActive = active
        equalizerAppliedBands = mapped
    }

    /**
     * 在播放就绪或播放器重建后重试待应用的均衡器配置
     *
     * 自动恢复失败只记录日志，状态快照保持未激活，下一次用户调整会明确返回失败
     */
    private fun ensureEqualizerApplied() {
        if (equalizerBands.isEmpty() || equalizerActive && equalizerEnabled) return
        val exo = player ?: return
        if (exo.audioSessionId == C.AUDIO_SESSION_ID_UNSET) return
        val applied = runCatching { applyEqualizer(equalizerEnabled, equalizerBands, equalizerPreamp) }
        if (applied.isFailure) {
            Log.w("SplayerPlaybackService", "恢复均衡器失败，状态保持未激活", applied.exceptionOrNull())
        }
    }

    /**
     * 更新通知栏元数据
     *
     * 只把元数据推给会话替身，真播放器的媒体项与播放位置都不动，因此刷新标题不会打断音频；
     * 曲目 id 与来源由渲染层写在元数据 extras 里带过来，供通知栏收藏使用
     * @param metadata - 曲目元数据
     * @param liked - 当前曲目是否已收藏
     */
    fun applyNowPlaying(metadata: MediaMetadata, liked: Boolean) {
        baseMetadata = metadata
        val trackId = trackIdOf(metadata)
        val source = sourceOf(metadata)
        currentTrackId = trackId
        currentSource = source
        if (rootItemKey.isNotEmpty() && currentItemKey == rootItemKey && trackId.isNotEmpty()) {
            rootMetadata = metadata
            rootTrackId = trackId
            rootSource = source
        }
        val revision = metadata.extras?.getLong(EXTRA_LIKED_REVISION) ?: 0L
        val displayed = NativeLikeStore.sync(
            applicationContext,
            currentTrackId,
            currentSource,
            liked,
            revision,
        )
        likedCurrent = displayed
        syncTimelineLyricAt(player?.currentPosition ?: 0L)
        pushSessionMetadata()
        session?.setMediaButtonPreferences(buildMediaButtons(displayed))
        nativeLyricPrefetcher.maybeSchedule("now_playing")
    }

    /**
     * 翻转当前曲目的收藏
     *
     * 渲染层在后台可能被系统冻结，甚至随应用被划掉而消失，只把指令抛回 WebView 会一直排队到
     * 应用重新打开才生效。这里把点击记录为带 requestId 的幂等意图并落盘，渲染层醒来后再幂等重放
     * @returns 原生是否已自行完成翻转，为 false 时需要渲染层接手
     */
    fun toggleLikeFromNotification(): Boolean {
        val trackId = currentTrackId
        if (trackId.isEmpty()) {
            Log.i(TAG_SERVICE, "收藏缺少曲目身份 source=$currentSource")
            return false
        }
        val change = NativeLikeStore.toggle(
            applicationContext,
            trackId,
            currentSource,
            likedCurrent,
            java.util.UUID.randomUUID().toString(),
        ) ?: return false
        val next = change.liked
        likedCurrent = next
        session?.setMediaButtonPreferences(buildMediaButtons(next))
        refreshNotification()
        val payload = JSObject()
        payload.put("trackId", trackId)
        payload.put("source", currentSource)
        payload.put("requestId", change.requestId)
        payload.put("liked", next)
        // 渲染层可能被冻结或已经消失，投递失败时持久意图仍留给恢复流程重放
        runCatching { SplayerPlayerBridge.emit("likeChanged", payload) }
        return true
    }

    /**
     * 读取元数据里携带的曲目 id
     * @param metadata - 曲目元数据
     * @returns 曲目 id，元数据没带时为空串
     */
    private fun trackIdOf(metadata: MediaMetadata): String =
        metadata.extras?.getString(EXTRA_TRACK_ID).orEmpty()

    /**
     * 用权威结果刷新当前曲的收藏显示
     * @param liked - 渲染层确认或回滚后的状态
     */
    fun refreshFavoriteDisplay(liked: Boolean) {
        likedCurrent = liked
        session?.setMediaButtonPreferences(buildMediaButtons(liked))
        refreshNotification()
    }

    /**
     * 读取元数据里携带的曲目来源
     * @param metadata - 曲目元数据
     * @returns 来源标识，元数据没带时为空串
     */
    private fun sourceOf(metadata: MediaMetadata): String =
        metadata.extras?.getString(EXTRA_SOURCE).orEmpty()

    /**
     * 更新通知栏展示的歌词行
     *
     * 渲染层只在歌词行变化时推送，这里再比较一次文本并合并 500ms 内的多次调用，
     * 避免逐字歌词把通知反复重建
     * @param line - 当前歌词行，空串表示无歌词
     * @param next - 紧随其后的歌词行，无歌词时为空串
     * @param asTitle - 是否把歌词行当作标题，曲名与歌手移到副标题
     */
    fun updateNotificationLyric(line: String, next: String, asTitle: Boolean) {
        val trimmed = line.trim().let { text ->
            if (text.length > LYRIC_TEXT_LIMIT) "${text.take(LYRIC_TEXT_LIMIT)}…" else text
        }
        val nextTrimmed = next.trim()
        if (trimmed == lyricLine && nextTrimmed == lyricNextLine && asTitle == lyricAsTitle) return
        // 旧通道按手动歌词处理，先撤掉当前项的时间轴，避免播放推进把手动文字顶掉
        lyricTimelineStore.remove(currentItemKey)
        lyricLine = trimmed
        lyricNextLine = nextTrimmed
        lyricAsTitle = asTitle
        pushSessionMetadata()
    }

    /**
     * 下发某个播放项的完整歌词时间轴
     *
     * 渲染层只负责把整首歌的歌词与时间点交过来，后台播放时由原生按播放位置与偏移自己推进，
     * 页面冻结不再影响通知栏歌词；时间轴按规范曲目身份索引，迟到的旧窗口项推送直接丢弃
     * @param itemKey - 播放项身份：装载批次的 token，或窗口项的规范曲目身份
     * @param marks - 按时间排序的歌词行，空表表示该曲没有歌词
     * @param offsetMs - 歌词偏移，与播放位置相加后再取行
     * @param asTitle - 通知栏歌词开关，关闭时清空所有时间轴并立刻回到纯歌曲信息
     * @param showTranslation - 是否优先展示翻译歌词，缺失译文时回退原文
     * @param source - 时间轴来源，缺省按渲染层处理
     * @param version - 时间轴版本，渲染层与原生预取据此避免旧结果覆盖新结果
     * @param preferenceVersion - 渲染层解析偏好版本
     * @param preferenceOnly - 为 true 时仅同步偏好，不清空或覆盖已有时间轴
     * @returns 是否接受并更新了时间轴或偏好状态
     */
    fun updateNotificationLyricTimeline(
        itemKey: String,
        marks: List<NotificationLyricMark>,
        offsetMs: Long,
        asTitle: Boolean,
        showTranslation: Boolean,
        source: String = LYRIC_TIMELINE_SOURCE_RENDERER,
        version: Long = 0L,
        preferenceVersion: Long = 0L,
        preferenceOnly: Boolean = false,
    ): Boolean {
        val normalizedSource =
            if (source == LYRIC_TIMELINE_SOURCE_NATIVE) LYRIC_TIMELINE_SOURCE_NATIVE
            else LYRIC_TIMELINE_SOURCE_RENDERER
        val accepted = lyricTimelineStore.update(
            itemKey = itemKey,
            marks = marks,
            offsetMs = offsetMs,
            asTitle = asTitle,
            showTranslation = showTranslation,
            source = normalizedSource,
            version = version,
            preferenceVersion = preferenceVersion,
            preferenceOnly = preferenceOnly,
            isKnownKey = { key -> isKnownLyricKey(key) },
            protectedKeys = setOf(currentItemKey, rootItemKey),
        )
        if (normalizedSource == LYRIC_TIMELINE_SOURCE_RENDERER) {
            nativeLyricPrefetcher.updatePreferences(
                lyricTimelineStore.preferences,
                if (preferenceOnly) "preference_only" else "renderer_timeline",
            )
        }
        lyricAsTitle = asTitle
        // 开关、偏移或当前项的时间轴变了：按同一时间轴重算当前行，文字有变才换会话替身
        if (resetLyricFromTimeline()) pushSessionMetadata()
        if (normalizedSource == LYRIC_TIMELINE_SOURCE_RENDERER) {
            nativeLyricPrefetcher.maybeSchedule("renderer_timeline")
        } else if (accepted) {
            SplayerPlayerBridge.notifyNativeLyricChanged(itemKey)
        }
        return accepted
    }

    /**
     * 判断歌词归属键是否属于当前项或仍留在播放器尾部窗口
     * @param key - 歌词归属键
     * @returns 仍在当前播放计划内时为 true
     */
    private fun isKnownLyricKey(key: String): Boolean {
        if (key == currentItemKey || key == rootItemKey) return true
        val exo = player ?: return false
        val current = exo.currentMediaItemIndex
        if (current < 0) return false
        return (current + 1 until exo.mediaItemCount).any { index ->
            itemKeyOf(exo.getMediaItemAt(index).mediaMetadata) == key
        }
    }

    /**
     * 播放推进时按时间轴更新歌词字段
     * @param positionMs - 播放器当前位置
     * @returns 展示字段是否变化
     */
    private fun syncTimelineLyricAt(positionMs: Long): Boolean {
        if (!lyricAsTitle) return false
        val timeline = lyricTimelineStore.timeline(currentItemKey) ?: return false
        val lines = notificationLyricLinesAt(timeline, positionMs)
        if (lines.line == lyricLine && lines.next == lyricNextLine) return false
        lyricLine = lines.line
        lyricNextLine = lines.next
        return true
    }

    /**
     * 时间轴、归属或开关变化后让展示字段与时间轴保持一致
     * @returns 展示字段是否变化；没有时间轴时清空为纯歌曲信息
     */
    private fun resetLyricFromTimeline(): Boolean {
        val lines = if (lyricAsTitle) {
            lyricTimelineStore.timeline(currentItemKey)?.let {
                notificationLyricLinesAt(it, player?.currentPosition ?: 0L)
            }
        } else {
            null
        }
        val line = lines?.line.orEmpty()
        val next = lines?.next.orEmpty()
        if (line == lyricLine && next == lyricNextLine) return false
        lyricLine = line
        lyricNextLine = next
        return true
    }

    /** 时间轴份数超出上限时淘汰最早的条目，当前项永不淘汰 */
    private fun trimLyricTimelines() {
        lyricTimelineStore.trim(setOf(currentItemKey, rootItemKey))
    }

    /** 只保留当前项与播放器里仍存在的队列项对应的时间轴 */
    private fun pruneLyricTimelines() {
        val exo = player ?: return
        val keep = HashSet<String>()
        keep.add(currentItemKey)
        keep.add(rootItemKey)
        for (index in 0 until exo.mediaItemCount) {
            val item = exo.getMediaItemAt(index)
            // 只有窗口项携带的键才是可下发的真实归属键，已装载项的批次 token 不参与预取映射
            val key = itemKeyOf(item.mediaMetadata)
            if (key.isNotEmpty()) keep.add(key)
        }
        lyricTimelineStore.retainKeys(keep)
    }

    /**
     * 读取元数据里携带的播放项歌词归属键
     * @param metadata - 曲目元数据
     * @returns 归属键，没有携带时为空串
     */
    private fun itemKeyOf(metadata: MediaMetadata): String =
        metadata.extras?.getString(EXTRA_ITEM_KEY).orEmpty()

    /**
     * 读取媒体项在队列里的下标
     * @param metadata - 媒体项元数据
     * @returns 队列下标，旧版本或根媒体项没有携带时为 -1
     */
    private fun queueIndexOf(metadata: MediaMetadata): Int =
        metadata.extras?.getInt(EXTRA_QUEUE_INDEX, -1) ?: -1

    /**
     * 元数据缺时长时补一份，系统媒体卡片的进度条读的就是 DURATION
     *
     * 渲染层拿不到时长时传 0，MediaMetadata 里就没有 DURATION 键，卡片会直接丢掉进度条。
     * 这里只在缺失时补，已有值一律不覆盖
     * @param metadata - 待下发的元数据
     * @param fallbackMs - 优先使用的兜底时长，为空表示改用播放器当前时长
     * @returns 补全时长后的元数据，无从补起时原样返回
     */
    private fun withDurationFallback(metadata: MediaMetadata, fallbackMs: Long? = null): MediaMetadata {
        if ((metadata.durationMs ?: 0L) > 0) return metadata
        val duration = fallbackMs?.takeIf { it > 0 } ?: player?.duration ?: 0L
        if (duration <= 0) return metadata
        return metadata.buildUpon().setDurationMs(duration).build()
    }

    /**
     * 就绪后把会话元数据的时长校准成播放器真值
     *
     * 预置项只能借用上一首的时长，本地文件也可能完全没有时长；就绪后 exo.duration 才准确，
     * 这时回写一次，卡片进度条的最大值才和实际播放长度一致
     */
    private fun syncSessionDuration() {
        val exo = player ?: return
        val duration = exo.duration
        if (duration <= 0 || baseMetadata.durationMs == duration) return
        baseMetadata = baseMetadata.buildUpon().setDurationMs(duration).build()
        pushSessionMetadata()
    }

    /**
     * 按歌词展示模式派生元数据，系统媒体卡片的标题与歌手读的就是这里
     *
     * 歌词标题模式把歌词放进标题，普通模式保留歌曲标题、把歌词接在歌手行末尾，
     * 两种模式都产出与原始元数据不同的结果，更新歌词后才能借元数据变化触发通知刷新
     * @param metadata - 曲目原始元数据
     * @returns 带歌词的派生元数据，没有歌词时原样返回
     */
    private fun withLyricTitle(metadata: MediaMetadata): MediaMetadata {
        val texts = resolveNotificationLyricTexts(
            metadata.title?.toString().orEmpty(),
            metadata.artist?.toString().orEmpty(),
            notificationLyric,
            lyricAsTitle,
        ) ?: return metadata
        val builder = metadata.buildUpon().setTitle(texts.title)
        if (texts.artist.isNotEmpty()) builder.setArtist(texts.artist)
        return builder.build()
    }

    /**
     * 把系统上/下一首转发给渲染层
     *
     * 播放器只有一个媒体项，系统按钮走 seekToNext/PreviousMediaItem 不会真的换歌，
     * 统一转成自定义会话指令，由渲染层按队列真值切歌
     * @param action - 自定义会话指令名
     */
    private fun dispatchSkip(action: String) {
        val current = session ?: return
        val command = SessionCommand(action, Bundle.EMPTY)
        for (controller in current.connectedControllers) {
            current.sendCustomCommand(controller, command, Bundle.EMPTY)
        }
    }

    /**
     * 把当前曲目与歌词状态推给会话替身
     *
     * Android 11 起系统媒体卡片由 SystemUI 自绘，标题只取自 MediaSession 的元数据，
     * 改通知栏 RemoteViews 不会影响卡片。给会话换一个新的替身会让 Media3 重新读一遍
     * 元数据并推给 SystemUI，而真播放器的媒体项与播放位置都没动，音频不会中断
     * @param force - 元数据没变也换替身，让会话把整份状态与元数据重发一遍，只在冻结恢复等兜底路径使用
     */
    private fun pushSessionMetadata(force: Boolean = false) {
        val exo = player ?: return
        val desired = withLyricTitle(withDurationFallback(baseMetadata))
        // 同一个替身实例会被 setPlayer 忽略，元数据没变时也不必制造多余回放
        if (!force && desired == sessionMetadata) return
        sessionMetadata = desired
        session?.setPlayer(
            LyricTitlePlayer(exo, desired, ::dispatchSkip, ::stop) { ready ->
                if (ready) play() else pause()
            },
        )
        // 换替身只重发元数据、不等同于通知重建；强制重发由调用方紧接着统一重建
        if (!force) refreshNotification()
    }

    /**
     * 构造通知栏按钮
     *
     * 上一首、下一首、收藏走自定义会话指令：队列真值在渲染层，播放器只有一个媒体项，
     * 用播放器指令会被判定为不可用而隐藏；四个按钮始终保留，能否切歌由渲染层裁决
     * 上/下一首不自己做按钮：MediaButtonPreferences 一旦占住 SLOT_BACK/SLOT_FORWARD，
     * Media3 会清掉 PlaybackStateCompat 的 SKIP 位，SystemUI 就退回快进/快退的双三角，
     * 交给系统标准指令后图标是单三角，点击由 LyricTitlePlayer 转发成会话指令回渲染层
     * @param liked - 当前曲目是否已收藏
     * @returns 供会话使用的按钮列表
     */
    private fun buildMediaButtons(liked: Boolean): List<CommandButton> = listOf(
        CommandButton.Builder(
            if (liked) CommandButton.ICON_HEART_FILLED else CommandButton.ICON_HEART_UNFILLED,
        )
            .setSessionCommand(SessionCommand(ACTION_TOGGLE_LIKE, Bundle.EMPTY))
            .setSlots(CommandButton.SLOT_OVERFLOW)
            .setDisplayName(
                getString(
                    if (liked) R.string.notification_action_unlike
                    else R.string.notification_action_like,
                ),
            )
            .build(),
    )

    /**
     * 解析 WebView 侧传入的地址
     *
     * Capacitor 把本地文件包装成 `https://localhost/_capacitor_file_/...`，
     * ExoPlayer 无法经本地服务访问，需要还原成 file 或 content 协议
     * @param raw - 渲染层传入的地址
     * @returns 原生可直接打开的 Uri
     */
    private fun resolveUri(raw: String): Uri = resolveCompatUri(raw)

    /**
     * 复用服务级 OkHttp 客户端，共享连接池并跟随媒体数据传输重定向
     * @returns OkHttp 客户端
     */
    private fun httpClient(): OkHttpClient = sharedHttpClient

    /**
     * 把播放器状态翻译成渲染层的状态名
     * @param exo - 播放器
     * @returns `NativePlaybackState` 取值
     */
    private fun stateOf(exo: Player): String = when (exo.playbackState) {
        Player.STATE_IDLE -> "idle"
        Player.STATE_BUFFERING -> "buffering"
        Player.STATE_READY -> if (exo.isPlaying) "playing" else "paused"
        Player.STATE_ENDED -> "stopped"
        else -> "idle"
    }

    /** 推送一次状态事件 */
    private fun emitStateChanged() {
        SplayerPlayerBridge.emit("stateChanged", statusSnapshot())
    }

    /**
     * 原生自行切歌后把新曲目回写渲染层
     *
     * 渲染层被系统冻结时队列推进只能由这里代跑一格：事件带回 mediaId，渲染层醒来后
     * 按它校正 playIndex，因此这里只上报状态，不能再触发一次切歌
     * @param mediaItem - 新的当前媒体项
     * @param reason - 切换原因，REPEAT 表示单曲循环重放同一首
     */
    private fun handleMediaItemTransition(mediaItem: MediaItem, reason: Int) {
        val exo = player ?: return
        replacePlaybackIntent(wantsPlay, "handleMediaItemTransition")
        Log.i(
            "SplayerPlayback",
            "advance reason=$reason mediaId=${mediaItem.mediaId} index=${exo.currentMediaItemIndex}/${exo.mediaItemCount} armed=$armedMediaIds",
        )
        Log.i("SplayerSkip", "skip via transition mediaId=${mediaItem.mediaId}")
        // 曲目已经换了，上一首还在跑的淡入淡出、看门狗与旧错误记录必须作废
        clearLastError()
        fadeInPending = false
        cancelFade()
        // cancelFade 在未启动动画时直接返回，若上一首停留在 fadeInPending=true 的静音态需补回用户音量
        exo.volume = targetVolume()
        // 归属键与下标都不能区分重复曲目；用切换前后的具体队列位置判断是否跨了媒体项
        val incomingKey = itemKeyOf(mediaItem.mediaMetadata).ifEmpty { mediaItem.mediaId }
        val currentIndex = exo.currentMediaItemIndex
        val wrapped = isRepeatWrap(reason, lastObservedItemIndex, currentIndex)
        lastObservedItemIndex = currentIndex
        lastPlayedMediaId = mediaItem.mediaId
        armedMediaIds = tailIds(exo)
        currentToken = mediaItem.mediaId
        // 根媒体项的 metadata 为空，绕回时用装载时记录的队列下标；窗口项自带下标
        currentQueueIndex = if (mediaItem.mediaId == rootItemKey) {
            rootQueueIndex
        } else {
            queueIndexOf(mediaItem.mediaMetadata)
        }
        // 窗口项带自己的歌词归属键；已装载项没有键时用批次 token，重复曲目的窗口项各有各的键
        currentItemKey = incomingKey
        nativeLyricPrefetcher.onTrackChanged("transition")
        pruneLyricTimelines()
        // 换曲立刻清掉上一首的歌词，等渲染层推送新歌词后再显示
        lyricLine = ""
        lyricNextLine = ""
        val isRootItem = mediaItem.mediaId == rootItemKey
        baseMetadata = if (isRootItem && rootMetadata !== MediaMetadata.EMPTY) {
            rootMetadata
        } else {
            mediaItem.mediaMetadata
        }
        currentTrackId = if (isRootItem && rootTrackId.isNotEmpty()) {
            rootTrackId
        } else {
            trackIdOf(baseMetadata)
        }
        currentSource = if (isRootItem && rootSource.isNotEmpty()) {
            rootSource
        } else {
            sourceOf(baseMetadata)
        }
        likedCurrent = NativeLikeStore.displayed(
            applicationContext,
            currentTrackId,
            currentSource,
            false,
        )
        // 已预置时间轴的窗口项切进来立刻派生歌词，没有预置时留空等渲染层补发
        resetLyricFromTimeline()
        SplayerPlayerBridge.notifyPlaybackItemChanged()
        pushSessionMetadata()
        val payload = JSObject()
        payload.put("mediaId", mediaItem.mediaId)
        payload.put(
            "reason",
            when {
                wrapped -> "auto"
                reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT -> "repeat"
                reason == Player.MEDIA_ITEM_TRANSITION_REASON_SEEK -> "seek"
                else -> "auto"
            },
        )
        payload.put("token", currentToken)
        payload.put("itemKey", currentItemKey)
        payload.put("queueIndex", currentQueueIndex)
        payload.put("trackId", currentTrackId)
        SplayerPlayerBridge.emit("trackAdvanced", payload)
        session?.setMediaButtonPreferences(buildMediaButtons(likedCurrent))
        emitStateChanged()
        mainHandler.removeCallbacks(positionTask)
        if (exo.playWhenReady) {
            // 无论 ExoPlayer 先切状态还是先触发切歌回调，只要起播期卡在 BUFFERING 都纳入看门狗
            pendingTransitionToken = mediaItem.mediaId
            if (exo.playbackState != Player.STATE_READY) {
                armTransitionWatchdog(mediaItem.mediaId)
            }
        }
        if (exo.isPlaying) {
            mainHandler.postDelayed(positionTask, POSITION_INTERVAL_MS)
        }
        nativeWindowReplenisher.maybeSchedule("transition")
        nativeHeartModeReplenisher.maybeSchedule("transition")
        nativeLyricPrefetcher.maybeSchedule("transition")
        if (focusWatchKind() != FocusWatchKind.NONE) startFocusWatch()
    }

    /**
     * 预置曲目缓冲超时时停流并上报错误，交由渲染层重新解析音源
     * @param expectedToken - 本次切歌进入的新曲目令牌
     */
    private fun armTransitionWatchdog(expectedToken: String) {
        cancelTransitionWatchdog()
        if (expectedToken.isEmpty()) return
        val owner = playbackIntent
        val task = Runnable {
            if (playbackIntent != owner) return@Runnable
            transitionWatchdogTask = null
            val exo = player ?: return@Runnable
            if (!shouldTriggerTransitionWatchdog(
                    expectedToken = expectedToken,
                    currentToken = currentToken,
                    playWhenReady = exo.playWhenReady,
                    playbackState = exo.playbackState,
                )
            ) {
                return@Runnable
            }
            val position = max(0L, exo.currentPosition)
            val message = "预置切歌缓冲超时 (timeout)"
            lastErrorMessage = message
            lastErrorHttpStatus = null
            lastErrorPositionMs = position
            lastErrorToken = currentToken
            nativeErrorRecoveryOwner = ErrorRecoveryOwner(owner)
            traceRecovery("error_owner_created") { "source=armTransitionWatchdog" }
            Log.w(TAG_SERVICE, "预置切歌缓冲超时 token=$currentToken pos=${position}ms state=${exo.playbackState}")
            ProcessGuard.note(
                this@SplayerPlaybackService,
                "预置切歌缓冲超时 token=$currentToken pos=${position}ms state=${exo.playbackState}",
            )
            exo.stop()
            val payload = JSObject()
            payload.put("message", message)
            payload.put("token", currentToken)
            payload.put("position", position)
            SplayerPlayerBridge.emit("error", payload)
            emitStateChanged()
            scheduleBackgroundErrorSkip(currentToken)
        }
        transitionWatchdogTask = task
        mainHandler.postDelayed(task, TRANSITION_PREPARE_TIMEOUT_MS)
    }

    /** 取消预置切歌起播看门狗 */
    private fun cancelTransitionWatchdog() {
        transitionWatchdogTask?.let { mainHandler.removeCallbacks(it) }
        transitionWatchdogTask = null
        pendingTransitionToken = ""
    }

    /** 取消尚未执行的后台错误兜底跳下一首任务 */
    private fun cancelBackgroundErrorSkip() {
        backgroundErrorSkipTask?.let { mainHandler.removeCallbacks(it) }
        backgroundErrorSkipTask = null
    }

    /**
     * 确认渲染层接管当前错误，撤销原生网络与跳曲恢复，保留错误观察记录
     * @param token - 渲染层确认已接管的曲目令牌，空串表示不区分曲目一律取消
     */
    fun acknowledgeError(token: String) {
        val owner = playbackIntent
        val errorOwner = nativeErrorRecoveryOwner
        mainHandler.post {
            if (playbackIntent == owner && nativeErrorRecoveryOwner === errorOwner &&
                (token.isEmpty() || token == currentToken)
            ) {
                val hadPending = backgroundErrorSkipTask != null || nativeErrorRecoveryOwner != null
                cancelNativeErrorRecovery("acknowledgeError")
                if (hadPending) {
                    ProcessGuard.note(
                        this,
                        "渲染层已接管播放错误，取消原生恢复 token=$token",
                    )
                }
            }
        }
    }

    /**
     * 判断指定下标的媒体项是否本地媒体
     * @param exo - 播放器
     * @param index - 目标媒体项下标
     * @returns 下标有效且为 file:// 或 content:// 时返回 true
     */
    private fun isMediaItemLocal(exo: ExoPlayer, index: Int): Boolean {
        if (index < 0 || index >= exo.mediaItemCount) return false
        return isLocalMediaUri(exo.getMediaItemAt(index).localConfiguration?.uri?.toString())
    }

    /**
     * 为后台播放错误安排原生兜底跳下一首
     *
     * 先给渲染层一个宽限期，期间唤醒的 WebView 可自行刷新地址并接管；
     * 宽限期结束后由 [tryNativeBackgroundErrorSkip] 重新核对实时状态再决定是否跳过
     * @param expectedToken - 出错时的当前曲目令牌
     */
    private fun scheduleBackgroundErrorSkip(expectedToken: String) {
        cancelBackgroundErrorSkip()
        val exo = player ?: return
        val currentIndex = exo.currentMediaItemIndex
        val targetIndex = resolveBackgroundErrorSkipTargetIndex(
            currentMediaItemIndex = currentIndex,
            mediaItemCount = exo.mediaItemCount,
            loopWindow = loopWindow,
        )
        val canSchedule = shouldScheduleBackgroundErrorSkip(
            appInForeground = appInForeground,
            wantsPlay = wantsPlay,
            pausedForFocus = focusInterrupted || sideChannelPaused,
            repeatOne = repeatOne,
            currentMediaItemIndex = currentIndex,
            mediaItemCount = exo.mediaItemCount,
            consecutiveSkips = consecutiveBackgroundErrorSkips,
            networkConnected = networkConnected,
            networkValidated = networkValidated,
            nextItemIsLocal = targetIndex != null && isMediaItemLocal(exo, targetIndex),
            errorHttpStatus = lastErrorHttpStatus,
            errorPositionMs = lastErrorPositionMs,
            loopWindow = loopWindow,
        )
        if (!canSchedule) {
            if (!appInForeground &&
                consecutiveBackgroundErrorSkips >= MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS &&
                targetIndex != null
            ) {
                ProcessGuard.note(
                    this,
                    "后台连续自动跳下一首已达上限 skips=$consecutiveBackgroundErrorSkips/$MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS token=$expectedToken",
                )
            }
            return
        }
        val owner = playbackIntent
        val errorOwner = nativeErrorRecoveryOwner
        val task = Runnable {
            if (playbackIntent == owner && nativeErrorRecoveryOwner === errorOwner) {
                tryNativeBackgroundErrorSkip(expectedToken)
            }
        }
        backgroundErrorSkipTask = task
        mainHandler.postDelayed(task, BACKGROUND_ERROR_SKIP_DELAY_MS)
        ProcessGuard.note(
            this,
            "后台播放出错，已安排 ${BACKGROUND_ERROR_SKIP_DELAY_MS}ms 后原生兜底跳下一首 token=$expectedToken state=${exo.playbackState}",
        )
    }

    /**
     * 宽限期结束后核对实时状态，仍停在后台空闲错误态时由原生跳到下一首预置曲目
     * @param expectedToken - 调度兜底时的曲目令牌
     */
    private fun tryNativeBackgroundErrorSkip(expectedToken: String) {
        backgroundErrorSkipTask = null
        val exo = player ?: return
        val targetIndex = resolveBackgroundErrorSkipTargetIndex(
            currentMediaItemIndex = exo.currentMediaItemIndex,
            mediaItemCount = exo.mediaItemCount,
            loopWindow = loopWindow,
        )
        val decision = decideBackgroundErrorSkip(
            appInForeground = appInForeground,
            wantsPlay = wantsPlay,
            pausedForFocus = focusInterrupted || sideChannelPaused,
            playbackStateIdle = exo.playbackState == Player.STATE_IDLE,
            expectedToken = expectedToken,
            currentToken = currentToken,
            lastErrorToken = lastErrorToken,
            hasLastError = lastErrorMessage != null,
            repeatOne = repeatOne,
            currentMediaItemIndex = exo.currentMediaItemIndex,
            mediaItemCount = exo.mediaItemCount,
            consecutiveSkips = consecutiveBackgroundErrorSkips,
            networkConnected = networkConnected,
            networkValidated = networkValidated,
            nextItemIsLocal = targetIndex != null && isMediaItemLocal(exo, targetIndex),
            errorHttpStatus = lastErrorHttpStatus,
            errorPositionMs = lastErrorPositionMs,
            loopWindow = loopWindow,
        )
        if (decision is BackgroundErrorSkipDecision.NoSkip) {
            ProcessGuard.note(
                this,
                "后台兜底跳下一首取消 reason=${decision.reason} token=$expectedToken",
            )
            return
        }
        val nextIndex = (decision as BackgroundErrorSkipDecision.SkipToIndex).nextIndex
        consecutiveBackgroundErrorSkips += 1
        Log.w(
            TAG_SERVICE,
            "后台错误兜底跳下一首 fromToken=$expectedToken toIndex=$nextIndex skips=$consecutiveBackgroundErrorSkips/$MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS",
        )
        ProcessGuard.note(
            this,
            "后台冻结兜底跳下一首 fromToken=$expectedToken toIndex=$nextIndex skips=$consecutiveBackgroundErrorSkips/$MAX_CONSECUTIVE_BACKGROUND_ERROR_SKIPS",
        )
        clearLastError()
        acquireFocusForPlayback()
        exo.seekTo(nextIndex, 0L)
        exo.prepare()
        startPlayback()
        if (exo.playbackState != Player.STATE_READY &&
            currentToken.isNotEmpty() &&
            transitionWatchdogTask == null
        ) {
            pendingTransitionToken = currentToken
            armTransitionWatchdog(currentToken)
        }
    }

    /** 就绪后把时长与格式回给渲染层 */
    private fun resolvePrepared() {
        val callback = onPrepared ?: return
        clearPrepared()
        val exo = player ?: return
        val payload = JSObject()
        payload.put("duration", max(0L, exo.duration))
        describeFormat(exo)?.let { format ->
            payload.put("format", format.first)
            payload.put("sampleRate", format.second)
        }
        callback(payload)
    }

    /**
     * 载入失败时回传错误
     * @param message - 错误描述
     */
    private fun failPrepared(message: String) {
        val callback = onPrepareFailed
        clearPrepared()
        callback?.invoke(message)
    }

    /** 清空载入回调与超时任务 */
    private fun clearPrepared() {
        prepareTimeoutTask?.let { mainHandler.removeCallbacks(it) }
        prepareTimeoutTask = null
        onPrepared = null
        onPrepareFailed = null
    }

    /** 清空最近一次未恢复的播放错误记录 */
    private fun clearLastError() {
        cancelNativeErrorRecovery("clearLastError")
        lastErrorMessage = null
        lastErrorHttpStatus = null
        lastErrorPositionMs = 0L
        lastErrorToken = ""
    }

    /**
     * 从当前音轨读取编码格式与采样率
     * @param exo - 播放器
     * @returns 格式名与采样率，读不到时为 null
     */
    private fun describeFormat(exo: ExoPlayer): Pair<String, Long>? {
        val groups = exo.currentTrackGroups
        for (groupIndex in 0 until groups.length) {
            val group = groups.get(groupIndex)
            for (trackIndex in 0 until group.length) {
                val format = group.getFormat(trackIndex)
                if (MimeTypes.getTrackType(format.sampleMimeType) != C.TRACK_TYPE_AUDIO) continue
                val name = formatName(format.sampleMimeType)
                val rate = format.sampleRate?.toLong() ?: 0L
                if (name != null) return name to rate
            }
        }
        return null
    }

    /**
     * 把 MIME 类型映射成常见扩展名
     * @param mimeType - 音轨 MIME 类型
     * @returns 扩展名，未知时返回 null
     */
    private fun formatName(mimeType: String?): String? = when (mimeType) {
        MimeTypes.AUDIO_MPEG -> "mp3"
        MimeTypes.AUDIO_FLAC -> "flac"
        MimeTypes.AUDIO_AAC, MimeTypes.AUDIO_MP4 -> "m4a"
        MimeTypes.AUDIO_WAV, MimeTypes.AUDIO_RAW -> "wav"
        MimeTypes.AUDIO_OGG -> "ogg"
        MimeTypes.AUDIO_OPUS -> "opus"
        else -> null
    }

    /**
     * 从异常链里找出 HTTP 状态码，渲染层据此区分鉴权失败与网络故障
     * @param error - 播放异常
     * @returns 状态码，找不到时为 null
     */
    private fun httpStatusOf(error: PlaybackException): Int? {
        var cause: Throwable? = error
        var depth = 0
        while (cause != null && depth < 6) {
            if (cause is HttpDataSource.InvalidResponseCodeException) return cause.responseCode
            cause = cause.cause
            depth++
        }
        return null
    }

    /**
     * 拼接异常描述，带上 `[HttpStatus:N]` 前缀让渲染层能区分取流被拒与网络故障
     * @param error - 播放异常
     * @returns 事件 message 与失败回调使用的描述
     */
    private fun describeError(error: PlaybackException): String {
        val name = PlaybackException.getErrorCodeName(error.errorCode)
        val detail = error.message ?: "播放失败"
        val status = httpStatusOf(error)
        return if (status != null) "[HttpStatus:$status] $name: $detail" else "$name: $detail"
    }

    /** 释放频谱采集器 */
    private fun releaseVisualizer() {
        visualizer?.let { meter ->
            runCatching {
                meter.enabled = false
                meter.release()
            }
        }
        visualizer = null
    }

    /** 释放均衡器与前置增益 */
    private fun releaseEqualizer() {
        equalizer?.let { meter ->
            runCatching {
                meter.enabled = false
                meter.release()
            }
        }
        equalizer = null
        equalizerSessionId = C.AUDIO_SESSION_ID_UNSET
        loudness?.let { gain ->
            runCatching {
                gain.enabled = false
                gain.release()
            }
        }
        loudness = null
        equalizerActive = false
        equalizerAppliedBands = FloatArray(0)
    }

    /**
     * 对波形做粗略的频域拆分
     *
     * 只取低频段且做抽样，够驱动频谱柱状图，避免在主线程上做完整 DFT
     * @param waveform - 8 位无符号波形
     * @returns 0..1 归一化后的频段能量
     */
    private fun spectrumOf(waveform: ByteArray): JSArray {
        val total = waveform.size
        val stride = max(1, total / 256)
        val output = JSArray()
        val binSize = max(1, (total / 2) / FFT_BINS)
        for (bin in 0 until FFT_BINS) {
            val target = bin * binSize
            val omega = 2.0 * PI * target / total
            var real = 0.0
            var imaginary = 0.0
            var index = 0
            while (index < total) {
                val sample = (waveform[index].toInt() and 0xFF) - 128
                real += sample * cos(omega * index)
                imaginary -= sample * sin(omega * index)
                index += stride
            }
            val magnitude = sqrt(real * real + imaginary * imaginary) / total
            output.put(min(1.0, magnitude / FFT_SCALE))
        }
        return output
    }
}


/**
 * 播放通知构建入口的包装
 *
 * 系统拒绝服务进入前台时 Media3 会把整次通知更新连同通知内容一起丢掉，异常只经
 * [MediaSessionService.Listener] 露一次面，调用方拿不到任何反馈。这里留一份最后构建的产物，
 * 被拒时改用普通 notify 落地，卡片内容就不再依赖前台资格
 * @param delegate - 真正的通知构建器，通常是 [DefaultMediaNotificationProvider]
 */
private class PlaybackNotificationProvider(
    private val delegate: MediaNotification.Provider,
) : MediaNotification.Provider {
    /** 最近一次构建出的播放通知，含 Media3 分配的通知 id */
    @Volatile
    var latest: MediaNotification? = null
        private set

    override fun createNotification(
        session: MediaSession,
        customLayout: ImmutableList<CommandButton>,
        actionFactory: MediaNotification.ActionFactory,
        onNotificationChangedCallback: MediaNotification.Provider.Callback,
    ): MediaNotification = delegate.createNotification(
        session,
        customLayout,
        actionFactory,
        onNotificationChangedCallback,
    ).also { latest = it }

    override fun handleCustomCommand(session: MediaSession, action: String, extras: Bundle): Boolean =
        delegate.handleCustomCommand(session, action, extras)

    override fun getNotificationChannelInfo(): MediaNotification.Provider.NotificationChannelInfo =
        delegate.getNotificationChannelInfo()
}


/**
 * 通知栏封面加载器
 *
 * Media3 只有在会话配置了 BitmapLoader 时才会去取封面位图，没配置时通知栏的 largeIcon 永远为空。
 * 这里用稳定 API 的 [BitmapLoader] 接口实现，覆盖本地文件、ContentResolver 与远程图片三条路径，
 * 并对同一个 artworkUri 缓存一张位图，避免歌词重绘通知时反复解码同一张图
 * @param context - 应用上下文，用于解析 content 协议
 * @param client - 复用一份 OkHttp 客户端，负责远程封面下载
 */
private class NotificationBitmapLoader(
    private val context: Context,
    private val client: OkHttpClient,
) : BitmapLoader {
    /** 单条封面缓存，键为 artworkUri */
    @Volatile
    private var cachedKey: String? = null

    @Volatile
    private var cachedBitmap: Bitmap? = null

    private val executor: ListeningExecutorService =
        MoreExecutors.listeningDecorator(Executors.newSingleThreadExecutor())

    /**
     * 声明支持的图片类型
     * @param mimeType - 图片的 MIME 类型
     * @returns 是否为图片类型
     */
    override fun supportsMimeType(mimeType: String): Boolean {
        Log.i(TAG, "supportsMimeType mime=$mimeType")
        return mimeType.startsWith("image/")
    }

    /**
     * 解码内存中的图片数据
     * @param data - 图片字节
     * @returns 解码后的位图
     */
    override fun decodeBitmap(data: ByteArray): ListenableFuture<Bitmap> {
        Log.i(TAG, "decodeBitmap bytes=${data.size}")
        return executor.submit(Callable { runLogged("decodeBitmap") { decodeBytes(data) } })
    }

    /**
     * 按 Uri 读取封面
     * @param uri - 封面地址，支持 file、content 与 http(s)
     * @returns 位图，失败时以异常结束
     */
    override fun loadBitmap(uri: Uri): ListenableFuture<Bitmap> {
        val key = uri.toString()
        Log.i(TAG, "loadBitmap uri=$key")
        val cached = cachedBitmap
        if (cached != null && key == cachedKey) {
            Log.i(TAG, "loadBitmap 命中缓存 ${cached.width}x${cached.height}")
            return Futures.immediateFuture(cached)
        }
        return executor.submit(Callable { runLogged("loadBitmap") { loadAndCache(uri, key) } })
    }

    /**
     * 阻塞读取封面，供通知卡片在后台线程取用
     *
     * 与 [loadBitmap] 共用同一份缓存，命中时不重复下载或解码
     * @param uri - 封面地址
     * @returns 位图
     */
    fun loadBlocking(uri: Uri): Bitmap {
        val key = uri.toString()
        val cached = cachedBitmap
        if (cached != null && key == cachedKey) return cached
        return loadAndCache(uri, key)
    }

    /**
     * 在后台线程执行读取并记录失败原因
     * @param action - 日志里的动作名
     * @param block - 实际读取逻辑
     * @returns 位图
     */
    private fun <T> runLogged(action: String, block: () -> T): T =
        try {
            block()
        } catch (error: Exception) {
            Log.e(TAG, "$action 失败", error)
            throw error
        }

    /**
     * 读取并缓存封面，命中缓存前先按协议分流
     * @param uri - 封面地址
     * @param key - 缓存键
     * @returns 位图
     */
    private fun loadAndCache(uri: Uri, key: String): Bitmap {
        Log.i(TAG, "loadAndCache scheme=${uri.scheme} key=$key")
        val bitmap = when (uri.scheme) {
            "http", "https" -> decodeBytes(download(key))
            "content" -> decodeBytes(readContent(uri, key))
            else -> decodeFile(uri)
        }
        Log.i(TAG, "loadAndCache 成功 ${bitmap.width}x${bitmap.height}")
        cachedKey = key
        cachedBitmap = bitmap
        return bitmap
    }

    /**
     * 通过 ContentResolver 读取图片字节
     * @param uri - content 协议地址
     * @param key - 缓存键，仅用于错误信息
     * @returns 图片字节
     */
    private fun readContent(uri: Uri, key: String): ByteArray =
        context.contentResolver.openInputStream(uri)?.use { it.readBytes() }
            ?: throw IOException("无法读取封面 $key")

    /**
     * 下载远程封面
     * @param url - 图片地址
     * @returns 图片字节
     */
    private fun download(url: String): ByteArray =
        client.newCall(Request.Builder().url(url).build()).execute().use { response ->
            if (!response.isSuccessful) throw IOException("封面下载失败 ${response.code} $url")
            response.body?.bytes() ?: throw IOException("封面响应为空 $url")
        }

    /**
     * 解码字节数组并按上限降采样
     * @param data - 图片字节
     * @returns 位图
     */
    private fun decodeBytes(data: ByteArray): Bitmap {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
        val options = BitmapFactory.Options().apply { inSampleSize = sampleSizeOf(bounds) }
        Log.i(
            TAG,
            "decodeBytes bounds=${bounds.outWidth}x${bounds.outHeight} sample=${options.inSampleSize}",
        )
        return BitmapFactory.decodeByteArray(data, 0, data.size, options)
            ?: throw IOException("封面数据无法解码")
    }

    /**
     * 解码本地文件并按上限降采样
     * @param uri - file 协议地址
     * @returns 位图
     */
    private fun decodeFile(uri: Uri): Bitmap {
        val path = uri.path ?: throw IOException("无法读取封面 $uri")
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(path, bounds)
        val options = BitmapFactory.Options().apply { inSampleSize = sampleSizeOf(bounds) }
        return BitmapFactory.decodeFile(path, options) ?: throw IOException("封面文件无法解码 $path")
    }

    /**
     * 计算降采样比例
     *
     * 通知栏大图只需要几百像素，整张解码原图会白白占用堆内存
     * @param bounds - 只读尺寸的解码结果
     * @returns 2 的幂次采样比
     */
    private fun sampleSizeOf(bounds: BitmapFactory.Options): Int {
        var sample = 1
        var size = max(bounds.outWidth, bounds.outHeight)
        while (size > MAX_ARTWORK_SIZE) {
            size /= 2
            sample *= 2
        }
        return sample
    }

    private companion object {
        /** 通知栏封面加载日志标签，便于 logcat 观察加载路径 */
        private const val TAG = "MediaNtfLoader"

        /** 通知栏封面解码上限，单位像素 */
        private const val MAX_ARTWORK_SIZE = 512
    }
}

/**
 * 原生播放插件
 *
 * 暴露给 WebView 的方法与 `src/platform/android/plugins/player.ts` 中的契约一一对应。
 * 播放实体在 [SplayerPlaybackService] 里，插件只做参数校验与事件转发
 */
@CapacitorPlugin(name = "SplayerPlayer")
class SplayerPlayerPlugin : Plugin() {
    companion object {
        /** 服务绑定等待上限，超时后拒绝排队命令，避免渲染层 Promise 永远悬空 */
        private const val SERVICE_BIND_TIMEOUT_MS = 3_000L

        /** 通知权限请求码，结果由系统回填，插件不处理回调 */
        private const val REQUEST_POST_NOTIFICATIONS = 2001

        /** 淡入淡出时长上限，防止异常配置让一次暂停拖上好几秒 */
        private const val MAX_FADE_DURATION_MS = 2_000L
    }

    /**
     * 排队等待播放服务的命令
     * @param call - 对应的渲染层调用，失败时需要 reject
     * @param block - 服务就绪后执行的操作
     */
    private class PendingCommand(
        val call: PluginCall,
        val block: (SplayerPlaybackService) -> Unit
    )

    /** 是否已绑定播放服务 */
    private val bound = AtomicBoolean(false)

    /** 内嵌封面磁盘缓存，首次读取元数据时创建 */
    private val coverStore by lazy { EmbeddedCoverStore(context.cacheDir) }

    /** 是否已发起过通知权限请求，避免每次播放都弹窗 */
    private var notificationPermissionAsked = false

    /** 服务未就绪时排队的命令 */
    private val pending = ArrayDeque<PendingCommand>()

    /** 主线程句柄，Capacitor 要求回调在主线程完成 */
    private val mainHandler = Handler(Looper.getMainLooper())

    /** 播放服务连接 */
    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            flushPending()
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            bound.set(false)
        }

        /** Media3 对 intent 缺少 SERVICE_INTERFACE 时返回空 binder，此时只能按失败处理 */
        override fun onNullBinding(name: ComponentName?) {
            bound.set(false)
            if (SplayerPlayerBridge.service != null) {
                flushPending()
                return
            }
            failPending("播放服务绑定失败")
        }
    }

    override fun load() {
        SplayerPlayerBridge.sink = object : SplayerPlayerBridge.Sink {
            override fun emit(event: String, payload: JSObject) {
                mainHandler.post { forwardToWeb(event, payload) }
            }
        }
    }

    /**
     * 把原生事件转发给 WebView
     * @param event - 事件名
     * @param payload - 事件负载
     */
    private fun forwardToWeb(event: String, payload: JSObject) {
        notifyListeners(event, payload)
    }

    override fun handleOnDestroy() {
        SplayerPlayerBridge.sink = null
        failPending("播放服务已销毁")
        if (bound.getAndSet(false)) {
            runCatching { context.unbindService(connection) }
        }
        super.handleOnDestroy()
    }

    /**
     * 载入音源
     *
     * 原生侧只负责把 URL 交给 ExoPlayer，远程鉴权头随请求下发，
     * `streaming://` 之类的占位地址已由渲染层解析成最终地址
     */
    @PluginMethod
    fun load(call: PluginCall) {
        val url = call.getString("url")
        if (url.isNullOrBlank()) {
            call.reject("缺少音源地址")
            return
        }
        val token = call.getString("token") ?: ""
        val autoPlay = call.getBoolean("autoPlay", true) ?: true
        val headers = readHeaders(call.getData())
        ensureNotificationPermission()
        withService(call) { service ->
            service.prepare(
                url = url,
                headers = headers,
                token = token,
                autoPlay = autoPlay,
                queueIndex = call.getInt("queueIndex", -1) ?: -1,
                onReady = { payload -> call.resolve(payload) },
                onFailed = { message -> call.reject(message) },
            )
        }
    }

    /** 开始播放 */
    @PluginMethod
    fun play(call: PluginCall) {
        ensureNotificationPermission()
        withService(call) { service ->
            service.play()
            call.resolve()
        }
    }

    /** 暂停播放 */
    @PluginMethod
    fun pause(call: PluginCall) {
        withService(call) { service ->
            service.pause()
            call.resolve()
        }
    }

    /** 停止播放 */
    @PluginMethod
    fun stop(call: PluginCall) {
        withService(call) { service ->
            service.stop()
            call.resolve()
        }
    }

    /** 跳转到指定毫秒位置 */
    @PluginMethod
    fun seek(call: PluginCall) {
        val position = call.getDouble("position") ?: 0.0
        withService(call) { service ->
            service.seekTo(position.toLong())
            call.resolve()
        }
    }

    /** 设置音量 */
    @PluginMethod
    fun setVolume(call: PluginCall) {
        val volume = call.getFloat("volume") ?: 1f
        withService(call) { service ->
            service.setVolume(volume)
            call.resolve()
        }
    }

    /** 设置播放速度（旧桥接兼容入口） */
    @PluginMethod
    fun setSpeed(call: PluginCall) {
        val speed = call.getFloat("speed") ?: 1f
        withService(call) { service ->
            service.setSpeed(speed)
            call.resolve()
        }
    }

    /** 实时设置速度、移调与音调同步模式 */
    @PluginMethod
    fun setPlaybackParameters(call: PluginCall) {
        val speed = call.getFloat("speed") ?: 1f
        val semitones = call.getFloat("semitones") ?: 0f
        val pitchSync = call.getBoolean("pitchSync", true) ?: true
        withService(call) { service ->
            runCatching { service.setPlaybackParameters(speed, semitones, pitchSync) }
                .onSuccess { call.resolve(it) }
                .onFailure { call.reject(it.message ?: "设置播放参数失败") }
        }
    }

    /** 读取当前状态 */
    @PluginMethod
    fun getStatus(call: PluginCall) {
        val service = SplayerPlayerBridge.service
        if (service == null) {
            call.resolve(idleStatus())
            return
        }
        mainHandler.post { call.resolve(service.statusSnapshot()) }
    }

    /** 开关频谱推送 */
    @PluginMethod
    fun setFftEnabled(call: PluginCall) {
        val enabled = call.getBoolean("enabled", false) ?: false
        withService(call) { service ->
            service.setFftEnabled(enabled)
            call.resolve()
        }
    }

    /** 整组下发均衡器设置 */
    @PluginMethod
    fun setEqualizer(call: PluginCall) {
        val enabled = call.getBoolean("enabled", false) ?: false
        val preamp = call.getFloat("preamp") ?: 0f
        val bands = readBands(call)
        withService(call) { service ->
            runCatching { service.applyEqualizer(enabled, bands, preamp) }
                .onSuccess { call.resolve(it) }
                .onFailure { call.reject(it.message ?: "均衡器应用失败") }
        }
    }

    /** 更新通知栏与锁屏信息 */
    @PluginMethod
    fun updateNowPlaying(call: PluginCall) {
        val liked = call.getBoolean("liked", false) ?: false
        withService(call) { service ->
            service.applyNowPlaying(buildMetadata(call.getData()), liked)
            call.resolve()
        }
    }

    /**
     * 取走应用未运行时原生记录的收藏变更（旧桥接兼容视图）
     * @param call - 结果以曲目 id 到收藏状态的映射返回，没有记录时为空对象
     */
    @PluginMethod
    fun drainLikeChanges(call: PluginCall) {
        val changes = NativeLikeStore.drain(context)
        val payload = JSObject()
        val ids = ArrayList<String>(changes.size)
        for (change in changes) {
            payload.put(change.trackId, change.liked)
            ids.add(change.requestId)
        }
        if (ids.isNotEmpty()) NativeLikeStore.acknowledge(context, ids)
        call.resolve(payload)
    }

    /**
     * 读取待渲染层幂等重放的收藏意图，不删除记录
     * @param call - changes 为 [{requestId,trackId,source,liked}]
     */
    @PluginMethod
    fun drainFavoriteChanges(call: PluginCall) {
        val changes = JSArray()
        for (change in NativeLikeStore.drain(context)) {
            changes.put(
                JSObject()
                    .put("requestId", change.requestId)
                    .put("trackId", change.trackId)
                    .put("source", change.source)
                    .put("liked", change.liked),
            )
        }
        call.resolve(JSObject().put("changes", changes))
    }

    /**
     * 渲染层已按期望状态执行成功，移除对应意图
     * @param call - requestIds 为已执行的意图 id
     */
    @PluginMethod
    fun ackFavoriteChanges(call: PluginCall) {
        val ids = readRequestIds(call)
        NativeLikeStore.acknowledge(context, ids)
        call.resolve()
    }

    /**
     * 渲染层无法执行，回滚通知栏的乐观显示
     * @param call - requestIds 与 renderer 实际 liked
     */
    @PluginMethod
    fun rejectFavoriteChanges(call: PluginCall) {
        val ids = readRequestIds(call)
        val actual = call.getBoolean("liked", false) ?: false
        val affected = NativeLikeStore.reject(context, ids, actual)
        if (affected == null) {
            call.resolve(JSObject().put("affected", false))
            return
        }
        withService(call) { service ->
            service.refreshFavoriteDisplay(affected)
            call.resolve(JSObject().put("affected", true).put("liked", affected))
        }
    }

    /**
     * 读取请求 id 数组
     * @param call - 插件调用
     * @returns 非空 id 列表
     */
    private fun readRequestIds(call: PluginCall): List<String> {
        val array = call.getArray("requestIds") ?: JSArray()
        return (0 until array.length()).mapNotNull {
            array.optString(it, "").takeIf { id -> id.isNotEmpty() }
        }
    }

    /**
     * 预置播放窗口
     *
     * 只用于曲尾兜底，元数据用原始曲名与歌手：冻结期间切歌时不会把上一首的歌词行当成标题
     * @param call - items 为按播放顺序排列的后续曲目，loop 表示窗口是否覆盖完整一轮队列
     */
    @PluginMethod
    fun setNextItems(call: PluginCall) {
        val array = call.getArray("items") ?: JSArray()
        val items = ArrayList<NextWindowItem>(array.length())
        for (index in 0 until array.length()) {
            val raw = array.optJSONObject(index) ?: continue
            val url = raw.optNonEmptyString("url") ?: continue
            val mediaId = raw.optNonEmptyString("mediaId") ?: continue
            items.add(
                NextWindowItem(
                    url,
                    readHeaders(raw),
                    mediaId,
                    buildMetadata(raw),
                    raw.optNonEmptyString("lyricKey").orEmpty(),
                ),
            )
        }
        val loop = call.getBoolean("loop", false) == true
        withService(call) { service ->
            service.applyNextWindow(items, loop)
            val entries = JSArray()
            for ((mediaId, lyricKey) in service.windowLyricEntries()) {
                entries.put(JSObject().put("mediaId", mediaId).put("lyricKey", lyricKey))
            }
            call.resolve(JSObject().put("entries", entries))
        }
    }

    /** 撤销预置的下一首 */
    @PluginMethod
    fun clearNextItem(call: PluginCall) {
        withService(call) { service ->
            service.clearNextItem()
            call.resolve()
        }
    }

    /** 同步循环模式，`one` 交给播放器循环 */
    @PluginMethod
    fun setRepeatMode(call: PluginCall) {
        val mode = call.getString("mode").orEmpty()
        withService(call) { service ->
            service.setRepeatMode(mode)
            call.resolve()
        }
    }

    /**
     * 同步淡入淡出时长
     *
     * 设置值为 0 表示直接切换音量，渲染层在关闭淡入淡出时正是这样下发；
     * 只写单例字段，不绑定服务，免得应用启动阶段为存一个数字就弹出前台通知
     * @param call - duration 为毫秒时长，缺省或非法值按 0 处理
     */
    @PluginMethod
    fun setFadeDuration(call: PluginCall) {
        val raw = call.getDouble("duration") ?: 0.0
        SplayerPlayerBridge.fadeDurationMs = raw.toLong().coerceIn(0L, MAX_FADE_DURATION_MS)
        call.resolve()
    }

    /**
     * 同步音频共存模式
     *
     * 只写桥接单例与原生偏好，不绑定播放服务，避免设置页切换时拉起前台通知；
     * 服务存活时由单例通知服务立即按新模式处理播放中切换
     * @param call - mode 为 resume / coexist
     */
    @PluginMethod
    fun setAudioMode(call: PluginCall) {
        val mode = AudioFocusMode.fromWire(call.getString("mode"))
        SplayerPlayerBridge.audioMode = mode
        AudioFocusModeStore.write(context, mode)
        SplayerPlayerBridge.service?.onAudioModeChanged(mode)
        call.resolve()
    }

    /**
     * 同步原生元数据队列快照（不含会过期的在线音频直链），供后台 JIT 按需补窗使用
     *
     * 只写入桥接单例并在服务存活时通知，不主动绑定前台服务，避免启动期无故拉起通知栏
     * @param call - stubs / currentMediaId / currentIndex / playMode / loopWindow / generation
     */
    @PluginMethod
    fun setNativeQueueSnapshot(call: PluginCall) {
        val snapshot = NativeQueueSnapshot.fromJson(call.data)
        if (SplayerPlayerBridge.nativeTrackQueue.update(snapshot)) {
            SplayerPlayerBridge.service?.onNativeQueueSnapshotUpdated()
        }
        call.resolve()
    }

    /**
     * 同步原生后台取址配置（设备标识、音质档位与运行时总开关）
     *
     * 只写入桥接单例并在服务存活时通知，不主动绑定前台服务
     * @param call - enabled / deviceId / nuid / level / encodeType / osver / appver / channel
     */
    @PluginMethod
    fun setNativeResolveConfig(call: PluginCall) {
        val config = NativeResolveConfig.fromJson(call.data)
        SplayerPlayerBridge.nativeResolveConfig = config
        SplayerPlayerBridge.service?.onNativeResolveConfigUpdated(config)
        call.resolve()
    }

    /**
     * 同步原生心动模式后台续推配置
     *
     * 只写入桥接单例并在服务存活时通知，不主动绑定前台服务
     * @param call - heartMode / wantMore / playlistId / type / count / startMusicId / excludedTrackIds
     */
    @PluginMethod
    fun setNativeHeartModeConfig(call: PluginCall) {
        val config = NativeHeartModeConfig.fromJson(call.data)
        SplayerPlayerBridge.nativeHeartModeConfig = config
        SplayerPlayerBridge.service?.onNativeHeartModeConfigUpdated(config)
        call.resolve()
    }

    /**
     * 读取原生后台追加且尚未确认的曲目增量
     *
     * 不绑定播放服务，回前台或 WebView 重建后可直接重放待同步 delta
     * @param call - 无参数
     */
    @PluginMethod
    fun nativeAppendedTracks(call: PluginCall) {
        val snapshot = SplayerPlayerBridge.nativeQueueDeltaStore.snapshot()
        val tracks = JSArray()
        for (delta in snapshot.tracks) {
            tracks.put(delta.toBridgeJson())
        }
        val payload = JSObject()
        payload.put("revision", snapshot.revision)
        payload.put("pendingCount", snapshot.tracks.size)
        payload.put("tracks", tracks)
        call.resolve(payload)
    }

    /**
     * 确认渲染层已完成队列落地的原生追加增量，重复确认幂等
     * @param call - revision 为已落地的最高版本，可选 mediaIds 精确确认
     */
    @PluginMethod
    fun ackNativeQueueDelta(call: PluginCall) {
        val revision = call.getDouble("revision")?.toLong() ?: 0L
        val array = call.getArray("mediaIds")
        val mediaIds = ArrayList<String>()
        if (array != null) {
            val limit = minOf(array.length(), MAX_NATIVE_HEART_TRACK_IDS)
            for (index in 0 until limit) {
                val mediaId = array.optString(index, "").trim()
                if (mediaId.isNotEmpty()) mediaIds.add(mediaId)
            }
        }
        val store = SplayerPlayerBridge.nativeQueueDeltaStore
        val acked = store.ack(revision = revision, mediaIds = mediaIds)
        val payload = JSObject()
        payload.put("acked", acked)
        payload.put("revision", store.revision())
        payload.put("pendingCount", store.pendingCount())
        call.resolve(payload)
    }

    /**
     * 同步内存内置插件脚本与设置快照，供后台 QuickJS 沙箱按需懒加载
     *
     * 只写入桥接单例并在服务存活时失效旧缓存，不主动绑定前台服务
     * @param call - plugins 数组，每项含 pluginId / source / fileName / apiLevel / userSettings / scriptInfo / networkAllowed
     */
    @PluginMethod
    fun setNativePluginScripts(call: PluginCall) {
        SplayerPlayerBridge.nativePluginSpecs = NativePluginLoader.parseBridgePluginSpecs(call.data)
        SplayerPlayerBridge.service?.onNativePluginSpecsUpdated()
        call.resolve()
    }

    /**
     * 渲染层已接管播放错误时取消原生兜底跳下一首倒计时
     *
     * 只在播放服务已存在时转发，不主动绑定服务，避免应用启动阶段为一次确认拉起前台通知
     * @param call - token 为渲染层确认已接管的曲目令牌，缺省按空串处理
     */
    @PluginMethod
    fun acknowledgeError(call: PluginCall) {
        val token = call.getString("token").orEmpty()
        SplayerPlayerBridge.service?.acknowledgeError(token)
        call.resolve()
    }

    /**
     * 按调用参数构造媒体元数据
     *
     * 曲目 id 与来源写进 extras：通知栏收藏要能在渲染层不在场时定位曲目，
     * 而媒体项的 mediaId 是载入批次令牌，不能拿来当曲目 id
     * @param source - 带 title/artist/album/duration/coverPath/coverUrl/trackId/source 的调用或窗口项
     * @returns 媒体元数据
     */
    private fun buildMetadata(source: JSONObject): MediaMetadata {
        val duration = source.optDouble("duration", 0.0)
        val builder = MediaMetadata.Builder()
            .setTitle(source.optNonEmptyString("title"))
            .setArtist(source.optNonEmptyString("artist"))
            .setAlbumTitle(source.optNonEmptyString("album"))
            .setDurationMs(if (duration > 0) duration.toLong() else null)
            .setIsBrowsable(false)
            .setIsPlayable(true)
        val extras = Bundle()
        source.optNonEmptyString("trackId")?.let { trackId ->
            extras.putString(SplayerPlaybackService.EXTRA_TRACK_ID, trackId)
        }
        source.optNonEmptyString("source")?.let { trackSource ->
            extras.putString(SplayerPlaybackService.EXTRA_SOURCE, trackSource)
        }
        source.optNonEmptyString("lyricKey")?.let { lyricKey ->
            extras.putString(SplayerPlaybackService.EXTRA_ITEM_KEY, lyricKey)
        }
        source.optInt("queueIndex", -1).takeIf { it >= 0 }?.let { queueIndex ->
            extras.putInt(SplayerPlaybackService.EXTRA_QUEUE_INDEX, queueIndex)
        }
        source.optLong("likedRevision", 0L).let { revision ->
            extras.putLong(SplayerPlaybackService.EXTRA_LIKED_REVISION, revision)
        }
        if (!extras.isEmpty) builder.setExtras(extras)
        // 本地曲目用抽好的封面文件；在线曲目的封面是 Capacitor 的本地缓存地址或远程地址
        val coverPath = source.optNonEmptyString("coverPath")
        val coverUrl = source.optNonEmptyString("coverUrl")
        val artwork = when {
            coverPath != null -> Uri.fromFile(File(coverPath))
            coverUrl == null -> null
            coverUrl.startsWith("http") -> Uri.parse(coverUrl)
            else -> resolveCompatUri(coverUrl)
        }
        Log.i("MediaNtfArtwork", "artwork=$artwork coverPath=$coverPath coverUrl=$coverUrl")
        if (artwork != null) runCatching { builder.setArtworkUri(artwork) }
        return builder.build()
    }

    /**
     * 更新通知栏歌词
     *
     * 渲染层按行推送，原生侧只比较文本并合并刷新，换行时只替换会话的元数据替身，
     * 真播放器的媒体项与播放位置都不动，因此不会打断音频或让进度回退
     * @param call - line 为当前歌词行，next 为下一条歌词，asTitle 表示歌词当标题，可都为空串
     */
    @PluginMethod
    fun setNotificationLyric(call: PluginCall) {
        val line = call.getString("line").orEmpty()
        val next = call.getString("next").orEmpty()
        val asTitle = call.getBoolean("asTitle", false) == true
        withService(call) { service ->
            service.updateNotificationLyric(line, next, asTitle)
            call.resolve()
        }
    }

    /**
     * 更新某个播放项的歌词时间轴
     *
     * 渲染层活跃时把当前曲与预置窗口内各曲的完整时间轴交过来，原生按播放项身份切换，
     * 后台与页面冻结期间的歌词推进不再依赖 WebView
     * @param call - itemKey 为播放项身份，lines 为
     *   [{startTime,endTime,text,translatedText,isBackground}]，offsetMs 为歌词偏移，
     *   asTitle 为通知栏歌词开关，showTranslation 为是否优先显示翻译，
     *   source/version/preferenceVersion/preferenceOnly 为版本合并与偏好同步字段
     */
    @PluginMethod
    fun setNotificationLyricTimeline(call: PluginCall) {
        val itemKey = call.getString("itemKey").orEmpty()
        val asTitle = call.getBoolean("asTitle", false) == true
        val showTranslation = call.getBoolean("showTranslation", false) == true
        val offsetMs = (call.getDouble("offsetMs") ?: 0.0).toLong()
        val source = call.getString("source").orEmpty().ifBlank { LYRIC_TIMELINE_SOURCE_RENDERER }
        val version = (call.getDouble("version") ?: 0.0).toLong().coerceAtLeast(0L)
        val preferenceVersion =
            (call.getDouble("preferenceVersion") ?: 0.0).toLong().coerceAtLeast(0L)
        val preferenceOnly = call.getBoolean("preferenceOnly", false) == true
        val array = call.getArray("lines") ?: JSArray()
        val marks = ArrayList<NotificationLyricMark>(array.length())
        for (index in 0 until array.length()) {
            val raw = array.optJSONObject(index) ?: continue
            val text = raw.optString("text", "")
            marks.add(
                NotificationLyricMark(
                    startTime = raw.optDouble("startTime", 0.0).toLong(),
                    endTime = raw.optDouble("endTime", 0.0).toLong(),
                    text = text,
                    isBackground = raw.optBoolean("isBackground", false) ||
                        raw.optBoolean("isBG", false),
                    translatedText = raw.optString("translatedText", text),
                ),
            )
        }
        withService(call) { service ->
            service.updateNotificationLyricTimeline(
                itemKey,
                marks,
                offsetMs,
                asTitle,
                showTranslation,
                source = source,
                version = version,
                preferenceVersion = preferenceVersion,
                preferenceOnly = preferenceOnly,
            )
            call.resolve()
        }
    }

    /**
     * 提取内嵌元数据与封面
     *
     * 只为本地文件调用：远程地址需要整段探测，代价过高，交给流媒体分区处理
     */
    @PluginMethod
    fun extractMetadata(call: PluginCall) {
        val url = call.getString("url")
        if (url.isNullOrBlank()) {
            call.reject("缺少音源地址")
            return
        }
        val headers = readHeaders(call.getData())
        Thread {
            val payload = runCatching { readMetadata(url, headers) }.getOrElse { error ->
                mainHandler.post { call.reject(error.message ?: "元数据提取失败") }
                return@Thread
            }
            mainHandler.post { call.resolve(payload) }
        }.start()
    }

    /**
     * 等待服务就绪后执行命令
     * @param call - 当前调用，服务未启动时先绑定
     * @param block - 服务就绪后执行的操作
     */
    private fun withService(call: PluginCall, block: (SplayerPlaybackService) -> Unit) {
        val service = SplayerPlayerBridge.service
        if (service != null) {
            mainHandler.post { block(service) }
            return
        }
        pending.addLast(PendingCommand(call, block))
        if (!ensureBound()) {
            failPending("播放服务不可用")
            return
        }
        mainHandler.removeCallbacks(bindWatchdog)
        mainHandler.postDelayed(bindWatchdog, SERVICE_BIND_TIMEOUT_MS)
    }

    /** 绑定迟迟不回调时兜底，防止渲染层 Promise 悬空 */
    private val bindWatchdog = Runnable {
        if (SplayerPlayerBridge.service == null) {
            bound.set(false)
            failPending("播放服务绑定超时")
        }
    }

    /**
     * 首次播放时申请通知权限
     *
     * Android 13 起没有 POST_NOTIFICATIONS 时媒体通知会被静默丢弃，歌曲照常播但没有通知栏控制，
     * 所以放在第一次播放前请求，且整个进程只弹一次
     */
    private fun ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (notificationPermissionAsked) return
        val host = activity ?: return
        val granted = host.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        if (granted) return
        notificationPermissionAsked = true
        runCatching {
            host.requestPermissions(
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                REQUEST_POST_NOTIFICATIONS,
            )
        }
    }

    /**
     * 绑定播放服务，重复调用无副作用
     *
     * Media3 的 MediaSessionService 只对带 SERVICE_INTERFACE action 的 intent 返回 binder
     * @returns 绑定成功或已在绑定中时为 true
     */
    private fun ensureBound(): Boolean {
        if (!bound.compareAndSet(false, true)) return true
        val intent = Intent(context, SplayerPlaybackService::class.java)
            .setAction(MediaSessionService.SERVICE_INTERFACE)
        val ok = runCatching {
            context.bindService(intent, connection, Context.BIND_AUTO_CREATE)
        }.getOrDefault(false)
        if (!ok) {
            bound.set(false)
        }
        return ok
    }

    /** 服务就绪后按顺序执行排队命令 */
    private fun flushPending() {
        val service = SplayerPlayerBridge.service ?: return
        mainHandler.removeCallbacks(bindWatchdog)
        val queued = pending.toList()
        pending.clear()
        mainHandler.post {
            queued.forEach { command -> runCatching { command.block(service) } }
        }
    }

    /**
     * 以失败结束所有排队命令
     * @param message - 回传给渲染层的错误文本     */
    private fun failPending(message: String) {
        mainHandler.removeCallbacks(bindWatchdog)
        val queued = pending.toList()
        pending.clear()
        mainHandler.post {
            queued.forEach { command -> command.call.reject(message) }
        }
    }

    /**
     * 读取鉴权头
     * @param source - 带 headers 字段的调用或窗口项
     * @returns 请求头键值对，缺省为空表     */
    private fun readHeaders(source: JSONObject): Map<String, String> {
        val raw = source.optJSONObject("headers") ?: return emptyMap()
        val result = LinkedHashMap<String, String>()
        val keys = raw.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (!raw.has(key)) continue
            raw.optNonEmptyString(key)?.let { value -> result[key] = value }
        }
        return result
    }

    /**
     * 读取频段增益
     * @param call - 当前调用
     * @returns 最多十段的增益，单位 dB
     */
    private fun readBands(call: PluginCall): FloatArray {
        val array = call.getArray("bands") ?: return FloatArray(0)
        val count = min(array.length(), AudioTuningPolicy.MAX_BANDS)
        val bands = FloatArray(count)
        for (index in 0 until count) {
            bands[index] = array.optDouble(index, 0.0).toFloat()
        }
        return bands
    }

    /**
     * 空闲状态快照，服务尚未启动时使用
     * @returns 与 `NativePlayerStatus` 对应的对象
     */
    private fun idleStatus(): JSObject {
        val payload = JSObject()
        payload.put("state", "idle")
        payload.put("position", 0L)
        payload.put("duration", 0L)
        payload.put("volume", 1.0)
        payload.put("token", "")
        payload.put("playbackSpeed", 1.0)
        payload.put("effectivePitch", 1.0)
        payload.put("pitchSemitones", 0)
        payload.put("pitchSync", true)
        payload.put("equalizerRequested", false)
        payload.put("equalizerActive", false)
        payload.put("equalizerBands", JSArray())
        payload.put("equalizerPreamp", 0.0)
        return payload
    }

    /**
     * 读取内嵌元数据与封面
     * @param url - 本地音源地址
     * @param headers - 远程地址的鉴权头，本地文件忽略
     * @returns 与 `NativeTrackMeta` 对应的对象     */
    private fun readMetadata(url: String, headers: Map<String, String>): JSObject {
        val retriever = MediaMetadataRetriever()
        try {
            val uri = resolveCompatUri(url)
            val scheme = uri.scheme
            if (scheme == null || scheme == "file") {
                retriever.setDataSource(uri.path ?: url)
            } else if (scheme == "http" || scheme == "https") {
                retriever.setDataSource(url, headers)
            } else {
                retriever.setDataSource(context, uri)
            }

            val payload = JSObject()
            payload.put("title", readText(retriever, MediaMetadataRetriever.METADATA_KEY_TITLE))
            payload.put("artist", readText(retriever, MediaMetadataRetriever.METADATA_KEY_ARTIST))
            payload.put("album", readText(retriever, MediaMetadataRetriever.METADATA_KEY_ALBUM))
            payload.put("lyrics", EmbeddedLyrics.extract(context, uri))
            payload.put("duration", durationOf(retriever))
            payload.put("bitrate", readNumber(retriever, MediaMetadataRetriever.METADATA_KEY_BITRATE))
            payload.put("sampleRate", sampleRateOf(retriever))
            payload.put("bitDepth", bitDepthOf(retriever))
            payload.put("coverPath", writeCover(url, retriever.embeddedPicture))
            return payload
        } finally {
            retriever.release()
        }
    }

    /**
     * 读取一项文本元数据
     * @param retriever - 元数据读取器
     * @param key - 元数据键
     * @returns 元数据文本，缺失时为空串
     */
    private fun readText(retriever: MediaMetadataRetriever, key: Int): String =
        retriever.extractMetadata(key) ?: ""

    /**
     * 读取一项数值元数据
     * @param retriever - 元数据读取器
     * @param key - 元数据键
     * @returns 数值，缺失或非法时为 0
     */
    private fun readNumber(retriever: MediaMetadataRetriever, key: Int): Long =
        readText(retriever, key).toLongOrNull() ?: 0L

    /**
     * 读取时长
     * @param retriever - 元数据读取器
     * @returns 毫秒时长，读不到时为 0
     */
    private fun durationOf(retriever: MediaMetadataRetriever): Long =
        readNumber(retriever, MediaMetadataRetriever.METADATA_KEY_DURATION)

    /**
     * 读取采样率，Android 12 以下拿不到，用零表示未知
     * @param retriever - 元数据读取器
     * @returns 采样率，未知时为 0
     */
    private fun sampleRateOf(retriever: MediaMetadataRetriever): Long {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return 0L
        val raw = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_SAMPLERATE) ?: return 0L
        return raw.toLongOrNull() ?: 0L
    }

    /**
     * 读取位深，Android 12 以下拿不到，用零表示未知
     * @param retriever - 元数据读取器
     * @returns 位深，未知时为 0
     */
    private fun bitDepthOf(retriever: MediaMetadataRetriever): Long {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return 0L
        val raw = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_BITS_PER_SAMPLE) ?: return 0L
        return raw.toLongOrNull() ?: 0L
    }

    /**
     * 把内嵌封面写入缓存目录
     * @param source - 音源地址，作为摘要输入
     * @param picture - 内嵌图片字节
     * @returns 封面文件绝对路径，没有内嵌图片时为 null
     */
    private fun writeCover(source: String, picture: ByteArray?): String? {
        return coverStore.write(source, picture)
    }
}

/**
 * 解析 WebView 侧传入的地址
 *
 * Capacitor 把本地文件包装成 `https://localhost/_capacitor_file_/...`，
 * 播放器与通知封面都无法经本地服务访问，需要还原成 file 或 content 协议。
 * 服务与插件都要用，故放在文件末尾
 * @param raw - 渲染层传入的地址
 * @returns 原生可直接打开的 Uri
 */
internal fun resolveCompatUri(raw: String): Uri {
    val trimmed = raw.trim()
    extractCapacitorLocalFilePath(trimmed)?.let { localPath ->
        return Uri.fromFile(File(localPath))
    }
    // Capacitor 只把 content:/ 换成前缀，剩下的 /authority/path 原样保留，
    // 所以还原时必须补回一个斜杠并保留百分号编码：多补斜杠会丢掉 authority，
    // 解码会把 SAF 文档 ID 里的 %3A 和 %2F 变成 : 与 /，两种情况都会打不开文件
    extractCapacitorLocalContentUri(trimmed)?.let { contentUri ->
        return Uri.parse(contentUri)
    }
    return when {
        trimmed.startsWith("http", ignoreCase = true) ||
            trimmed.startsWith("file:", ignoreCase = true) ||
            trimmed.startsWith("content:", ignoreCase = true) -> Uri.parse(trimmed)

        File(trimmed).isAbsolute -> Uri.fromFile(File(trimmed))
        else -> Uri.parse(trimmed)
    }
}

/**
 * 应用未运行时在原生侧记下的收藏变更
 *
 * 收藏的权威数据在渲染层，应用被划掉或冻结时它拿不到写入机会，这里把点击按幂等意图落盘；
 * 渲染层恢复后按 requestId 幂等重放，确认后再清除，拒绝则回滚通知栏显示
 */
internal object NativeLikeStore {
    private const val PREFS_NAME = "splayer_likes"
    private const val STATE_KEY = "favorite-state-v2"
    private val lock = Any()

    /**
     * 在锁内读取快照
     * @param context - 应用上下文
     * @returns 当前快照
     */
    private fun read(context: Context): FavoriteSnapshot =
        decodeFavoriteSnapshot(
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(STATE_KEY, null),
        )

    /**
     * 同步落盘快照，进程随后被杀也不丢
     * @param context - 应用上下文
     * @param snapshot - 新快照
     */
    private fun write(context: Context, snapshot: FavoriteSnapshot) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit().putString(STATE_KEY, encodeFavoriteSnapshot(snapshot)).commit()
    }

    /**
     * 合并渲染层推送的收藏状态
     * @param context - 应用上下文
     * @param trackId - 曲目 id
     * @param source - 曲目来源
     * @param liked - 渲染层状态
     * @param revision - 渲染层版本号
     * @returns 通知栏实际应显示的状态
     */
    fun sync(context: Context, trackId: String, source: String, liked: Boolean, revision: Long): Boolean =
        synchronized(lock) {
            val snapshot = read(context)
            val next = syncFavoriteSnapshot(snapshot, trackId, source, liked, revision)
            if (next != snapshot) write(context, next)
            next.liked
        }

    /**
     * 没有渲染层推送时读取某曲应显示的状态
     * @param context - 应用上下文
     * @param trackId - 曲目 id
     * @param source - 曲目来源
     * @param fallback - 没有记录时的默认值
     * @returns 显示状态
     */
    fun displayed(context: Context, trackId: String, source: String, fallback: Boolean): Boolean =
        synchronized(lock) {
            val snapshot = read(context)
            snapshot.pending.lastOrNull { it.trackId == trackId && it.source == source }?.liked
                ?: if (snapshot.trackId == trackId && snapshot.source == source) snapshot.liked else fallback
        }

    /**
     * 记录一次通知栏点击
     * @param context - 应用上下文
     * @param trackId - 曲目 id
     * @param source - 曲目来源
     * @param fallbackLiked - 当前显示值
     * @param requestId - 幂等标识
     * @returns 新意图，无法记录时为 null
     */
    fun toggle(
        context: Context,
        trackId: String,
        source: String,
        fallbackLiked: Boolean,
        requestId: String,
    ): FavoriteChange? = synchronized(lock) {
        val snapshot = read(context)
        val (next, change) = toggleFavoriteSnapshot(snapshot, trackId, source, fallbackLiked, requestId) ?: return null
        write(context, next)
        change
    }

    /**
     * 读取尚未确认的意图，不清空，渲染层失联后可再次重放
     * @param context - 应用上下文
     * @returns 待处理意图列表
     */
    fun drain(context: Context): List<FavoriteChange> = synchronized(lock) { read(context).pending }

    /**
     * 渲染层确认执行后移除意图
     * @param context - 应用上下文
     * @param requestIds - 已执行的意图 id
     */
    fun acknowledge(context: Context, requestIds: Collection<String>) {
        synchronized(lock) {
            val snapshot = read(context)
            val next = acknowledgeFavoriteSnapshot(snapshot, requestIds)
            if (next != snapshot) write(context, next)
        }
    }

    /**
     * 渲染层拒绝执行后回滚显示状态
     * @param context - 应用上下文
     * @param requestIds - 拒绝的意图 id
     * @param actualLiked - 真实收藏状态
     * @returns 当前曲目被回滚后的显示值，未受影响时为 null
     */
    fun reject(context: Context, requestIds: Collection<String>, actualLiked: Boolean): Boolean? =
        synchronized(lock) {
            val snapshot = read(context)
            val (next, affected) = rejectFavoriteSnapshot(snapshot, requestIds, actualLiked)
            if (next != snapshot) write(context, next)
            affected
        }

    /**
     * 返回原生当前是否还持有后台点击的待确认终态
     * @param context - 应用上下文
     * @returns 有未确认意图时为 true
     */
    fun hasPending(context: Context): Boolean = synchronized(lock) { read(context).pending.isNotEmpty() }
}

/**
 * 通知栏歌词派生后的标题与副标题
 * @property title - 通知栏标题
 * @property artist - 通知栏副标题（歌手行）
 */
internal data class NotificationLyricTexts(val title: String, val artist: String)

/**
 * 按歌词展示模式派生通知栏标题与副标题
 *
 * 只有开启通知栏歌词时才把歌词提到标题、歌曲信息挪到副标题；关闭或没有歌词时返回 null
 * @param title - 曲目名称
 * @param artist - 曲目歌手
 * @param lyric - 当前要展示的歌词
 * @param asTitle - 通知栏歌词开关
 * @returns 派生后的文字，关闭或没有歌词时返回 null 表示沿用原元数据
 */
internal fun resolveNotificationLyricTexts(
    title: String,
    artist: String,
    lyric: String,
    asTitle: Boolean,
): NotificationLyricTexts? {
    if (!asTitle || lyric.isEmpty()) return null
    return NotificationLyricTexts(
        title = lyric,
        artist = listOf(title, artist).filter { it.isNotEmpty() }.joinToString(" · "),
    )
}

/**
 * 通知栏歌词时间轴上的一行
 * @property startTime - 行开始时间，毫秒
 * @property endTime - 行结束时间，毫秒
 * @property text - 通知栏展示文本，已按渲染层规则拼接、截断
 * @property isBackground - 是否为背景歌词行
 * @property translatedText - 优先显示翻译时的文本，无译文时回退原文
 */
data class NotificationLyricMark(
    val startTime: Long,
    val endTime: Long,
    val text: String,
    val isBackground: Boolean,
    val translatedText: String = text,
)

/**
 * 某个播放项的歌词时间轴与偏移
 * @property marks - 按时间升序的歌词行
 * @property offsetMs - 歌词偏移，与播放位置相加后再取行
 * @property showTranslation - 是否优先展示翻译歌词
 * @property source - 时间轴来源（renderer / native）
 * @property version - 时间轴版本
 * @property preferenceVersion - 解析偏好版本
 */
data class NotificationLyricTimeline(
    val marks: List<NotificationLyricMark>,
    val offsetMs: Long,
    val showTranslation: Boolean = false,
    val source: String = "renderer",
    val version: Long = 0L,
    val preferenceVersion: Long = 0L,
)

/**
 * 某一时刻通知栏展示的当前行与下一行
 * @property line - 当前行文本
 * @property next - 下一行文本
 */
internal data class NotificationLyricLines(val line: String, val next: String)

/**
 * 裁剪已播项后重算最近一次观察到的当前媒体项下标
 *
 * `prunePlayedItems` 从队列头部移除 `prunedCount` 项，当前项随之左移同样格数；
 * 同步更新观测下标后，后续若开启单曲循环不会把下标差误判成跨项回绕
 * @param previousIndex - 裁剪前的观测下标，未知为 -1
 * @param prunedCount - 从队头移除的已播项数量
 * @returns 裁剪后的新观测下标
 */
internal fun observedIndexAfterPrune(previousIndex: Int, prunedCount: Int): Int {
    if (previousIndex < 0 || prunedCount <= 0) return previousIndex
    return max(0, previousIndex - prunedCount)
}

/**
 * 判断 REPEAT 切换是否跨了具体媒体项
 *
 * 单曲循环与队尾回绕都会被 Media3 报成 REPEAT，重复曲目又共享歌词身份与媒体项 id；
 * 只有切换前后队列下标不同才说明换了媒体项，需要让渲染层按自动前进复位进度
 * @param reason - onMediaItemTransition 回传的切换原因
 * @param previousItemIndex - 切换前记录的当前媒体项下标，未知为 -1
 * @param currentItemIndex - 切换后的当前媒体项下标
 * @returns 是跨媒体项的回绕时为 true
 */
internal fun isRepeatWrap(reason: Int, previousItemIndex: Int, currentItemIndex: Int): Boolean =
    reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT &&
        previousItemIndex >= 0 &&
        previousItemIndex != currentItemIndex

/**
 * 二分找最后一条已开始的歌词
 * @param marks - 按 startTime 升序的歌词行
 * @param time - 已叠加偏移的播放位置
 * @returns 行下标，全部未开始时为 -1
 */
internal fun pickLatestStartedIndex(marks: List<NotificationLyricMark>, time: Long): Int {
    var low = 0
    var high = marks.size - 1
    var result = -1
    while (low <= high) {
        val mid = (low + high) ushr 1
        if (marks[mid].startTime <= time) {
            result = mid
            low = mid + 1
        } else {
            high = mid - 1
        }
    }
    return result
}

/**
 * 复刻 lyric-kit findLyricIndex 的无 prev 分支
 *
 * 已开始的最后一行仍在 endTime 内就用它；越过 endTime 但下一行还没开始时保持原行；
 * 再往后回退到最近的非背景行，找不到为 -1
 * @param marks - 歌词行
 * @param time - 已叠加偏移的播放位置
 * @returns 当前行下标，无匹配为 -1
 */
internal fun findNotificationLyricIndex(marks: List<NotificationLyricMark>, time: Long): Int {
    if (marks.isEmpty()) return -1
    val result = pickLatestStartedIndex(marks, time)
    if (result >= 0) {
        if (time < marks[result].endTime) return result
        val next = marks.getOrNull(result + 1)
        if (next == null || time < next.startTime) return result
    }
    for (index in result downTo 0) {
        if (!marks[index].isBackground) return index
    }
    return -1
}

/**
 * 按时间轴与偏移计算通知栏当前行与下一行
 * @param timeline - 歌词时间轴
 * @param positionMs - 播放器当前位置
 * @returns 当前行与下一行；首句前当前行为空、下一行占位第一句
 */
internal fun notificationLyricLinesAt(
    timeline: NotificationLyricTimeline,
    positionMs: Long,
): NotificationLyricLines {
    val marks = timeline.marks
    if (marks.isEmpty()) return NotificationLyricLines("", "")
    val index = findNotificationLyricIndex(marks, positionMs + timeline.offsetMs)
    if (index < 0) return NotificationLyricLines("", notificationLyricText(marks[0], timeline))
    return NotificationLyricLines(
        notificationLyricText(marks[index], timeline),
        marks.getOrNull(index + 1)?.let { notificationLyricText(it, timeline) }.orEmpty(),
    )
}

/**
 * 按歌词显示模式取一行通知栏文本
 * @param mark - 歌词行
 * @param timeline - 该行所属时间轴，携带翻译显示开关
 * @returns 开启翻译时使用译文并回退原文，否则保持原行为
 */
internal fun notificationLyricText(
    mark: NotificationLyricMark,
    timeline: NotificationLyricTimeline,
): String =
    if (timeline.showTranslation) mark.translatedText.ifEmpty { mark.text } else mark.text
