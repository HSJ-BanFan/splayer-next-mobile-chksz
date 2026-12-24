package com.splayer.next.overlay

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.hardware.input.InputManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.util.TypedValue
import android.view.Choreographer
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import com.splayer.next.R
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * 浮窗窗口透明度策略
 *
 * Android 12 起系统按悬浮窗的窗口透明度判断是否拦截跨应用穿透，锁定态必须把窗口自身压到
 * 系统阈值以内，再尽量用内容透明度补偿亮度，避免把用户设置的歌词不透明度一并抹掉
 */
internal object OverlayWindowOpacityPolicy {
    /** Android 12 默认遮挡透明度上限，系统读取失败时仍保证锁定态可穿透 */
    const val SAFE_WINDOW_ALPHA = 0.8f

    /**
     * 计算锁定态窗口透明度
     * @param maximumObscuringOpacityForTouch - 系统允许的最大遮挡透明度，为空或非有限值时使用安全回退
     * @returns 不超过系统阈值的窗口透明度
     */
    fun lockedWindowAlpha(maximumObscuringOpacityForTouch: Float?): Float =
        if (maximumObscuringOpacityForTouch != null && maximumObscuringOpacityForTouch.isFinite()) {
            maximumObscuringOpacityForTouch.coerceIn(0f, 1f)
        } else {
            SAFE_WINDOW_ALPHA
        }

    /**
     * 按窗口透明度补偿内容透明度
     *
     * 最终像素透明度是窗口透明度与视图透明度的乘积，反算视图透明度可让窗口上限以内的
     * 用户不透明度保持原亮度；超过窗口上限的部分无法继续补偿，封顶为 1
     * @param desiredAlpha - 解锁态期望看到的内容透明度
     * @param windowAlpha - 当前窗口透明度
     * @returns 视图应使用的透明度
     */
    fun contentAlpha(desiredAlpha: Float, windowAlpha: Float): Float {
        val window = if (windowAlpha.isFinite()) windowAlpha.coerceIn(0f, 1f) else 0f
        if (window <= 0f || !desiredAlpha.isFinite()) return 0f
        return (desiredAlpha.coerceIn(0f, 1f) / window).coerceIn(0f, 1f)
    }
}

/** 浮窗单行歌词，时间单位毫秒 */
data class OverlayLine(
    /** 起始时间 */
    val startTime: Long,
    /** 结束时间，未知为 0 */
    val endTime: Long,
    /** 歌词原文 */
    val text: String,
    /** 翻译文本，无翻译为空串 */
    val translation: String,
)

/**
 * 浮窗样式
 *
 * 字段与渲染层 `settings.system.desktopLyric` 一一对应，原生侧不做任何默认值推断，
 * 每次渲染层变更都整份下发，避免两侧状态不一致
 */
data class OverlayStyle(
    /** 字号，单位 sp */
    val fontSize: Float = 24f,
    /** 字重，600 及以上视为加粗 */
    val fontWeight: Int = 600,
    /** 已播放文字颜色 */
    val playedColor: String = "rgb(254, 121, 113)",
    /** 未播放文字颜色 */
    val unplayedColor: String = "rgb(255, 255, 255)",
    /** 描边颜色，全透明表示关闭描边 */
    val strokeColor: String = "rgba(0, 0, 0, 0.5)",
    /** 是否绘制文字背景遮罩 */
    val backgroundMask: Boolean = false,
    /** 遮罩颜色与透明度 */
    val backgroundMaskColor: String = "rgba(0, 0, 0, 0.3)",
    /** 是否同时显示下一行 */
    val doubleLine: Boolean = true,
    /** 是否显示翻译 */
    val showTranslation: Boolean = true,
    /** 对齐方式，取值 left / center / right */
    val align: String = "center",
    /** 整体不透明度 0-1 */
    val opacity: Float = 1f,
    /** 是否按行内进度逐字高亮 */
    val wordByWord: Boolean = true,
    /** 切句是否做过渡动画，关闭时直接跳变 */
    val animation: Boolean = true,
    /** 是否锁定，锁定时整窗不可触摸、位置固定、控制条收起，只能在 App 内的开关解锁 */
    val locked: Boolean = false,
    /** 控制条锁定按钮文案 */
    val labelLock: String = "锁",
    /** 控制条关闭按钮文案 */
    val labelClose: String = "关",
    /** 是否竖排显示歌词 */
    val vertical: Boolean = false,
    /** 控制条排列方向按钮文案 */
    val labelOrientation: String = "方向",
    /** 锁定后胶囊提示文案，提示用户回到 App 内解锁 */
    val labelLocked: String = "",
    /** 横排最大宽度，单位 dp，0 表示不限制 */
    val maxWidth: Int = 0,
    /** 竖排最大高度，单位 dp，0 表示不限制 */
    val maxHeight: Int = 0,
)

/**
 * 浮窗逐字推进的帧统计
 *
 * 用来量化「4Hz 整行重排」与「按帧推进、只在像素进度变化时重绘」两种做法的差异
 */
data class OverlayPerfStats(
    /** 累计帧数 */
    val frames: Int,
    /** 帧间隔超过一个 vsync 加抖动余量的帧数，即掉帧数 */
    val jankFrames: Int,
    /** 真正触发高亮重绘的次数 */
    val textUpdates: Int,
    /** 歌词行切换次数 */
    val lineUpdates: Int,
)

/**
 * 桌面歌词浮窗
 *
 * 用 `TYPE_APPLICATION_OVERLAY` 把一小块文字贴在屏幕最上层，窗口尺寸是歌词外框加一圈命中余量，
 * 因此除浮窗区域外不会拦截其它应用的点击
 *
 * 锁定态给整窗加上 `FLAG_NOT_TOUCHABLE`，落在歌词上的触摸全部落到下层应用，位置固定不动，
 * 控制条收起，歌词照常逐字滚动。代价是浮窗自己再也收不到任何触摸，解锁只能回到 App 的
 * 「锁定窗口」开关关掉；浮窗在 `lockOverlay()` 里加锁的同时弹一次独立提示窗，告诉用户
 * 去哪里解锁。控制条因此只保留加锁图标，浮窗自身没有任何解锁入口
 *
 * 没有「既不穿透又不吞点击」的中间态：`FLAG_NOT_TOUCHABLE` 是整窗开关，加上它连长按都收
 * 不到；而同一块像素上做到「长按拦截、短按穿透下层」需要把触摸重新注入下层应用，公开 API
 * 里没有这条路（`INJECT_EVENTS` 是系统签名权限，`LayoutParams` 的可触摸区域也不在 SDK 内），
 * 所以只能在「锁定时吃掉触摸」和「锁定时完全穿透」之间二选一，这里选后者
 */
