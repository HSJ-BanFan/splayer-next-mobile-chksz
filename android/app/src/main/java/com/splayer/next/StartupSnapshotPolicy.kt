package com.splayer.next

import android.graphics.Bitmap
import android.os.Handler
import android.util.Log
import android.view.PixelCopy
import android.view.View
import android.view.Window

/** 快照按屏幕一半分辨率保存，过渡帧不需要细节，也避免后台长期占着整屏内存 */
internal const val SNAPSHOT_SCALE = 2

/** 快照抓取的日志标签，与界面进程日志保持一致 */
private const val STARTUP_SNAPSHOT_TAG = "SplayerKeepalive"

/**
 * 抓取启动快照前的窗口状态
 * @param hasWindow - Activity 是否持有窗口
 * @param decorAttached - DecorView 是否已附着到窗口
 * @param hasWindowToken - DecorView 是否已拿到窗口令牌
 * @param decorVisible - DecorView 是否可见
 * @param width - DecorView 宽度（px）
 * @param height - DecorView 高度（px）
 */
internal data class StartupSnapshotProbe(
    val hasWindow: Boolean,
    val decorAttached: Boolean,
    val hasWindowToken: Boolean,
    val decorVisible: Boolean,
    val width: Int,
    val height: Int,
) {
    /** 窗口已挂好、可见且尺寸有效时才允许分配位图并发起 PixelCopy */
    val canCapture: Boolean
        get() = hasWindow &&
            decorAttached &&
            hasWindowToken &&
            decorVisible &&
            width > 0 &&
            height > 0
}

/**
 * 探测窗口当前是否具备抓取条件
 * 说明：只用 peekDecorView 读取已有 DecorView，不为探测强行创建；HyperOS 在 onPause 瞬间可能已拆掉窗口表面
 * @param window - Activity 窗口，可能为空
 * @returns 窗口状态探测结果
 */
internal fun probeStartupSnapshot(window: Window?): StartupSnapshotProbe {
    val decor = window?.peekDecorView()
    return StartupSnapshotProbe(
        hasWindow = window != null,
        decorAttached = decor != null && decor.isAttachedToWindow,
        hasWindowToken = decor != null && decor.windowToken != null,
        decorVisible = decor != null && decor.visibility == View.VISIBLE,
        width = decor?.width ?: 0,
        height = decor?.height ?: 0,
    )
}

/**
 * 缩小后的快照尺寸
 * @param width - 目标宽度（px）
 * @param height - 目标高度（px）
 */
internal data class SnapshotDimensions(val width: Int, val height: Int)

/**
 * 计算缩小后的快照尺寸
 * 说明：宽高至少保留 1px，否则 1px 画面按一半缩放得到 0，Bitmap.createScaledBitmap 会直接抛异常
 * @param width - 原图宽度
 * @param height - 原图高度
 * @param scale - 缩小倍数
 * @returns 缩放后的尺寸
 */
internal fun scaledSnapshotSize(
    width: Int,
    height: Int,
    scale: Int = SNAPSHOT_SCALE,
): SnapshotDimensions = SnapshotDimensions(
    width = maxOf(1, width / scale),
    height = maxOf(1, height / scale),
)

/**
 * 启动快照帧抽象
 * 说明：把 Bitmap 的尺寸、回收、缩放操作隔离出来，抓取流程可在纯 JVM 单测里用假帧验证
 */
internal interface StartupSnapshotFrame {
    /** 帧宽度（px） */
    val width: Int

    /** 帧高度（px） */
    val height: Int

    /** 是否已回收 */
    val isRecycled: Boolean

    /** 回收本帧占用的内存 */
    fun recycle()

    /**
     * 生成指定尺寸的缩小帧
     * @param width - 目标宽度
     * @param height - 目标高度
     * @returns 缩小后的新帧，原帧仍由调用方回收
     */
    fun scale(width: Int, height: Int): StartupSnapshotFrame
}

/** Android 位图帧，封装真实 Bitmap 操作 */
private class AndroidSnapshotFrame(val bitmap: Bitmap) : StartupSnapshotFrame {
    override val width: Int
        get() = bitmap.width

    override val height: Int
        get() = bitmap.height

    override val isRecycled: Boolean
        get() = bitmap.isRecycled

    override fun recycle() {
        bitmap.recycle()
    }

    override fun scale(width: Int, height: Int): StartupSnapshotFrame {
        val scaled = Bitmap.createScaledBitmap(bitmap, width, height, true)
        // 尺寸未变时 createScaledBitmap 可能直接返回原图，不能误当成新帧回收
        return if (scaled === bitmap) this else AndroidSnapshotFrame(scaled)
    }
}

/**
 * 启动快照仓库
 * 说明：快照要跨 Activity 实例保留，界面重建时新实例才能用旧画面盖住首帧白屏
 */
internal class StartupSnapshotStore {
    /** 当前保存的快照帧 */
    var snapshot: StartupSnapshotFrame? = null
}

/**
 * 启动快照抓取控制器
 * 说明：负责窗口可用性探测、安全分配与 PixelCopy 请求、回调状态校验和失败回收；
 * 任何窗口表面或位图异常只记日志并清掉旧快照，绝不能从 onPause 抛出去终止后台播放
 * @param store - 跨 Activity 实例保存快照的仓库
 * @param probe - 读取当前窗口状态
 * @param allocate - 按尺寸分配可写入的帧
 * @param request - 发起异步抓取，结果通过回调返回 PixelCopy 结果码
 * @param isTargetAlive - Activity 是否仍可接收回调（未销毁、未结束）
 * @param hasActiveMask - 当前是否挂着使用快照的遮罩
 * @param warn - 警告日志输出
 * @param scale - 快照缩小倍数
 */