class LyricOverlayView(
    private val appContext: Context,
    private val onLockToggled: (Boolean) -> Unit,
    private val onCloseTapped: () -> Unit,
    private val onOrientationToggled: (Boolean) -> Unit,
) : FrameLayout(appContext) {
    /** 控制条按钮尺寸，单位 dp */
    private val ICON_BUTTON_DP = 36

    /** 控制条图标之间的间隙，单位 dp；间距太小会让三个圆挤成一团，也不好点 */
    private val ICON_GAP_DP = 10f

    /** 控制条占用的高度，用于给歌词内容让位 */
    private val CONTROLS_ROW_DP = 46f

    /**
     * 歌词外框四周的命中余量，单位 dp
     *
     * 窗口是 wrap_content，字形外框就是窗口边框，手指中心稍偏一点就落到窗口外，事件直接交给
     * 下层应用，看起来就是「触摸穿透」；留一圈余量让看得见的歌词区域整体都归浮窗自己
     */
    private val HIT_SLOP_DP = 10f

    /** 命中余量对应的像素值，构造时算一次 */
    private val hitSlopPx: Int = dp(HIT_SLOP_DP).toInt()

    /** 同步控制条图标与无障碍文案，锁定态控制条始终收起，因此加锁图标只会有一种形态 */
    private fun syncControlIcons() {
        ivLock.setImageResource(R.drawable.ic_overlay_lock)
        ivLock.contentDescription = style.labelLock
        ivClose.setImageResource(R.drawable.ic_overlay_close)
        ivClose.contentDescription = style.labelClose
        ivOrientation.setImageResource(
            if (style.vertical) R.drawable.ic_overlay_horizontal else R.drawable.ic_overlay_vertical,
        )
        ivOrientation.contentDescription = style.labelOrientation
    }

    private companion object {
        /** 日志标签 */
        private const val TAG = "LyricOverlay"

        /** 浮窗位置持久化文件 */
        private const val PREFS_NAME = "splayer_lyric_overlay"

        /** 帧间隔超过该阈值记为掉帧：一个 vsync 周期再加抖动余量，避免把正常抖动算成掉帧 */
        private const val JANK_THRESHOLD_NANOS = 25_000_000L

        /** 下一行歌词压暗的比例，用未播放色再压低透明度，和当前行形成层次 */
        private const val NEXT_LINE_ALPHA = 0.55f

        /** 控制按钮图标的白色不透明度，纯白在深色背景上过亮 */
        private const val CONTROL_ICON_ALPHA = 232

        /** 控制按钮涟漪颜色，24% 白 */
        private const val CONTROL_RIPPLE_ALPHA = 61

        /** 控制按钮按下时的缩放与不透明度，给一点抓到手里的反馈 */
        private const val CONTROL_PRESS_SCALE = 0.88f

        /** 控制按钮按下时的不透明度 */
        private const val CONTROL_PRESS_ALPHA = 0.75f

        /** 控制条自动隐藏时长，留足从歌词本体移到图标上的时间 */
        private const val CONTROLS_VISIBLE_MS = 4000L

        /** 控制条淡入淡出时长，短到不打断点击又能遮住第一帧的排版抖动 */
        private const val CONTROL_FADE_MS = 140L

        /** 控制条淡入淡出时的纵向位移，只做视觉位移，不改窗口尺寸 */
        private const val CONTROL_FADE_DP = 4f

        /** 判定开始拖动的最小位移（dp），避免手抖误判 */
        private const val DRAG_SLOP_DP = 4f

        /** 重锚点落后插值结果超过该值才当作真的 seek，否则保持旧锚继续外插 */
        private const val ANCHOR_SEEK_TOLERANCE_MS = 800L

        /**
         * 锚点失效时长：渲染层 5Hz 重锚在后台会稀疏到分钟级甚至完全停摆，
         * 超过该时长就不再相信本地外插，改读播放服务的真实位置
         */
        private const val ANCHOR_STALE_MS = 1200L

        /** 锚点失效后的自校准间隔，读一次播放位置远比一帧绘制便宜 */
        private const val CLOCK_SYNC_MS = 500L

        /** 行内比例到这个值就视为整行点亮，避免最后一两个字卡在未播放色 */
        private const val FULL_HIGHLIGHT_RATIO = 0.99f

        /** 切句过渡时长，与桌面版 --dl-anim 的 0.4s 对齐 */
        private const val LINE_ANIM_MS = 400L

        /** 切句缓动 cubic-bezier(0.55, 0, 0.1, 1) 的两个控制点，横轴与纵轴共用 */
        private const val LINE_EASE_X1 = 0.55f
        private const val LINE_EASE_X2 = 0.1f
        private const val LINE_EASE_Y1 = 0f
        private const val LINE_EASE_Y2 = 1f

        /** 缓动求解的二分次数，1/4096 的参数精度对 400ms 的过渡足够 */
        private const val LINE_EASE_STEPS = 12

        /** 桌面版下一行的起始缩放，对应 --dl-scale 为 isNext 时的 0.8 */
        private const val NEXT_LINE_SCALE = 0.8f

        /** 拿不到实测行距时的兜底位移，等于桌面版 --dl-y 的 1.6em */
        private const val LINE_PITCH_EM = 1.6f

        /** 双击判定窗口 */
        private const val DOUBLE_TAP_MS = 300L

        /** 暂停时整体压暗的比例，用于提示当前不是播放状态 */
        private const val PAUSE_DIM = 0.72f

        /** 偏移推进超过该像素值才打一行日志，跑马灯逐帧平移时不会刷屏 */
        private const val SCROLL_LOG_STEP_PX = 8f

        /** 无歌曲时显示的占位文案 */
        private const val DEFAULT_TITLE = "SPlayer Next"

        /** 长按加锁的时长，与系统 ViewConfiguration 的长按阈值一致 */
        private const val LOCK_LONG_PRESS_MS = 500L
    }

    private val windowManager = appContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val handler = Handler(Looper.getMainLooper())

    private val content = LinearLayout(appContext)
    /** 主行槽位，主行与切句叠层叠在同一个位置上 */
    private val stage = LineStage(appContext)
    private val tvCurrent = ProgressTextView(appContext)
    /** 译文列：竖排超长时随播放进度纵向滚动，横排仍整段换行显示 */
    private val tvTranslation = ProgressTextView(appContext)
    private val tvNext = ProgressTextView(appContext)
    /** 切句时承接旧主行的叠层视图，只在过渡期间可见，不参与测量 */
    private val ghost = ProgressTextView(appContext)
    private val controls = LinearLayout(appContext)
    private val ivLock = ImageView(appContext)
    private val ivClose = ImageView(appContext)
    private val ivOrientation = ImageView(appContext)

    /** 独立胶囊提示窗，锁定反馈不触碰歌词窗的几何与排版 */
    private val pill = OverlayPillWindow(appContext)

    private var style = OverlayStyle()
    private var lines: List<OverlayLine> = emptyList()

    /** 行起始时间索引，与 `lines` 同长，供二分查找当前行 */
    private var startTimes: LongArray = LongArray(0)

    /** 已解析的已播放颜色，避免每帧重新解析 `rgb()` 字符串 */
    private var playedColorInt = Color.WHITE

    /** 已解析的未播放颜色 */
    private var unplayedColorInt = Color.WHITE

    /** 下一行歌词使用的压暗颜色 */
    private var nextLineColorInt = Color.WHITE

    /** 累计帧数，仅用于诊断逐字推进开销 */
    private var frameCount = 0

    /** 掉帧数，帧间隔超过阈值即计数 */
    private var jankFrames = 0

    /** 行切换次数 */
    private var lineUpdates = 0

    /** 上一次帧回调的时间戳，用于算帧间隔 */
    private var lastFrameNanos = 0L

    private var title = ""
    private var artist = ""
    private var windowParams: WindowManager.LayoutParams? = null
    private var attached = false
    /** 需要在下次布局完成后校正窗口位置 */
    private var pendingClamp = false
    private var activeIndex = Int.MIN_VALUE

    /** 当前行的起始时间，行切换时更新，逐帧推进不再回头查表 */
    private var activeStart = 0L

    /** 当前行的时长，行切换时更新，无结束时间的行已在 `spanOf` 里兜底 */
    private var activeSpan = 0L

    private var anchorPosition = 0L

    /** 锚点最后一次与真实位置对齐的时刻，失效判定与自校准都看它 */
    private var anchorElapsed = SystemClock.elapsedRealtime()
    private var playing = false
    private var speed = 1f
    private var dragging = false

    /** 本次手势是否已经由长按接管，接管后位移与抬手全部忽略 */
    private var lockLongPressed = false

    /**
     * 播放位置真值来源
     *
     * 由插件接到播放服务上，渲染层停推时浮窗靠它把锚点拉回真实位置
     */
    var playbackSource: (() -> PlaybackSample?)? = null

    private var controlsVisible = false

    /** 最后一次打印过的滚动偏移，避免逐帧刷日志 */
    private var lastScrollLogged = Float.NEGATIVE_INFINITY

    /** 切句过渡的起始时刻，0 表示没有进行中的过渡 */
    private var lineAnimStart = 0L

    /** 切句过渡的位移量，主轴方向上相邻两行的间距，过渡开始时算一次 */
    private var lineAnimPitch = 0f

    /** 切句过渡是否沿 X 轴推进，竖排的主轴是 X */
    private var lineAnimAlongX = false

    /** 主行入场时的起始缩放，过渡开始时按原第二项的渲染字号算一次 */
    private var lineAnimStartScale = NEXT_LINE_SCALE

    /** 最后一次打印过的视图尺寸，尺寸没变就不重复打几何日志 */
    private var lastLoggedWidth = -1
    private var lastLoggedHeight = -1

    /** 上一次测量用的宽度上限，上限变化时强制重排，否则窗口宽度会黏在旧尺寸上 */
    private var lastWidthLimit = -1

    /** 重锚点把进度往回拉的累计次数，逐字高亮来回跳时这里会持续增长 */
    private var anchorRewinds = 0
    private var downRawX = 0f
    private var downRawY = 0f
    private var startX = 0
    private var startY = 0
    private var lastTapAt = 0L

    /** 逐帧推进回调，只在播放中排队；每帧只算一次比例，像素进度没变就不碰视图 */
    private val frameCallback = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
            frameScheduled = false
            if (!attached) return
            recordFrame(frameTimeNanos)
            tick()
            scheduleFrame()
        }
    }

    /** 下一帧是否已排队，避免重复 post 打乱帧间隔统计 */
    private var frameScheduled = false

    /** 帧调度器，首次用到时才取，避免视图构造线程没有 Looper 时直接崩 */
    private val choreographer: Choreographer by lazy { Choreographer.getInstance() }

    /** 进入拖动状态，轻微放大提示已被抓起 */
    private fun startDrag() {
        dragging = true
        content.scaleX = 1.02f
        content.scaleY = 1.02f
        hideControls()
    }

    private val hideControlsAction = Runnable { hideControls() }

    /**
     * 长按计时到点，给浮窗加锁
     *
     * 先置接管位再加锁：加锁后窗口收不到触摸，但系统可能仍补发一次抬手，手势剩余的事件如果
     * 继续参与点击，就会顺带把控制条又切一次
     */
    private val longPressAction = Runnable {
        lockLongPressed = true
        performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        Log.d(TAG, "lock long press")
        lockOverlay()
    }

    init {
        buildContent()
        applyAppearance()
        renderPlaceholder()
    }

    /** 浮窗是否已挂在窗口上 */
    val isShowing: Boolean
        get() = attached

    /**
     * 显示浮窗
     * @returns 加入窗口成功时为 true，权限被回收或系统拒绝时为 false
     */
    fun show(): Boolean {
        // 窗口可能已被系统移除（权限回收、系统清理悬浮窗），此时 attached 仍是 true，
        // 只认 attached 会让 show() 谎报成功而屏幕上什么都没有，因此再确认一次真实挂载状态
        if (attached && isAttachedToWindow) {
            // 已挂载时也要兑现“每次打开都解锁”，否则插件上报解锁而原生仍锁定，设置与窗口会脱节
            if (style.locked) applyStyle(style.copy(locked = false))
            return true
        }
        // 每次打开都从解锁状态开始，避免上次锁定后浮窗整窗不可触摸、用户以为浮窗坏了；
        // 渲染层随后会用自己的设置再推一次样式，所以由插件把解锁结果回调回去
        style = style.copy(locked = false)
        val params = buildWindowParams()
        val failure = runCatching { windowManager.addView(this, params) }.exceptionOrNull()
        if (failure != null) {
            Log.w(TAG, "addView 失败，浮窗未能加入窗口", failure)
            return false
        }
        windowParams = params
        attached = true
        applyAlpha()
        // 可触摸标志与窗口透明度只能在窗口挂上之后靠 updateViewLayout 改，这里对齐一次；
        // show() 刚强制解锁，所以新建窗口始终可触摸且完全不透明
        syncWindowState()
        resetControls()
        syncControlIcons()
        resetPerfStats()
        activeIndex = Int.MIN_VALUE
        tvCurrent.setScrollPlaying(playing)
        tvTranslation.setScrollPlaying(playing)
        tvNext.setScrollPlaying(playing)
        tick()
        startFrames()
        handler.removeCallbacks(clockSync)
        handler.postDelayed(clockSync, CLOCK_SYNC_MS)
        // 竖排或换机后窗口高度可能远大于上次保存位置时的尺寸，首次布局后把窗口收回屏幕内
        pendingClamp = true
        requestLayout()
        return true
    }

    /**
     * 按实测尺寸把窗口收回屏幕内
     *
     * 恢复位置用的是上次拖动时的坐标，窗口尺寸变化（切换竖排、系统字号变化）后同一个坐标
     * 可能把整个窗口推到屏幕外，表现为「显示成功但屏幕上没有东西」
     */
    private fun clampIntoViewport() {
        val params = windowParams ?: return
        if (width <= 0 || height <= 0) return
        val screen = appContext.resources.displayMetrics
        val maxX = max(0, (screen.widthPixels - width) / 2)
        val maxY = max(0, screen.heightPixels - height)
        val nextX = params.x.coerceIn(-maxX, maxX)
        val nextY = params.y.coerceIn(0, maxY)
        if (nextX == params.x && nextY == params.y) return
        params.x = nextX
        params.y = nextY
        runCatching { windowManager.updateViewLayout(this, params) }
    }

    /** 移除浮窗并停止计时，可重复调用 */
    fun hide() {
        endLineAnim()
        dismissPillNow()
        // 长按计时挂在主线程队列上，窗口收起后到点会去弹胶囊，必须在这里撤销
        handler.removeCallbacks(longPressAction)
        lockLongPressed = false
        pendingClamp = false
        if (!attached) {
            stopFrames()
            return
        }
        stopFrames()
        handler.removeCallbacksAndMessages(null)
        runCatching { windowManager.removeView(this) }
        attached = false
        windowParams = null
        applyAlpha()
    }

    /**
     * 更新歌词内容
     * @param next - 按时间升序排列的歌词行
     * @param songTitle - 歌曲名，用于无歌词占位
     * @param songArtist - 艺术家，用于无歌词占位
     */
    fun updateLines(next: List<OverlayLine>, songTitle: String, songArtist: String) {
        // 换歌后上一行的快照已经不属于这首歌，必须清掉
        endLineAnim()
        lines = next
        startTimes = LongArray(next.size) { next[it].startTime }
        title = songTitle
        artist = songArtist
        activeIndex = Int.MIN_VALUE
        // 下发即体检：end 缺省或等于 start 的行比例恒为 0，逐字不动先查这个数字
        val untimed = next.count { it.endTime <= it.startTime }
        Log.d(
            TAG,
            "lines=${next.size} untimed=$untimed first=${next.firstOrNull()?.startTime} " +
                "last=${next.lastOrNull()?.endTime}",
        )
        if (attached) tick()
    }

    /**
     * 更新样式
     * @param next - 完整样式快照
     */
    fun applyStyle(next: OverlayStyle) {
        val update = classifyOverlayStyleUpdate(style, next)
        if (update == OverlayStyleUpdate.NONE) return
        // 原生加锁后的设置回推只切触摸标志，不能重排歌词、复位滚动或重放占位内容
        if (update == OverlayStyleUpdate.TOUCH_ONLY) {
            style = next
            if (attached && next.locked) {
                handler.removeCallbacks(longPressAction)
                hideControls()
            } else if (!next.locked) {
                dismissPillNow()
            }
            if (attached) syncWindowState()
            return
        }
        // 方向、字号、对齐都可能变，旧行快照的坐标与字号随即失效，先收掉过渡再套用
        endLineAnim()
        style = next
        applyAppearance()
        applyLayoutMode()
        // 锁定后窗口收不到任何事件，残留的控制条与长按计时会让用户以为浮窗还能操作
        if (attached && next.locked) {
            handler.removeCallbacks(longPressAction)
            hideControls()
        }
        // 解锁时收掉仍停留的提示窗，歌词窗本身从未因胶囊改过尺寸或位置
        if (!next.locked) dismissPillNow()
        if (!attached) return
        // 锁定态既要不可触摸又要低于系统遮挡阈值，参数变了必须立即重新提交给窗口管理器
        syncWindowState()
        // 尺寸上限可能刚变，窗口变窄变矮后要重新收回屏幕内
        pendingClamp = true
        activeIndex = Int.MIN_VALUE
        Log.d(TAG, "style maxWidth=${next.maxWidth}dp maxHeight=${next.maxHeight}dp vertical=${next.vertical}")
        tick()
    }

    /**
     * 重新锚定播放进度
     *
     * 渲染层只负责低频重锚，中间的位置由本视图按 `SystemClock.elapsedRealtime()` 插值，
     * 这样即使 WebView 退到后台被系统限流，歌词仍然能继续推进
     * @param position - 锚点位置，毫秒
     * @param playing - 锚点时是否正在播放
     * @param speed - 播放速度倍率
     */
    fun updatePlayback(position: Long, playing: Boolean, speed: Float) {
        // 渲染层 5Hz 下发的位置常落后于本地插值，直接重锚会让高亮后退再前进，肉眼看就是闪一下；
        // 因此只在「进度不落后」或「偏差大到只能是 seek」时才换锚，落后时保持旧锚继续外插
        val predicted = currentPosition()
        val delta = position - predicted
        val behind = delta < 0 && -delta <= ANCHOR_SEEK_TOLERANCE_MS
        if (attached && playing && this.playing && behind) {
            anchorRewinds++
            Log.d(TAG, "anchor 回退 ${-delta}ms position=$position 预测=$predicted 累计=$anchorRewinds")
            // 锚点按本次预测原地落位，数值不变，同时把「最后一次对齐」刷到当前时刻，
            // 否则连续被拦下的重锚会让锚点看起来一直失效，触发无谓的自校准
            anchorPosition = predicted
            anchorElapsed = SystemClock.elapsedRealtime()
            this.speed = if (speed > 0f) speed else 1f
            applyAlpha()
            tick()
            return
        }
        anchorPosition = position
        anchorElapsed = SystemClock.elapsedRealtime()
        this.playing = playing
        this.speed = if (speed > 0f) speed else 1f
        applyAlpha()
        if (!attached) return
        // 先用旧跟随状态画当前帧：暂停时保持连续偏移，再落位到整字边界
        tick()
        tvCurrent.setScrollPlaying(playing)
        tvTranslation.setScrollPlaying(playing)
        tvNext.setScrollPlaying(playing)
        if (playing) {
            startFrames()
        } else {
            stopFrames()
            tvCurrent.settleScroll()
            tvTranslation.settleScroll()
            tvNext.settleScroll()
        }
    }

    /**
     * 按播放服务的真实位置校准锚点
     *
     * 锚点新鲜时不动：前台的 5Hz 重锚已经把位置盯住了。锚点失效说明渲染层被限流甚至冻结，
     * 这期间原生的暂停、切歌与 seek 都不会传到浮窗，本地外插会一直走到与实际播放无关的位置，
     * 此时位置与播放态一律以播放服务为准，暂停与恢复也在这里收尾
     */
    private fun syncFromPlaybackService() {
        val now = SystemClock.elapsedRealtime()
        if (now - anchorElapsed < ANCHOR_STALE_MS) return
        val sample = playbackSource?.invoke() ?: return
        val wasPlaying = playing
        anchorPosition = sample.position
        anchorElapsed = now
        playing = sample.playing
        speed = if (sample.speed > 0f) sample.speed else 1f
        applyAlpha()
        tick()
        tvCurrent.setScrollPlaying(playing)
        tvTranslation.setScrollPlaying(playing)
        tvNext.setScrollPlaying(playing)
        if (!playing) {
            stopFrames()
            tvCurrent.settleScroll()
            tvTranslation.settleScroll()
            tvNext.settleScroll()
        } else if (!wasPlaying) {
            startFrames()
        }
    }

    /** 锚点失效时的自校准循环，浮窗收起后不再排队 */
    private val clockSync = object : Runnable {
        override fun run() {
            if (!attached) return
            syncFromPlaybackService()
            handler.postDelayed(this, CLOCK_SYNC_MS)
        }
    }

    /**
     * 读取逐字推进的帧统计
     * @param reset - 读取后是否清零
     * @returns 帧数、掉帧数、富文本刷新次数与行切换次数
     */
    fun perfStats(reset: Boolean): OverlayPerfStats {
        val snapshot = OverlayPerfStats(frameCount, jankFrames, tvCurrent.renderCount, lineUpdates)
        if (reset) resetPerfStats()
        return snapshot
    }

    /** 清零帧统计，窗口每次重新显示时调用，避免把上一条歌词的数据算进来 */
    private fun resetPerfStats() {
        frameCount = 0
        jankFrames = 0
        lineUpdates = 0
        lastFrameNanos = 0L
        tvCurrent.resetRenderCount()
    }

    /**
     * 释放资源，Activity 销毁时调用
     */
    fun release() {
        hide()
    }

    /**
     * 按内容期望尺寸测量窗口
     *
     * 窗口是 wrap_content，系统只给当前帧宽度的 AT_MOST，会把宽上限黏在旧尺寸上，
     * 所以设了 maxWidth 时忽略窗口规格，用上限重新量一遍子视图，再按内容期望宽度收敛
     * @param widthMeasureSpec - 系统给的宽测量规格
     * @param heightMeasureSpec - 系统给的高测量规格
     */
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val capWidth = capWidthPx()
        val capHeight = if (style.vertical) verticalViewportPx() else capHeightPx()
        // 上限本身已与屏幕可用宽度取过小，这里直接作为子视图测量上限
        val widthLimit = capWidth
        if (widthLimit != lastWidthLimit) {
            val changedAfterFirst = lastWidthLimit != -1
            lastWidthLimit = widthLimit
            // 上限变化后子视图必须按新上限重测，否则一次 setStyle 之后宽度会继续黏住；
            // 首次测量时子视图本来就走新上限，不需要再排一次
            if (widthLimit > 0 && changedAfterFirst) requestLayout()
        }
        if (widthLimit <= 0) {
            // 未设宽上限时不接管宽度，仍按窗口规格测量
            val heightSpec =
                if (capHeight > 0) MeasureSpec.makeMeasureSpec(capHeight, MeasureSpec.AT_MOST)
                else heightMeasureSpec
            super.onMeasure(widthMeasureSpec, heightSpec)
            return
        }

        // 上限先扣掉命中余量，否则贴着上限的长句会被窗口边框裁掉一截
        val childWidthLimit = (widthLimit - paddingLeft - paddingRight).coerceAtLeast(0)
        val childWidthSpec = MeasureSpec.makeMeasureSpec(childWidthLimit, MeasureSpec.AT_MOST)
        val childHeightSpec =
            if (capHeight > 0) {
                MeasureSpec.makeMeasureSpec(
                    (capHeight - paddingTop - paddingBottom).coerceAtLeast(0),
                    MeasureSpec.AT_MOST,
                )
            } else {
                heightMeasureSpec
            }
        measureChildren(childWidthSpec, childHeightSpec)

        var desiredWidth = paddingLeft + paddingRight
        var desiredHeight = paddingTop + paddingBottom
        for (i in 0 until childCount) {
            val child = getChildAt(i)
            if (child.visibility == GONE) continue
            val params = child.layoutParams
            val horizontal = if (params is MarginLayoutParams) params.leftMargin + params.rightMargin else 0
            val vertical = if (params is MarginLayoutParams) params.topMargin + params.bottomMargin else 0
            desiredWidth = maxOf(desiredWidth, paddingLeft + paddingRight + horizontal + child.measuredWidth)
            desiredHeight = maxOf(desiredHeight, paddingTop + paddingBottom + vertical + child.measuredHeight)
        }
        // 宽度取内容期望值而不是上限，短句不会在右侧留出空白
        val measuredWidth = minOf(desiredWidth, widthLimit)
        val measuredHeight = if (capHeight > 0) minOf(desiredHeight, capHeight) else desiredHeight
        setMeasuredDimension(measuredWidth, measuredHeight)
    }

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        super.onLayout(changed, l, t, r, b)
        if (!attached || width <= 0 || height <= 0) return
        // 验收要看到窗口实际尺寸与上限的关系，只在尺寸真的变了时打一行
        if (width != lastLoggedWidth || height != lastLoggedHeight) {
            lastLoggedWidth = width
            lastLoggedHeight = height
            post { logGeometry("resize") }
        }
        // 实测尺寸只有布局后才知道，而布局过程中改窗口参数会触发重排，因此推到下一帧；
        // changed 覆盖切换竖排导致窗口变高的情况
        if (!pendingClamp && !changed) return
        pendingClamp = false
        post { clampIntoViewport() }
    }

    override fun onDetachedFromWindow() {
        stopFrames()
        // 窗口被系统回收时不会走 hide()，长按计时如果还在排队，到点会去动一个已经不在的窗口
        handler.removeCallbacks(longPressAction)
        lockLongPressed = false
        // 窗口被系统回收时不会走 hide()，这里同步清掉挂载状态，否则 show() 会直接返回成功
        attached = false
        windowParams = null
        // 窗口被系统回收时独立提示窗也要清掉，下次 show() 从干净状态开始
        pill.dismissNow()
        content.translationX = 0f
        content.translationY = 0f
        super.onDetachedFromWindow()
    }

    /** 构建浮窗内容视图 */
    private fun buildContent() {
        // 命中余量直接做成根视图内边距：窗口随之变大，子视图位置按内边距平移，
        // 文字最终落在屏幕上的位置由 buildWindowParams 的 y 补偿还原
        setPadding(hitSlopPx, hitSlopPx, hitSlopPx, hitSlopPx)
        content.orientation = LinearLayout.VERTICAL

        // 主行与切句叠层叠在同一个槽位，槽位尺寸只由主行决定
        tvCurrent.maxWidth = maxWidthPx()
        tvCurrent.includeFontPadding = false
        tvCurrent.layoutParams = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
        )

        ghost.includeFontPadding = false
        ghost.scrollEnabled = false
        ghost.visibility = View.GONE
        ghost.layoutParams = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
        )

        stage.overlay = ghost
        stage.addView(tvCurrent)
        stage.addView(ghost)
        stage.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        )

        tvTranslation.maxWidth = maxWidthPx()
        tvTranslation.includeFontPadding = false
        tvTranslation.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(2f).toInt() }

        // 预备行与主行共用同一套字形边界裁切，否则双行模式下会露半个字
        tvNext.maxWidth = maxWidthPx()
        tvNext.includeFontPadding = false
        tvNext.scrollEnabled = false
        tvNext.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(2f).toInt() }

        // 过渡中的旧主行可能比新主行宽，子视图边界不能裁掉它
        content.clipChildren = false

        content.addView(stage)
        content.addView(tvTranslation)
        content.addView(tvNext)

        buildControls()
        content.layoutParams = LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
            bottomMargin = dp(6f).toInt()
        }

        val controlsParams = LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT)
        controls.layoutParams = controlsParams

        addView(content)
        addView(controls)
        applyLayoutMode()
    }

    /**
     * 构建单击后浮现的控制按钮
     *
     * 这里只负责建视图与反馈，横排成一行还是竖排成一列由 `applyLayoutMode()` 决定
     */
    private fun buildControls() {
        controls.orientation = LinearLayout.HORIZONTAL
        // 用 INVISIBLE 而不是 GONE：隐藏时仍参与测量，窗口尺寸不会随控制条的出现/消失跳变
        controls.visibility = View.INVISIBLE
        controls.alpha = 0f
        controls.setPadding(0, 0, 0, 0)
        controls.background = null
        controls.elevation = dp(6f)
        controls.minimumHeight = dp(CONTROLS_ROW_DP).toInt()
        // 图标之间的空隙也算控制条自己的区域：不拦下事件的话，点在两个图标中间会被
        // 歌词本体的单击逻辑当成「点击歌词」，刚浮现的控制条会立刻被收起来
        controls.isClickable = true

        listOf(
            Triple(ivOrientation, R.drawable.ic_overlay_vertical) { toggleOrientation() },
            Triple(ivLock, R.drawable.ic_overlay_lock) { lockOverlay() },
            Triple(ivClose, R.drawable.ic_overlay_close) { onCloseTapped() },
        ).forEachIndexed { index, (button, icon, action) ->
            button.setImageResource(icon)
            button.setColorFilter(Color.argb(CONTROL_ICON_ALPHA, 255, 255, 255))
            button.setPadding(dp(8f).toInt(), dp(8f).toInt(), dp(8f).toInt(), dp(8f).toInt())
            button.scaleType = ImageView.ScaleType.FIT_CENTER
            applyControlFeedback(button)
            button.setOnClickListener {
                Log.d(TAG, "control click $index")
                action()
            }
            controls.addView(button)
        }
    }

    /**
     * 给控制按钮套上圆形涟漪背景与按下反馈
     *
     * 半透明黑圆作为底色，涟漪叠在它上面；按下时整体轻微收缩并压暗，松手立刻回弹
     * @param button - 控制图标
     */
    private fun applyControlFeedback(button: ImageView) {
        val fill = roundedBackground(Color.argb(104, 0, 0, 0), ICON_BUTTON_DP / 2f)
        val mask = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.WHITE)
        }
        button.background = RippleDrawable(
            ColorStateList.valueOf(Color.argb(CONTROL_RIPPLE_ALPHA, 255, 255, 255)),
            fill,
            mask,
        )
        button.setOnTouchListener { view, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> view.animate()
                    .scaleX(CONTROL_PRESS_SCALE)
                    .scaleY(CONTROL_PRESS_SCALE)
                    .alpha(CONTROL_PRESS_ALPHA)
                    .setDuration(70L)
                    .start()
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> view.animate()
                    .scaleX(1f)
                    .scaleY(1f)
                    .alpha(1f)
                    .setDuration(140L)
                    .start()
            }
            // 返回 false 把事件交回 View 自身，涟漪与点击才照常工作
            false
        }
    }

    /**
     * 按方向与对齐方式重排内容与控制条
     *
     * 横排是「图标行在上、歌词在下」，图标行跟着 align 靠左 / 居中 / 靠右；竖排是
     * 「歌词列 + 图标列」并排。窗口宽度是 wrap_content，让位只能靠外边距占位，
     * 否则按钮行比歌词宽时会被裁掉
     */
    private fun applyLayoutMode() {
        val vertical = style.vertical
        applyContentOrientation()
        controls.orientation = if (vertical) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
        controls.gravity = if (vertical) Gravity.START else Gravity.START or Gravity.CENTER_VERTICAL
        val iconSide = dp(ICON_BUTTON_DP.toFloat()).toInt()
        val buttonGap = dp(ICON_GAP_DP).toInt()
        for (index in 0 until controls.childCount) {
            val params = LinearLayout.LayoutParams(iconSide, iconSide)
            if (index < controls.childCount - 1) {
                if (vertical) params.bottomMargin = buttonGap else params.marginEnd = buttonGap
            }
            controls.getChildAt(index).layoutParams = params
        }

        val controlsParams = controls.layoutParams as? LayoutParams ?: return
        val contentParams = content.layoutParams as? LayoutParams ?: return
        if (vertical) {
            layoutVerticalControls(controlsParams, contentParams, dp(ICON_BUTTON_DP + ICON_GAP_DP).toInt())
        } else {
            layoutHorizontalControls(controlsParams, contentParams)
        }
        controls.layoutParams = controlsParams
        content.layoutParams = contentParams
        val placement = when {
            !vertical -> "top"
            // 竖排图标列在文字对齐方向的对侧，居中对齐仍在右侧
            style.align == "right" -> "left"
            else -> "right"
        }
        Log.d(
            TAG,
            "controls placement=$placement align=${style.align} " +
                "controlsGravity=${controlsParams.gravity and Gravity.HORIZONTAL_GRAVITY_MASK} " +
                "contentGravity=${contentParams.gravity and Gravity.HORIZONTAL_GRAVITY_MASK} " +
                "marginStart=${contentParams.marginStart} marginEnd=${contentParams.marginEnd}",
        )
    }

    /**
     * 竖排摆放：图标列贴到文字对齐方向的对侧，居中对齐时沿用右上角图标列
     *
     * 用户要的是「竖排居左时按钮在右边，居右时按钮在左边」，因此图标列的边跟着 `align`
     * 反过来；让位一律用外边距占位，窗口是 wrap_content，按钮列宽度必须计入总宽才不会被裁掉
     * @param controlsParams - 控制条的窗口参数
     * @param contentParams - 歌词内容的窗口参数
     * @param iconColumn - 图标列加上列间距后的宽度，单位 px
     */
    private fun layoutVerticalControls(
        controlsParams: LayoutParams,
        contentParams: LayoutParams,
        iconColumn: Int,
    ) {
        contentParams.topMargin = 0
        when (style.align) {
            "left" -> {
                controlsParams.gravity = Gravity.END or Gravity.TOP
                contentParams.gravity = Gravity.START
                contentParams.marginStart = 0
                contentParams.marginEnd = iconColumn
            }
            "right" -> {
                controlsParams.gravity = Gravity.START or Gravity.TOP
                contentParams.gravity = Gravity.START
                contentParams.marginStart = iconColumn
                contentParams.marginEnd = 0
            }
            else -> {
                // 居中对齐保持原有的右上角图标列与两侧等宽留白，避免"点击弹动"的修复回退
                controlsParams.gravity = Gravity.END or Gravity.TOP
                contentParams.gravity = Gravity.CENTER_HORIZONTAL
                contentParams.marginStart = iconColumn
                contentParams.marginEnd = iconColumn
            }
        }
    }

    /**
     * 横排摆放：图标行贴顶并跟随 align，歌词内容同步对齐并整体下移一行
     * @param controlsParams - 控制条的窗口参数
     * @param contentParams - 歌词内容的窗口参数
     */
    private fun layoutHorizontalControls(controlsParams: LayoutParams, contentParams: LayoutParams) {
        val rowGravity = when (style.align) {
            "left" -> Gravity.START
            "right" -> Gravity.END
            // justify 需要在外层容器里把行撑满两端对齐，浮窗没有固定宽度可拉伸，按居中处理
            else -> Gravity.CENTER_HORIZONTAL
        }
        controlsParams.gravity = rowGravity or Gravity.TOP
        contentParams.gravity = rowGravity
        // content 是竖向 LinearLayout，子视图默认贴左，必须把对齐方式同步给 content 本身，
        // 否则 align=center/right 时只有控件条与整块内容在动，译文与主行仍挤在左侧
        content.gravity = Gravity.getAbsoluteGravity(rowGravity, content.layoutDirection)
        contentParams.topMargin = dp(CONTROLS_ROW_DP + 4f).toInt()
        contentParams.marginStart = 0
        contentParams.marginEnd = 0
    }

    /**
     * 切换歌词内容的排列方向
     *
     * 竖排把「当前行 / 翻译 / 下一行」改成并排的列，双行显示时下一行就是第二列；
     * 横排恢复成自上而下三行堆叠
     */
    private fun applyContentOrientation() {
        val vertical = style.vertical
        content.orientation = if (vertical) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
        // 竖排各列字号不同，基线对齐会把小字号的译文列压低，改为顶端对齐
        content.isBaselineAligned = !vertical
        if (vertical) content.gravity = Gravity.START or Gravity.TOP
        val columnGap = if (vertical) dp(ICON_GAP_DP).toInt() else 0
        val rowGap = if (vertical) 0 else dp(2f).toInt()
        (stage.layoutParams as? LinearLayout.LayoutParams)?.apply {
            marginStart = 0
            topMargin = 0
        }
        (tvTranslation.layoutParams as? LinearLayout.LayoutParams)?.apply {
            marginStart = if (vertical) dp(2f).toInt() else 0
            topMargin = if (vertical) 0 else rowGap
        }
        (tvNext.layoutParams as? LinearLayout.LayoutParams)?.apply {
            marginStart = columnGap
            topMargin = if (vertical) 0 else rowGap
        }
        content.requestLayout()
    }

    /**
     * 应用横排宽度上限与竖排高度上限
     *
     * 横排当前行恒为单行：设了宽度上限就按上限收窄，没设就取屏幕可用宽度，装不下的部分交给
     * 进度视图内部的跑马灯平移，绝不会折成两行；竖排不限文本宽度，由 `onMeasure` 把列高视口
     * 压给子视图，固定字号的超长列通过纵向滚动展示
     */
    private fun applyMeasureCap() {
        val horizontal = !style.vertical
        val lineCap = if (horizontal) capWidthPx().takeIf { it > 0 } ?: maxWidthPx() else maxWidthPx()
        tvCurrent.isSingleLine = horizontal
        tvCurrent.maxWidth = lineCap
        // 翻译与下一行也得跟着上限收窄，否则窗口会被它们撑破上限；
        // 竖排译文借用下一句槽位，仅在承载译文时开启纵向滚动，横排译文维持整段换行
        tvTranslation.maxWidth = lineCap
        tvNext.maxWidth = lineCap
        // 横排超宽走跑马灯；竖排始终有列高视口，固定字号下的长句靠纵向滚动完整呈现
        tvCurrent.marqueeEnabled = horizontal
        tvCurrent.scrollEnabled = style.vertical && verticalViewportPx() > 0
        tvTranslation.marqueeEnabled = false
        tvTranslation.scrollEnabled = style.vertical && verticalViewportPx() > 0
        tvNext.scrollEnabled = false
        tvCurrent.resetScroll()
        tvTranslation.resetScroll()
        tvNext.resetScroll()
        requestLayout()
    }

    /** 把样式应用到视图上 */
    private fun applyAppearance() {
        tvCurrent.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.fontSize)
        tvCurrent.typeface = Typeface.create(
            Typeface.DEFAULT,
            if (style.fontWeight >= 600) Typeface.BOLD else Typeface.NORMAL,
        )
        tvTranslation.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.fontSize * 0.62f)
        tvTranslation.typeface = Typeface.create(Typeface.DEFAULT, Typeface.NORMAL)
        // 横排译文换行后由 TextView 按行对齐，仅移动外层视图只能对齐整块文本
        tvTranslation.gravity = when {
            style.vertical -> Gravity.TOP or Gravity.START
            style.align == "left" -> Gravity.TOP or Gravity.START
            style.align == "right" -> Gravity.TOP or Gravity.END
            else -> Gravity.TOP or Gravity.CENTER_HORIZONTAL
        }
        tvNext.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.fontSize * 0.74f)
        tvNext.typeface = Typeface.create(
            Typeface.DEFAULT,
            if (style.fontWeight >= 600) Typeface.BOLD else Typeface.NORMAL,
        )

        applyMeasureCap()

        val stroke = parseColor(style.strokeColor, Color.TRANSPARENT)
        if (Color.alpha(stroke) == 0) {
            tvCurrent.setShadowLayer(0f, 0f, 0f, Color.TRANSPARENT)
            tvTranslation.setShadowLayer(0f, 0f, 0f, Color.TRANSPARENT)
            tvNext.setShadowLayer(0f, 0f, 0f, Color.TRANSPARENT)
            ghost.setShadowLayer(0f, 0f, 0f, Color.TRANSPARENT)
        } else {
            val radius = dp(1.6f)
            tvCurrent.setShadowLayer(radius, 0f, dp(0.6f), stroke)
            tvTranslation.setShadowLayer(radius, 0f, dp(0.6f), stroke)
            tvNext.setShadowLayer(radius, 0f, dp(0.6f), stroke)
            // 叠层里画的是旧主行，描边要和主行一致，否则过渡中笔画会「掉」一下
            ghost.setShadowLayer(radius, 0f, dp(0.6f), stroke)
        }

        // 颜色只在这里解析一次，逐字推进时直接复用，避免每帧跑一遍正则
        playedColorInt = parseColor(style.playedColor, Color.WHITE)
        unplayedColorInt = parseColor(style.unplayedColor, Color.WHITE)
        nextLineColorInt = withAlpha(unplayedColorInt, NEXT_LINE_ALPHA)
        tvCurrent.playedColor = playedColorInt
        tvCurrent.unplayedColor = unplayedColorInt
        tvCurrent.vertical = style.vertical
        // 预备行整行都是未播放色，逐字高亮用不到，两种色统一成同一档
        tvNext.playedColor = nextLineColorInt
        tvNext.unplayedColor = nextLineColorInt
        tvNext.vertical = style.vertical
        // 译文不参与逐字高亮，两种颜色取同一档，只借用进度视图的纵向滚动能力
        tvTranslation.playedColor = unplayedColorInt
        tvTranslation.unplayedColor = unplayedColorInt
        tvTranslation.vertical = style.vertical
        ghost.vertical = style.vertical

        tvTranslation.setTextColor(unplayedColorInt)
        tvNext.setTextColor(nextLineColorInt)
        tvCurrent.setTextColor(unplayedColorInt)

        tvTranslation.visibility = View.GONE
        tvNext.visibility = View.GONE

        val maskColor = parseColor(style.backgroundMaskColor, Color.argb(76, 0, 0, 0))
        if (style.backgroundMask) {
            content.setPadding(dp(10f).toInt(), dp(4f).toInt(), dp(10f).toInt(), dp(4f).toInt())
            content.background = roundedBackground(maskColor, 10f)
        } else {
            content.setPadding(0, 0, 0, 0)
            content.background = null
        }

        syncControlIcons()

        applyAlpha()
    }

    /**
     * 同步歌词内容不透明度，暂停时额外压暗
     *
     * 根视图保持完全不透明，把补偿后的透明度加在歌词内容上；锁定降透明由窗口 alpha 统一负责
     */
    private fun applyAlpha() {
        val desired = style.opacity.coerceIn(0.15f, 1f) * (if (playing) 1f else PAUSE_DIM)
        val contentAlpha = OverlayWindowOpacityPolicy.contentAlpha(desired, windowParams?.alpha ?: 1f)
        alpha = 1f
        content.alpha = contentAlpha
        if (controlsVisible && controls.visibility == View.VISIBLE) controls.alpha = contentAlpha
    }

    /**
     * 读取系统对悬浮窗触摸穿透允许的最大窗口遮挡透明度
     * @returns Android 12 及以上的系统阈值，更低版本为 1，S+ 读取失败时回退安全阈值
     */
    private fun maximumObscuringOpacityForTouch(): Float {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return 1f
        return runCatching {
            (appContext.getSystemService(Context.INPUT_SERVICE) as? InputManager)
                ?.maximumObscuringOpacityForTouch
                ?.takeIf { it.isFinite() }
        }.getOrElse { error ->
            Log.w(TAG, "读取最大悬浮窗遮挡透明度失败", error)
            null
        } ?: OverlayWindowOpacityPolicy.SAFE_WINDOW_ALPHA
    }

    /** 计算锁定态窗口透明度，解锁或更低系统版本恢复完全不透明 */
    private fun lockedWindowAlpha(): Float =
        OverlayWindowOpacityPolicy.lockedWindowAlpha(maximumObscuringOpacityForTouch())

    /**
     * 同步整窗不可触摸标志与窗口透明度
     *
     * FLAG_NOT_TOUCHABLE 只让浮窗自己收不到触摸，Android 12 起不透明的应用悬浮窗仍会挡住下层
     * 应用的触摸。锁定态同时把 LayoutParams.alpha 降到系统阈值以内，并只有提交成功后才按新
     * 窗口透明度补偿内容 alpha；标志与透明度都没变时不重复提交，避免无谓的窗口重排
     */
    private fun syncWindowState() {
        val params = windowParams ?: return
        val locked = style.locked
        val flag = WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        val nextFlags = if (locked) params.flags or flag else params.flags and flag.inv()
        val nextAlpha = if (locked) lockedWindowAlpha() else 1f
        if (params.flags == nextFlags && params.alpha == nextAlpha) return
        val previousFlags = params.flags
        val previousAlpha = params.alpha
        params.flags = nextFlags
        params.alpha = nextAlpha
        runCatching { windowManager.updateViewLayout(this, params) }
            .onSuccess { Log.d(TAG, "touchable locked=$locked windowAlpha=$nextAlpha") }
            .onFailure { error ->
                params.flags = previousFlags
                params.alpha = previousAlpha
                Log.w(TAG, "更新浮窗窗口参数失败", error)
            }
        applyAlpha()
    }

    /**
     * 构建窗口参数，位置取自上次拖动结果
     *
     * 持久化的 y 是文字外框的位置，窗口因为留了命中余量比文字高两倍余量，
     * 这里把窗口上边往回抬一个余量，文字才落回用户拖到的位置
     *
     * 这里只放固定的基线标志：`addView` 之前窗口还不存在，改可触摸标志没有意义，
     * 锁定态的 `FLAG_NOT_TOUCHABLE` 与降透明由 `syncWindowState()` 在窗口挂上之后追加
     * @returns 浮窗窗口参数
     */
    private fun buildWindowParams(): WindowManager.LayoutParams {
        return WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            alpha = 1f
            val screen = appContext.resources.displayMetrics
            x = prefs.getInt("x", 0).coerceIn(-screen.widthPixels, screen.widthPixels)
            y = (prefs.getInt("y", screen.heightPixels * 2 / 3) - hitSlopPx)
                .coerceIn(0, screen.heightPixels - height.coerceAtLeast(0))
        }
    }

    /** 开始逐帧推进，播放暂停时不会真的排队 */
    private fun startFrames() {
        lastFrameNanos = 0L
        scheduleFrame()
    }

    /** 停止逐帧推进，已排队的回调会在 `playing` 为假时直接退出 */
    private fun stopFrames() {
        frameScheduled = false
        choreographer.removeFrameCallback(frameCallback)
        lastFrameNanos = 0L
        // 暂停会把帧回调一起停掉，半路中的切句过渡留在原地会一直保持半透明，直接收尾
        if (lineAnimStart != 0L) endLineAnim()
    }

    /** 排队下一帧，窗口未挂载或已暂停时不继续，避免空转占着主线程 */
    private fun scheduleFrame() {
        // 切句过渡期间即使暂停也要出帧，否则动画会僵在中间
        if (frameScheduled || !attached || (!playing && lineAnimStart == 0L)) return
        frameScheduled = true
        choreographer.postFrameCallback(frameCallback)
    }

    /**
     * 记录帧间隔，超过阈值即记为掉帧
     * @param frameTimeNanos - 本帧的 vsync 时间戳
     */
    private fun recordFrame(frameTimeNanos: Long) {
        frameCount++
        if (lastFrameNanos != 0L && frameTimeNanos - lastFrameNanos > JANK_THRESHOLD_NANOS) jankFrames++
        lastFrameNanos = frameTimeNanos
    }

    /**
     * 单次推进
     *
     * 行号变化时整行重建；同一行内只把新的进度比例交给视图，视图按像素去重，
     * 不足 1px 的推进连重绘都不会发生，因此 60fps 的帧回调绝大多数只算一次比例
     */
    private fun tick() {
        stepLineAnim()
        val position = currentPosition()
        val index = pickIndex(position)
        if (index != activeIndex) {
            val previous = activeIndex
            activeIndex = index
            renderAt(index, position, previous)
            lineUpdates++
            return
        }
        if (lines.getOrNull(index) == null) return
        val progress = progressOf(position)
        tvCurrent.setPlayedRatio(progress)
        // 竖排译文与主列共用同一条行内进度，长译文在唱完前滚到底，不会被视口截掉后半段
        if (style.vertical && tvNext.visibility == View.VISIBLE && tvNext.scrollEnabled) {
            tvNext.setPlayedRatio(progress)
        }
        // 跑马灯的相位只跟行内已经唱过的时长走，暂停或丢帧后恢复都不会停在错误的位置
        tvCurrent.setMarqueeElapsed((position - activeStart).coerceAtLeast(0L))
        logScrollIfChanged()
    }

    /**
     * 滚动偏移变化时打一行
     *
     * 跑马灯每帧平移几个像素，逐像素打会把日志刷满，因此偏移推进不足
     * [SCROLL_LOG_STEP_PX] 就跳过；这行日志是唯一能直接看到 offset 的地方
     */
    private fun logScrollIfChanged() {
        val offset = tvCurrent.drawnOffset
        if (abs(offset - lastScrollLogged) < SCROLL_LOG_STEP_PX) return
        lastScrollLogged = offset
        Log.d(
            TAG,
            "scroll offset=${offset.toInt()} marquee=${tvCurrent.marqueeEnabled} " +
                "enabled=${tvCurrent.scrollEnabled}",
        )
    }

    /**
     * 找出当前位置对应的歌词行，取最后一条已开始的行，避免间奏时来回跳
     *
     * `lines` 变化时已重建 `startTimes`，这里二分查找，不再每帧线性扫描全量行
     * @param position - 当前播放位置，毫秒
     * @returns 行下标，尚未开始为 -1
     */
    private fun pickIndex(position: Long): Int {
        var low = 0
        var high = startTimes.size - 1
        var found = -1
        while (low <= high) {
            val mid = (low + high) ushr 1
            if (startTimes[mid] <= position) {
                found = mid
                low = mid + 1
            } else {
                high = mid - 1
            }
        }
        return found
    }

    /** 按锚点与播放速度插值出当前位置 */
    private fun currentPosition(): Long {
        if (!playing) return anchorPosition
        val delta = ((SystemClock.elapsedRealtime() - anchorElapsed) * speed).toLong()
        return anchorPosition + delta
    }

    /**
     * 计算行内已播放比例
     * @param position - 当前播放位置，毫秒
     * @returns 0-1 之间的比例
     */
    private fun progressOf(position: Long): Float {
        if (activeSpan <= 0L) return 0f
        val ratio = ((position - activeStart).toFloat() / activeSpan).coerceIn(0f, 1f)
        // 收尾留一点提前量：最后一个字不必等整行恰好走完才点亮
        return if (ratio >= FULL_HIGHLIGHT_RATIO) 1f else ratio
    }

    /**
     * 行的时间跨度，行内没有结束时间时借用下一行起点推算
     *
     * 解析器会产出 `endTime` 与 `startTime` 相同的行（见 `src/stores/media.ts` 里跳过逐字构建的分支），
     * 这类行如果直接按 0 处理会整行停在未播放色，因此逐级兜底
     * @param index - 行下标
     * @returns 行时长，毫秒，至少为 1
     */
    private fun spanOf(index: Int): Long {
        val line = lines.getOrNull(index) ?: return 1L
        val span = line.endTime - line.startTime
        if (span > 0L) return span
        val nextStart = lines.getOrNull(index + 1)?.startTime
        if (nextStart != null && nextStart > line.startTime) {
            Log.d(TAG, "line $index 无结束时间 借用下一行起点 span=${nextStart - line.startTime}")
            return nextStart - line.startTime
        }
        // 整首最后一行也没有结束时间，按 1ms 处理直接点亮，避免永远不染色
        Log.d(TAG, "line $index 无时长 按 1ms 处理 start=${line.startTime} end=${line.endTime}")
        return 1L
    }

    /**
     * 渲染当前行，竖排双行显示时一并渲染下一行
     * @param index - 行下标，-1 表示尚未进入第一行
     * @param position - 当前播放位置，毫秒
     * @param previousIndex - 切换前的行下标，仅用于换句过渡的日志
     */
    private fun renderAt(index: Int, position: Long, previousIndex: Int) {
        val line = lines.getOrNull(index)
        if (line == null) {
            endLineAnim()
            renderPlaceholder()
            return
        }
        // 叠层必须在写入新文本之前抓，抓完立刻把主行放到入场起点
        startLineAnim(previousIndex, index)
        activeStart = line.startTime
        activeSpan = spanOf(index)
        val ratio = progressOf(position)
        // 换行会把滚动归零，日志基线也要跟着重置，否则新的一行从 0 起步不会被记录
        lastScrollLogged = Float.NEGATIVE_INFINITY
        if (style.vertical) {
            renderVertical(line, lines.getOrNull(index + 1), ratio)
        } else {
            renderHorizontal(line, ratio)
        }
    }

    /**
     * 开始切句过渡，复刻桌面版 TransitionGroup 的「整列上滚」
     *
     * 旧主行沿主轴反向走一整行并淡出，主行从下一项的位置升上来、放大到原本字号，
     * 新的下一项从再下方升起并淡入；三者共用一条 400ms 曲线，看起来是一整列向上滚动，而不是
     * 两行原地交叉淡。全部是真实视图的 transform，不改布局与测量，`wrap_content` 的窗口不会抖
     * @param from - 切换前的行下标
     * @param to - 切换后的行下标
     */
    private fun startLineAnim(from: Int, to: Int) {
        endLineAnim()
        // 用户关了动画、或首行尚未排出版面时直接跳变
        if (!style.animation || from == Int.MIN_VALUE || from == to) return
        if (tvCurrent.width <= 0 || tvCurrent.height <= 0) return
        lineAnimAlongX = style.vertical
        lineAnimPitch = linePitchPx()
        lineAnimStartScale = enterStartScale()
        freezeCurrent()
        lineAnimStart = SystemClock.elapsedRealtime()
        // 入场起点停在各自槽位下方整整一行，主行从原第二项的渲染字号放大到 1
        val second = secondLineView()
        applyEnterState(tvCurrent, lineAnimPitch, lineAnimStartScale, 1f)
        applyEnterState(second, lineAnimPitch, 1f, 0f)
        Log.d(TAG, "line-anim from=$from to=$to duration=$LINE_ANIM_MS")
        scheduleFrame()
    }

    /**
     * 推进切句过渡，挂在现有帧回调上，不额外起线程
     *
     * 位移按像素算好再一次性赋给三个视图，等价桌面版那条 `transform` 过渡曲线
     */
    private fun stepLineAnim() {
        if (lineAnimStart == 0L) return
        val linear = ((SystemClock.elapsedRealtime() - lineAnimStart).toFloat() / LINE_ANIM_MS)
            .coerceIn(0f, 1f)
        val eased = lineEasing(linear)
        val remain = lineAnimPitch * (1f - eased)
        // 主行全程不透明，入场的第二项才淡入：主行淡入会与旧行叠成双影，整列就散了
        applyEnterState(tvCurrent, remain, lineAnimStartScale + (1f - lineAnimStartScale) * eased, 1f)
        applyEnterState(secondLineView(), remain, 1f, eased)
        applyLineOffset(ghost, -lineAnimPitch * eased)
        ghost.alpha = 1f - eased
        // 布局跑过之后才知道新主行的尺寸：叠层收到同一宽度，自己按整字收边，
        // 旧行比新行宽时不会被窗口边界切成半个字；竖排的尾字在下方，高度同样收到主行高度
        val ghostParams = ghost.layoutParams as? FrameLayout.LayoutParams
        val wantWidth = tvCurrent.width
        val wantHeight =
            if (style.vertical) tvCurrent.height else FrameLayout.LayoutParams.WRAP_CONTENT
        if (wantWidth > 0 && ghostParams != null &&
            (ghostParams.width != wantWidth || ghostParams.height != wantHeight)
        ) {
            ghost.layoutParams = FrameLayout.LayoutParams(wantWidth, wantHeight)
        }
        if (linear >= 1f) endLineAnim()
    }

    /** 立即结束切句过渡并复位，`hide()`、切歌与样式变更都走这里 */
    private fun endLineAnim() {
        val running = lineAnimStart != 0L
        lineAnimStart = 0L
        resetLineTransforms(tvCurrent)
        resetLineTransforms(tvNext)
        resetLineTransforms(tvTranslation)
        resetLineTransforms(ghost)
        ghost.visibility = View.GONE
        // 叠层只在切句过渡期间使用，结束后恢复静止吸附，避免影响下一次复用
        ghost.settleToGlyphWhenIdle = true
        // 叠层宽度改为跟随新的旧行，否则上一句的窄宽度会把这一句切在半个字上
        val ghostParams = ghost.layoutParams as? FrameLayout.LayoutParams
        if (ghostParams != null && ghostParams.width != FrameLayout.LayoutParams.WRAP_CONTENT) {
            ghost.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
            )
        }
        if (running) Log.d(TAG, "line-anim end")
    }

    /**
     * 把主行当前画面复制到过渡叠层
     *
     * 叠层与主行共用同一个槽位，只抄排版状态（文字、字号、竖排、颜色、逐字进度、滚动偏移），
     * 用真实 `TextView` 重排一次而不是抓位图，窗口在 `wrap_content` 下不会抖
     */
    private fun freezeCurrent() {
        ghost.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvCurrent.textSize)
        ghost.typeface = tvCurrent.typeface
        ghost.vertical = tvCurrent.vertical
        ghost.playedColor = tvCurrent.playedColor
        ghost.unplayedColor = tvCurrent.unplayedColor
        ghost.maxWidth = tvCurrent.maxWidth
        ghost.isSingleLine = tvCurrent.isSingleLine
        // 旧行比新行宽时按整字收边，不补省略号，也不让窗口边界切出半个字
        ghost.hideEllipsis = true
        // 主行滚动过的话，叠层要从同一段画面接过来，否则旧行会跳回行首
        ghost.scrollEnabled = tvCurrent.scrollEnabled
        // 叠层复制的是运动中画面，保持原偏移，不做静止整字吸附
        ghost.settleToGlyphWhenIdle = false
        ghost.text = tvCurrent.text
        ghost.setPlayedRatio(tvCurrent.playedRatio)
        ghost.snapScrollTo(tvCurrent.drawnOffset)
        // 跑马灯的偏移由行内时长回算，叠层接同一份时长就停在同一个位置，切句时旧行不会跳回行首
        ghost.marqueeEnabled = tvCurrent.marqueeEnabled
        ghost.setMarqueeElapsed(tvCurrent.marqueeElapsed)
        resetLineTransforms(ghost)
        ghost.visibility = View.VISIBLE
    }

    /**
     * 「整列第二项」是哪个视图
     *
     * 与桌面版一致：竖排双列时第二项是下一句，横排不排下一句，第二项是翻译行
     * @returns 跟着主行一起上滚的第二个视图
     */
    private fun secondLineView(): View = if (style.vertical) tvNext else tvTranslation

    /**
     * 切句位移量：主轴方向上相邻两项的间距
     *
     * 第二项可见时取其到主行的实测间距，等价桌面版 --dl-y 的 1.6em；拿不到布局时按 1.6em 兜底
     * @returns 位移量，像素
     */
    private fun linePitchPx(): Float {
        val second = secondLineView()
        if (second.visibility == View.VISIBLE) {
            val measured = if (lineAnimAlongX) {
                second.left - tvCurrent.left
            } else {
                second.top - tvCurrent.top
            }.toFloat()
            if (measured > 0f) return measured
        }
        return spToPx(style.fontSize) * LINE_PITCH_EM
    }

    /**
     * 沿主轴平移视图，另一轴归零
     * @param view - 目标视图
     * @param offset - 主轴位移，正值表示朝后续槽位方向（下方或右方）
     */
    private fun applyLineOffset(view: View, offset: Float) {
        view.translationX = if (lineAnimAlongX) offset else 0f
        view.translationY = if (lineAnimAlongX) 0f else offset
    }

    /**
     * 主行入场时的起始缩放
     *
     * 安卓的预备行是靠字号画小的，不像桌面版那样常驻一层 0.8 的 scale；交接那一刻主行只要
     * 按同一字号比例起步，升到主槽位的同时放大到 1，尺寸上就不会有一跳。
     * 第二项不可见时退回桌面版的 0.8
     * @returns 起始缩放，范围 0.5 到 1
     */
    private fun enterStartScale(): Float {
        val second = secondLineView()
        val secondSize = (second as? TextView)?.textSize ?: 0f
        if (second.visibility == View.VISIBLE && tvCurrent.textSize > 0f && secondSize > 0f) {
            return (secondSize / tvCurrent.textSize).coerceIn(0.5f, 1f)
        }
        return NEXT_LINE_SCALE
    }

    /**
     * 设置入场视图的主轴位移、缩放与透明度
     * @param view - 入场视图
     * @param offset - 沿主轴的位移，正值表示朝后续槽位方向
     * @param scale - 缩放，横竖两轴同值
     * @param alpha - 不透明度
     */
    private fun applyEnterState(view: View, offset: Float, scale: Float, alpha: Float) {
        applyLineOffset(view, offset)
        view.scaleX = scale
        view.scaleY = scale
        view.alpha = alpha
    }

    /** 复位视图的过渡属性 */
    private fun resetLineTransforms(view: View) {
        view.translationX = 0f
        view.translationY = 0f
        view.scaleX = 1f
        view.scaleY = 1f
        view.alpha = 1f
    }

    /**
     * 单轴三次贝塞尔求值，端点固定为 0 与 1
     * @param t - 曲线参数 0-1
     * @param p1 - 第一个控制点
     * @param p2 - 第二个控制点
     * @returns 该参数下的曲线值
     */
    private fun bezier(t: Float, p1: Float, p2: Float): Float {
        val inv = 1f - t
        return 3f * inv * inv * t * p1 + 3f * inv * t * t * p2 + t * t * t
    }

    /**
     * 桌面版切句的缓动：cubic-bezier(0.55, 0, 0.1, 1)
     *
     * CSS 的缓动是「先由横轴进度解出曲线参数，再取纵轴值」，这里同样二分求解，
     * 起步快、尾段慢，落位时有「滚动定格」的手感
     * @param progress - 线性进度 0-1
     * @returns 缓动后的进度
     */
    private fun lineEasing(progress: Float): Float {
        var low = 0f
        var high = 1f
        var t = progress
        repeat(LINE_EASE_STEPS) {
            t = (low + high) / 2f
            if (bezier(t, LINE_EASE_X1, LINE_EASE_X2) < progress) low = t else high = t
        }
        return bezier(t, LINE_EASE_Y1, LINE_EASE_Y2)
    }

    /**
     * sp 换算成 px，随系统字号缩放
     * @param sp - 字号，单位 sp
     * @returns 像素值
     */
    private fun spToPx(sp: Float): Float =
        TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_SP,
            sp,
            appContext.resources.displayMetrics,
        )

    /**
     * 横排渲染：当前行按像素比例推进，翻译单独一行，下一行留空
     * @param line - 当前行
     * @param ratio - 已播放比例 0-1
     */
    private fun renderHorizontal(line: OverlayLine, ratio: Float) {
        tvCurrent.vertical = false
        tvCurrent.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.fontSize)
        // 换行时只排版一次，行内推进由 ProgressTextView 按像素裁剪，不再改动文本
        tvCurrent.text = line.text
        // 新的一句从行首开始显示，滚动基准跟着归零
        tvCurrent.resetScroll()
        tvCurrent.setPlayedRatio(ratio)
        val translated = line.translation
        if (style.showTranslation && translated.isNotEmpty()) {
            tvTranslation.text = translated
            tvTranslation.visibility = View.VISIBLE
            tvTranslation.resetScroll()
        } else {
            tvTranslation.text = ""
            tvTranslation.visibility = View.GONE
            tvTranslation.resetScroll()
        }
        // 横排第二行留空是刻意为之：横排双行会与翻译行争夺高度，本次只在竖排做双列，勿当 bug 修
        tvNext.text = ""
        tvNext.visibility = View.GONE
    }

    /**
     * 竖排渲染：当前行排成一列逐字染色，第二列优先显示译文，否则显示下一行
     * @param line - 当前行
     * @param nextLine - 下一行，越界时为 null
     * @param ratio - 已播放比例 0-1
     */
    private fun renderVertical(line: OverlayLine, nextLine: OverlayLine?, ratio: Float) {
        val column = OverlayLyricLayoutPolicy.column(line.text, style.fontSize)
        tvCurrent.vertical = true
        tvCurrent.setTextSize(TypedValue.COMPLEX_UNIT_SP, column.fontSizeSp)
        tvCurrent.text = verticalize(column.chars)
        tvCurrent.resetScroll()
        tvCurrent.setPlayedRatio(ratio)

        // 横排译文视图只服务横排，竖排译文与下一句共用第二列
        tvTranslation.text = ""
        tvTranslation.visibility = View.GONE
        tvTranslation.resetScroll()

        val second = OverlayLyricLayoutPolicy.secondColumn(
            translation = line.translation,
            nextLineText = nextLine?.text,
            showTranslation = style.showTranslation,
            doubleLine = style.doubleLine,
            configuredFontSizeSp = style.fontSize,
        )
        if (second == null) {
            tvNext.text = ""
            tvNext.visibility = View.GONE
            tvNext.scrollEnabled = false
            tvNext.resetScroll()
            return
        }
        // 译文与下一句共用槽位和用户字号，只有译文需要滚动视口展示长内容
        tvNext.scrollEnabled = second.isTranslation && verticalViewportPx() > 0
        tvNext.setTextSize(TypedValue.COMPLEX_UNIT_SP, second.column.fontSizeSp)
        tvNext.setTextColor(nextLineColorInt)
        tvNext.text = verticalize(second.column.chars)
        tvNext.visibility = View.VISIBLE
        tvNext.resetScroll()
        tvNext.setPlayedRatio(if (second.isTranslation) ratio else 0f)
    }

    /**
     * 把字符序列排成竖排文本，逐字换行
     * @param chars - 去空白后的字符序列
     * @returns 可直接赋给 TextView 的竖排文本
     */
    private fun verticalize(chars: List<Char>): String = chars.joinToString("\n")

    /** 无歌词或尚未开始时显示歌曲信息占位，竖排时歌名与作者各占一列 */
    private fun renderPlaceholder() {
        tvTranslation.text = ""
        tvTranslation.visibility = View.GONE
        tvNext.scrollEnabled = false
        tvNext.resetScroll()
        if (style.vertical) {
            tvCurrent.vertical = true
            val titleColumn = OverlayLyricLayoutPolicy.column(title.ifBlank { DEFAULT_TITLE }, style.fontSize)
            tvCurrent.setTextSize(TypedValue.COMPLEX_UNIT_SP, titleColumn.fontSizeSp)
            tvCurrent.setTextColor(unplayedColorInt)
            tvCurrent.text = verticalize(titleColumn.chars)
            tvCurrent.resetScroll()
            tvCurrent.setPlayedRatio(0f)
            val artistChars = OverlayLyricLayoutPolicy.column(artist, style.fontSize).chars
            if (artistChars.isEmpty()) {
                tvNext.text = ""
                tvNext.visibility = View.GONE
            } else {
                tvNext.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.fontSize)
                tvNext.setTextColor(nextLineColorInt)
                tvNext.text = verticalize(artistChars)
                tvNext.visibility = View.VISIBLE
            }
            return
        }
        tvCurrent.vertical = false
        tvCurrent.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.fontSize)
        tvCurrent.text = title.ifBlank { DEFAULT_TITLE }
        tvCurrent.resetScroll()
        tvCurrent.setTextColor(unplayedColorInt)
        tvCurrent.setPlayedRatio(0f)
        tvNext.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.fontSize * 0.74f)
        tvNext.setTextColor(nextLineColorInt)
        tvNext.text = artist
        tvNext.visibility = if (artist.isNotEmpty()) View.VISIBLE else View.GONE
    }

    /**
     * 处理歌词本体上的触摸
     *
     * 只有未锁定时才会收到事件：锁定态整窗 `FLAG_NOT_TOUCHABLE`，落在歌词上的触摸全部落到
     * 下层应用。按下即开始长按计时，位移超过拖动阈值就撤销计时并进入拖动；长按一旦触发就由它
     * 接管本次手势，后续位移与抬手都不再做别的事
     * @param event - 触摸事件
     * @returns 始终为 true，浮窗区域内的触摸都由本视图消费
     */
    override fun onTouchEvent(event: MotionEvent): Boolean {
        val params = windowParams ?: return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downRawX = event.rawX
                downRawY = event.rawY
                startX = params.x
                startY = params.y
                dragging = false
                lockLongPressed = false
                handler.removeCallbacks(longPressAction)
                handler.postDelayed(longPressAction, LOCK_LONG_PRESS_MS)
            }

            MotionEvent.ACTION_MOVE -> {
                // 长按已经加了锁，接下来的位移不属于拖动
                if (lockLongPressed) return true
                val dx = event.rawX - downRawX
                val dy = event.rawY - downRawY
                if (!dragging && abs(dx) + abs(dy) > dp(DRAG_SLOP_DP)) {
                    // 手指开始滑动就不该再算长按，否则拖到一半弹胶囊会让人以为拖不动
                    handler.removeCallbacks(longPressAction)
                    startDrag()
                }
                if (dragging) moveBy(dx, dy)
            }

            MotionEvent.ACTION_UP -> {
                handler.removeCallbacks(longPressAction)
                if (lockLongPressed) {
                    lockLongPressed = false
                    return true
                }
                if (dragging) finishDrag() else handleTap()
            }

            MotionEvent.ACTION_CANCEL -> {
                handler.removeCallbacks(longPressAction)
                lockLongPressed = false
                if (dragging) finishDrag() else lastTapAt = 0L
            }
        }
        return true
    }

    /**
     * 按位移移动窗口，并限制在屏幕范围内
     * @param dx - 相对按下点的横向位移
     * @param dy - 相对按下点的纵向位移
     */
    private fun moveBy(dx: Float, dy: Float) {
        val params = windowParams ?: return
        val screen = appContext.resources.displayMetrics
        val maxX = max(0, (screen.widthPixels - width) / 2)
        val maxY = max(0, screen.heightPixels - height)
        params.x = (startX + dx).toInt().coerceIn(-maxX, maxX)
        params.y = (startY + dy).toInt().coerceIn(0, maxY)
        runCatching { windowManager.updateViewLayout(this, params) }
    }

    /** 结束拖动并持久化位置 */
    private fun finishDrag() {
        dragging = false
        content.scaleX = 1f
        content.scaleY = 1f
        val params = windowParams ?: return
        // 存的是文字外框的位置，与 buildWindowParams 的读取口径一致，换机换字号也不会整体漂移
        prefs.edit().putInt("x", params.x).putInt("y", params.y + hitSlopPx).apply()
    }

    /** 单击立即显示或收起控制条，双击加锁 */
    private fun handleTap() {
        val now = SystemClock.elapsedRealtime()
        if (now - lastTapAt <= DOUBLE_TAP_MS) {
            lastTapAt = 0L
            lockOverlay()
            return
        }
        lastTapAt = now
        logGeometry("tap")
        // 控制条必须立刻出现：之前延后 DOUBLE_TAP_MS 才显示，用户在图标位置上的下一次
        // 点击常常落在还没有显示出来（或已自动隐藏）的歌词本体上，看起来就是「点了图标
        // 却只弹出控制条，按钮没反应」
        // 显隐只认状态位：隐藏时控件是 INVISIBLE，用 visibility 判断会漏掉淡出中的那一帧
        if (controlsVisible) hideControls() else showControls()
    }

    /**
     * 给浮窗加锁并同步回渲染层
     *
     * 加锁后整窗 `FLAG_NOT_TOUCHABLE`，浮窗立刻收不到任何触摸，所以先撤掉长按计时、收起控制条，
     * 再压到系统遮挡透明度阈值以内，最后弹一次胶囊提示用户回 App 内解锁。浮窗自己只能加锁，
     * 解锁由 App 的「锁定窗口」开关或下一次 show() 推下来
     */
    private fun lockOverlay() {
        style = style.copy(locked = true)
        handler.removeCallbacks(longPressAction)
        hideControls()
        syncWindowState()
        logGeometry("locked")
        onLockToggled(true)
        showPill(style.labelLocked.ifBlank { style.labelLock })
    }

    /**
     * 切换横排与竖排
     *
     * 切换后立即重绘，并把新方向回调给渲染层写回设置，保证下次打开沿用
     */
    private fun toggleOrientation() {
        style = style.copy(vertical = !style.vertical)
        applyLayoutMode()
        // 单行与跑马灯只属于横排，切到竖排必须立刻重算，否则会沿用横排的单行测量与跑马灯
        applyMeasureCap()
        syncControlIcons()
        activeIndex = Int.MIN_VALUE
        tick()
        onOrientationToggled(style.vertical)
        handler.removeCallbacks(hideControlsAction)
        handler.postDelayed(hideControlsAction, CONTROLS_VISIBLE_MS)
    }

    /**
     * 弹一次锁定胶囊提示
     *
     * 提示由独立不可触摸的悬浮窗承载，不改歌词窗的尺寸、坐标、平移或滚动状态
     * @param text - 提示文案
     */
    private fun showPill(text: String) {
        if (attached) pill.show(text)
    }

    /** 立即收起独立胶囊提示窗 */
    private fun dismissPillNow() {
        pill.dismissNow()
    }

    private fun showControls() {
        syncControlIcons()
        controlsVisible = true
        // 只切显隐与透明度，绝不动窗口尺寸：浮窗是 wrap_content，控制条一旦从 GONE 变 VISIBLE
        // 就会重新测量，短句时窗口宽度在「歌词宽」与「图标行宽」之间跳变，再配合窗口的
        // CENTER_HORIZONTAL 重力重新居中，看起来就是整窗弹一下
        controls.animate().cancel()
        controls.visibility = View.VISIBLE
        controls.alpha = 0f
        controls.translationY = -dp(CONTROL_FADE_DP)
        controls.animate()
            .alpha(content.alpha)
            .translationY(0f)
            .setDuration(CONTROL_FADE_MS)
            .withEndAction { logGeometry("controls-shown") }
            .start()
        handler.removeCallbacks(hideControlsAction)
        handler.postDelayed(hideControlsAction, CONTROLS_VISIBLE_MS)
    }

    private fun hideControls() {
        handler.removeCallbacks(hideControlsAction)
        if (!controlsVisible && controls.visibility != View.VISIBLE) return
        controlsVisible = false
        controls.animate().cancel()
        controls.animate()
            .alpha(0f)
            .translationY(-dp(CONTROL_FADE_DP))
            .setDuration(CONTROL_FADE_MS)
            // 收尾才置 INVISIBLE：INVISIBLE 不接收触摸，隐藏状态下不会挡住歌词的单击与拖动
            .withEndAction {
                if (!controlsVisible) controls.visibility = View.INVISIBLE
                logGeometry("controls-hidden")
            }
            .start()
    }

    /** 立即把控制条复位成隐身，窗口重新挂载时清掉上一次遗留的透明度与位移 */
    private fun resetControls() {
        controls.animate().cancel()
        controlsVisible = false
        controls.alpha = 0f
        controls.translationY = -dp(CONTROL_FADE_DP)
        controls.visibility = View.INVISIBLE
    }

    /**
     * 打印窗口几何快照
     *
     * 用来证明控制条出现/消失前后窗口的位置与尺寸完全不变，排查「点一下就弹动」的回归
     * @param scene - 场景名，直接写进日志便于对比
     */
    private fun logGeometry(scene: String) {
        val params = windowParams
        val origin = IntArray(2)
        getLocationOnScreen(origin)
        Log.d(
            TAG,
            "geometry $scene view=${width}x${height}@${origin[0]},${origin[1]} " +
                "window=${params?.width}x${params?.height}@${params?.x},${params?.y} " +
                "controls=${controls.width}x${controls.height}/${controls.visibility} " +
                "cap=${capWidthPx()}x${capHeightPx()} slop=$hitSlopPx " +
                "scroll=${tvCurrent.scrollAmount.toInt()} " +
                "tv=${tvCurrent.width}/${tvCurrent.maxWidth} content=${content.width} " +
                "layout=${tvCurrent.layout?.width}x${tvCurrent.layout?.height}/${tvCurrent.lineCount}",
        )
    }

    /**
     * dp 转像素
     * @param value - dp 值
     * @returns 像素值
     */
    private fun dp(value: Float): Float = value * appContext.resources.displayMetrics.density

    /** 浮窗最大宽度，留出屏幕两侧边距 */
    private fun maxWidthPx(): Int = (appContext.resources.displayMetrics.widthPixels * 0.92f).toInt()

    /**
     * 横排宽度上限，单位 px
     *
     * 设置里给的是 dp 且 0 表示不限制，这里再与屏幕可用宽度取小，任何情况下都不会超出屏幕
     * @returns 上限像素，0 表示不限制
     */
    private fun capWidthPx(): Int {
        if (style.maxWidth <= 0) return 0
        return min(dp(style.maxWidth.toFloat()).toInt(), maxWidthPx())
    }

    /**
     * 竖排高度上限，单位 px
     * @returns 上限像素，0 表示不限制
     */
    private fun capHeightPx(): Int {
        if (style.maxHeight <= 0) return 0
        val screenHeight = appContext.resources.displayMetrics.heightPixels
        return min(dp(style.maxHeight.toFloat()).toInt(), (screenHeight * 0.84f).toInt())
    }

    /**
     * 竖排列高视口，单位 px
     * @returns 用户设置的列高上限，未设置时用屏幕高度的 84%，长句在该视口内滚动
     */
    private fun verticalViewportPx(): Int = OverlayLyricLayoutPolicy.viewportPx(
        capHeightPx(),
        appContext.resources.displayMetrics.heightPixels,
    )

    /**
     * 生成圆角背景
     * @param color - 填充颜色
     * @param radiusDp - 圆角半径（dp）
     * @returns 圆角矩形 drawable
     */
    private fun roundedBackground(color: Int, radiusDp: Float): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(radiusDp)
            setColor(color)
        }

    /**
     * 给颜色换一个不透明度
     * @param color - 原始颜色
     * @param ratio - 目标不透明度相对原值的比例，0-1
     * @returns 只改了 alpha 的颜色值
     */
    private fun withAlpha(color: Int, ratio: Float): Int = Color.argb(
        (Color.alpha(color) * ratio).toInt(),
        Color.red(color),
        Color.green(color),
        Color.blue(color),
    )

    /**
     * 解析 `#RRGGBB` 与 `rgb()/rgba()` 两种颜色写法
     * @param value - 颜色字符串
     * @param fallback - 解析失败时的兜底颜色
     * @returns ARGB 颜色值
     */
    private fun parseColor(value: String, fallback: Int): Int {
        val text = value.trim()
        if (text.isEmpty()) return fallback
        if (text.startsWith("#")) {
            return runCatching { Color.parseColor(text) }.getOrDefault(fallback)
        }
        val match = COLOR_PATTERN.find(text) ?: return fallback
        val red = match.groupValues[1].toIntOrNull() ?: return fallback
        val green = match.groupValues[2].toIntOrNull() ?: return fallback
        val blue = match.groupValues[3].toIntOrNull() ?: return fallback
        val alphaText = match.groupValues[4]
        val alpha = if (alphaText.isEmpty()) 1f else alphaText.toFloatOrNull() ?: 1f
        return Color.argb(
            (alpha.coerceIn(0f, 1f) * 255).toInt(),
            red.coerceIn(0, 255),
            green.coerceIn(0, 255),
            blue.coerceIn(0, 255),
        )
    }
}