class StartupSnapshotController internal constructor(
    private val store: StartupSnapshotStore,
    private val probe: () -> StartupSnapshotProbe,
    private val allocate: (width: Int, height: Int) -> StartupSnapshotFrame,
    private val request: (frame: StartupSnapshotFrame, onResult: (Int) -> Unit) -> Unit,
    private val isTargetAlive: () -> Boolean,
    private val hasActiveMask: () -> Boolean,
    private val warn: (String) -> Unit,
    private val scale: Int = SNAPSHOT_SCALE,
) {
    /**
     * 抓取当前界面快照
     * 说明：遮罩还挂着或窗口尚不可用时直接跳过；抓取失败不向外抛异常
     */
    fun capture() {
        if (hasActiveMask()) {
            return
        }
        val state = probe()
        if (!state.canCapture) {
            return
        }
        var frame: StartupSnapshotFrame? = null
        try {
            val allocated = allocate(state.width, state.height)
            frame = allocated
            request(allocated) { result -> onCaptureResult(allocated, result) }
        } catch (error: IllegalArgumentException) {
            handleFailure(frame, error)
        } catch (error: IllegalStateException) {
            handleFailure(frame, error)
        }
    }

    /**
     * 读取当前快照对应的 Android 位图，供遮罩显示
     * @returns 可显示的位图，没有或已回收时为 null
     */
    fun currentBitmap(): Bitmap? {
        val current = store.snapshot as? AndroidSnapshotFrame ?: return null
        return if (current.isRecycled) null else current.bitmap
    }

    /**
     * 读取当前保存的快照帧
     * @returns 当前快照帧，没有时为 null
     */
    internal fun currentSnapshot(): StartupSnapshotFrame? = store.snapshot

    /**
     * 安全释放启动快照
     * 说明：遮罩还持有位图时不能回收，等 dismissStartupMask 撤掉遮罩后再释放
     */
    fun recycleStartupSnapshot() {
        if (hasActiveMask()) {
            return
        }
        val current = store.snapshot ?: return
        store.snapshot = null
        if (!current.isRecycled) {
            current.recycle()
        }
    }

    /**
     * 处理 PixelCopy 异步结果
     * @param frame - 本次分配并等待写入的帧
     * @param result - PixelCopy 结果码
     */
    private fun onCaptureResult(frame: StartupSnapshotFrame, result: Int) {
        if (frame.isRecycled || !isTargetAlive() || hasActiveMask()) {
            recycleFrame(frame)
            return
        }
        if (result != PixelCopy.SUCCESS) {
            warn("界面快照抓取失败 result=$result")
            recycleFrame(frame)
            recycleStartupSnapshot()
            return
        }
        storeStartupSnapshot(frame)
    }

    /**
     * 缩小并保存快照
     * @param frame - PixelCopy 写入的整屏帧，本方法负责回收
     */
    private fun storeStartupSnapshot(frame: StartupSnapshotFrame) {
        val size = scaledSnapshotSize(frame.width, frame.height, scale)
        val scaled = frame.scale(size.width, size.height)
        if (scaled !== frame) {
            recycleFrame(frame)
        }
        val previous = store.snapshot
        store.snapshot = scaled
        if (previous != null && previous !== scaled && !previous.isRecycled) {
            previous.recycle()
        }
    }

    /**
     * 分配或请求失败时回收已分配帧并清掉旧快照
     * @param frame - 可能已分配的帧
     * @param error - 捕获到的窗口或位图异常
     */
    private fun handleFailure(frame: StartupSnapshotFrame?, error: RuntimeException) {
        warn("界面快照抓取失败 ${error.javaClass.simpleName}: ${error.message}")
        if (frame != null) {
            recycleFrame(frame)
        }
        recycleStartupSnapshot()
    }

    /**
     * 回收帧，已回收时跳过
     * @param frame - 待回收的帧
     */
    private fun recycleFrame(frame: StartupSnapshotFrame) {
        if (!frame.isRecycled) {
            frame.recycle()
        }
    }

    companion object {
        /** 进程内共享的快照仓库，Activity 重建后仍能取到旧界面抓下的画面 */
        private val sharedStore = StartupSnapshotStore()

        /**
         * 创建连接真实窗口与 PixelCopy 的控制器
         * @param windowProvider - 提供当前 Activity 窗口
         * @param handler - 接收 PixelCopy 回调的主线程 Handler
         * @param isTargetAlive - Activity 是否未销毁且未结束
         * @param hasActiveMask - 当前是否已挂载快照遮罩
         * @returns 控制器实例
         */
        @JvmStatic
        fun android(
            windowProvider: () -> Window?,
            handler: Handler,
            isTargetAlive: () -> Boolean,
            hasActiveMask: () -> Boolean,
        ): StartupSnapshotController = StartupSnapshotController(
            store = sharedStore,
            probe = { probeStartupSnapshot(windowProvider()) },
            allocate = { width, height ->
                AndroidSnapshotFrame(Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888))
            },
            request = { frame, onResult ->
                val window = windowProvider() ?: throw IllegalStateException("窗口已释放")
                val bitmap = (frame as AndroidSnapshotFrame).bitmap
                PixelCopy.request(
                    window,
                    bitmap,
                    PixelCopy.OnPixelCopyFinishedListener { result -> onResult(result) },
                    handler,
                )
            },
            isTargetAlive = isTargetAlive,
            hasActiveMask = hasActiveMask,
            warn = { message -> Log.w(STARTUP_SNAPSHOT_TAG, message) },
        )
    }
}