/** `rgb()` 与 `rgba()` 颜色写法 */
private val COLOR_PATTERN = Regex(
    "^rgba?\\(\\s*(\\d{1,3})\\s*,\\s*(\\d{1,3})\\s*,\\s*(\\d{1,3})\\s*(?:,\\s*([\\d.]+)\\s*)?\\)$",
)

/**
 * 主行槽位：主行与切句叠层叠在同一个位置上
 *
 * 槽位尺寸只由主行决定。叠层里的旧主行可能比新主行宽，可它只在过渡的 400ms 内存在，
 * 让它参与测量会让 `wrap_content` 的浮窗先变宽再缩回去，因此测量与布局都由本类自己算
 */
private class LineStage(context: Context) : FrameLayout(context) {
    /** 切句过渡里承接旧主行的视图，不参与槽位尺寸计算 */
    var overlay: View? = null

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val main = getChildAt(0)
        measureChild(main, widthMeasureSpec, heightMeasureSpec)
        setMeasuredDimension(main.measuredWidth, main.measuredHeight)
        val film = overlay ?: return
        if (film.visibility != View.VISIBLE) return
        measureChild(film, widthMeasureSpec, heightMeasureSpec)
    }

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        val main = getChildAt(0)
        main.layout(0, 0, measuredWidth, measuredHeight)
        val film = overlay ?: return
        if (film.visibility != View.VISIBLE) return
        // 叠层按主行的文字对齐方式贴边，旧行比新行宽时左右才不会错位
        val gravity = (main as? TextView)?.gravity ?: Gravity.START
        val left = when (gravity and Gravity.HORIZONTAL_GRAVITY_MASK) {
            Gravity.RIGHT, Gravity.END -> measuredWidth - film.measuredWidth
            Gravity.CENTER_HORIZONTAL -> (measuredWidth - film.measuredWidth) / 2
            else -> 0
        }
        film.layout(left, 0, left + film.measuredWidth, film.measuredHeight)
    }
}
