package com.splayer.next.plugins

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.splayer.next.overlay.CachedOverlayTimeline
import com.splayer.next.overlay.LyricOverlayView
import com.splayer.next.overlay.LyricOverlayCache
import com.splayer.next.overlay.OverlayLine
import com.splayer.next.overlay.OverlayStyle

/**
 * 桌面歌词浮窗插件
 *
 * 渲染层只负责把当前歌词、样式与播放锚点推下来，浮窗的全部绘制、计时、拖动与锁定
 * 都在原生侧完成，因此应用退到后台后歌词依然可以继续滚动
 */
@CapacitorPlugin(name = "SplayerLyricOverlay")
class SplayerLyricOverlayPlugin : Plugin() {
    /** 日志标签 */
    private companion object {
        private const val TAG = "SplayerLyricOverlay"
    }

    /** 浮窗实例，惰性创建，隐藏后保留样式与位置 */
    private var overlay: LyricOverlayView? = null

    /** 按媒体项归属键保存当前曲与预置窗口的未来歌词 */
    private val timelines = LyricOverlayCache()

    /** 原生切歌监听，插件销毁时注销 */
    private var removePlaybackObserver: (() -> Unit)? = null

    /** 原生预取歌词时间轴更新监听，插件销毁时注销 */
    private var removeNativeLyricObserver: (() -> Unit)? = null

    /** 上一次上报的悬浮窗权限状态，用于回到前台时判断是否变化 */
    private var permissionGranted = false

    /**
     * 判断是否已获得「显示在其他应用上层」权限
     * @param call - 当前调用，返回 boolean 型 granted
     */
    @PluginMethod
    fun hasPermission(call: PluginCall) {
        permissionGranted = Settings.canDrawOverlays(context)
        call.resolve(JSObject().put("granted", permissionGranted))
    }

    /**
     * 打开系统悬浮窗权限设置页
     *
     * 系统页不会回调结果，这里只返回当前状态，真正的结果由 `handleOnResume` 上报
     * @param call - 当前调用，返回 boolean 型 granted
     */
    @PluginMethod
    fun requestPermission(call: PluginCall) {
        if (Settings.canDrawOverlays(context)) {
            permissionGranted = true
            call.resolve(JSObject().put("granted", true))
            return
        }
        val current = bridge.activity ?: run {
            call.reject("当前没有可用的页面")
            return
        }
        val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:" + context.packageName),
        )
        runCatching { current.startActivity(intent) }
            .onSuccess {
                permissionGranted = false
                call.resolve(JSObject().put("granted", false))
            }
            .onFailure { error ->
                call.reject("无法打开悬浮窗权限设置页：${error.message ?: error.javaClass.simpleName}")
            }
    }

    /**
     * 显示浮窗
     * @param call - 当前调用，返回 ok 与失败原因 error
     */
    @PluginMethod
    fun show(call: PluginCall) {
        bridge.executeOnMainThread {
            if (!Settings.canDrawOverlays(context)) {
                call.resolve(JSObject().put("ok", false).put("error", "overlay-permission"))
                return@executeOnMainThread
            }
            val added = ensureOverlay().show()
            applyCurrentTimeline()
            if (!added) {
                // show() 失败后权限可能刚被系统回收，此时仍报 window-rejected 会让渲染层
                // 跳过授权引导（那条分支没有任何提示），所以按最新权限状态决定失败原因
                val error =
                    if (Settings.canDrawOverlays(context)) "window-rejected" else "overlay-permission"
                Log.w(TAG, "浮窗显示失败：$error")
                call.resolve(JSObject().put("ok", false).put("error", error))
                return@executeOnMainThread
            }
            // 浮窗每次打开都是解锁状态，这里把解锁结果写回渲染层；否则渲染层会用上次
            // 保存的 locked 再推一次样式，刚打开的浮窗立刻又变回锁定、整窗点都点不动
            notifyListeners("lockChanged", JSObject().put("locked", false))
            call.resolve(JSObject().put("ok", true))
        }
    }

    /**
     * 移除浮窗
     * @param call - 当前调用
     */
    @PluginMethod
    fun hide(call: PluginCall) {
        bridge.executeOnMainThread {
            overlay?.hide()
            call.resolve()
        }
    }

    /**
     * 查询浮窗是否正在显示
     * @param call - 当前调用，返回 boolean 型 showing
     */
    @PluginMethod
    fun isShowing(call: PluginCall) {
        bridge.executeOnMainThread {
            call.resolve(JSObject().put("showing", overlay?.isShowing == true))
        }
    }

    /**
     * 下发当前曲歌词
     *
     * 带 itemKey 时按原生当前归属校验，迟到的旧曲快照只进入有界缓存而不覆盖浮窗；
     * 旧版调用未带 itemKey 时保持直接更新
     * @param call - 当前调用，lines 为歌词行数组，itemKey 为归属键，title 与 artist 用于无歌词占位
     */
    @PluginMethod
    fun setLines(call: PluginCall) {
        bridge.executeOnMainThread {
            val timeline = readTimeline(call)
            val itemKey = call.getString("itemKey").orEmpty()
            if (itemKey.isEmpty()) {
                overlay?.updateLines(
                    next = timeline.lines,
                    songTitle = timeline.title,
                    songArtist = timeline.artist,
                )
                call.resolve()
                return@executeOnMainThread
            }
            timelines.put(itemKey, timeline)
            val currentKey = SplayerPlayerBridge.playbackItemSnapshot()?.itemKey.orEmpty()
            if (currentKey.isNotEmpty() && currentKey != itemKey) {
                call.resolve()
                return@executeOnMainThread
            }
            overlay?.updateLines(timeline.lines, timeline.title, timeline.artist)
            call.resolve()
        }
    }

    /**
     * 预取未来曲目的歌词
     *
     * 只写缓存；若原生已切到该曲目则立即更新浮窗，避免预取回包晚于后台切歌
     * @param call - 当前调用，itemKey 为窗口项归属键，lines/title/artist 为完整时间轴
     */
    @PluginMethod
    fun prefetchLines(call: PluginCall) {
        bridge.executeOnMainThread {
            val itemKey = call.getString("itemKey").orEmpty().ifEmpty {
                call.resolve()
                return@executeOnMainThread
            }
            val timeline = readTimeline(call)
            timelines.put(itemKey, timeline)
            if (SplayerPlayerBridge.playbackItemSnapshot()?.itemKey == itemKey) {
                overlay?.updateLines(timeline.lines, timeline.title, timeline.artist)
            }
            call.resolve()
        }
    }

    /**
     * 清空歌词缓存
     *
     * 歌词格式、翻译等偏好变化或停止桌面歌词时调用，下一次下发会重新建立当前曲时间轴
     * @param call - 当前调用
     */
    @PluginMethod
    fun clearLyricCache(call: PluginCall) {
        bridge.executeOnMainThread {
            timelines.clear()
            overlay?.updateLines(emptyList(), "", "")
            call.resolve()
        }
    }

    /**
     * 把原生请求里的歌词字段解析成时间轴快照
     * @param call - 包含 lines、title 与 artist 的插件调用
     * @returns 按起始时间排序的歌词快照
     */
    private fun readTimeline(call: PluginCall): CachedOverlayTimeline {
        val raw = call.getArray("lines")
        val parsed = mutableListOf<OverlayLine>()
        if (raw != null) {
            for (index in 0 until raw.length()) {
                val item = raw.optJSONObject(index) ?: continue
                val text = item.optString("text").trim()
                if (text.isEmpty()) continue
                parsed.add(
                    OverlayLine(
                        startTime = item.optLong("start", 0L),
                        endTime = item.optLong("end", 0L),
                        text = text,
                        translation = item.optString("translation").trim(),
                    ),
                )
            }
        }
        return CachedOverlayTimeline(
            lines = parsed.sortedBy { it.startTime },
            title = call.getString("title").orEmpty(),
            artist = call.getString("artist").orEmpty(),
        )
    }

    /**
     * 按原生当前媒体项的归属键刷新浮窗
     *
     * 当前项没有预取时间轴时清空上一首的歌词，保留现有曲名展示
     */
    private fun applyCurrentTimeline() {
        val itemKey = SplayerPlayerBridge.playbackItemSnapshot()?.itemKey.orEmpty()
        if (itemKey.isEmpty()) return
        val view = overlay ?: return
        val timeline = timelines.get(itemKey) ?: nativeFallbackTimeline(itemKey)
        if (timeline == null) {
            view.updateLines(
                next = emptyList(),
                songTitle = "",
                songArtist = "",
            )
            return
        }
        view.updateLines(timeline.lines, timeline.title, timeline.artist)
    }

    /**
     * 把播放器服务里的原生预取时间轴转换为浮窗缓存格式
     *
     * 仅在渲染层尚未下发该播放项的浮窗歌词时兜底，背景行不参与浮窗滚动，
     * 偏移按渲染层口径直接折算进时间
     * @param itemKey - 播放项归属键
     * @returns 浮窗时间轴，服务侧没有可用歌词时为 null
     */
    private fun nativeFallbackTimeline(itemKey: String): CachedOverlayTimeline? {
        val timeline = SplayerPlayerBridge.nativeNotificationLyricTimeline(itemKey) ?: return null
        val (title, artist) = SplayerPlayerBridge.currentTrackDisplayForOverlay()
        return buildNativeOverlayTimeline(timeline, title, artist)
    }

    override fun load() {
        super.load()
        removePlaybackObserver?.invoke()
        removePlaybackObserver = SplayerPlayerBridge.addPlaybackItemObserver {
            bridge.executeOnMainThread { applyCurrentTimeline() }
        }
        removeNativeLyricObserver?.invoke()
        removeNativeLyricObserver = SplayerPlayerBridge.addNativeLyricObserver {
            bridge.executeOnMainThread { applyCurrentTimeline() }
        }
    }

    /**
     * 下发样式快照
     * @param call - 当前调用，参数与 `OverlayStyle` 字段同名
     */
    @PluginMethod
    fun setStyle(call: PluginCall) {
        bridge.executeOnMainThread {
            val view = overlay ?: run {
                call.resolve()
                return@executeOnMainThread
            }
            view.applyStyle(
                OverlayStyle(
                    fontSize = call.getFloat("fontSize") ?: 24f,
                    fontWeight = call.getInt("fontWeight") ?: 600,
                    playedColor = call.getString("playedColor").orEmpty(),
                    unplayedColor = call.getString("unplayedColor").orEmpty(),
                    strokeColor = call.getString("strokeColor").orEmpty(),
                    backgroundMask = call.getBoolean("backgroundMask", false) ?: false,
                    backgroundMaskColor = call.getString("backgroundMaskColor").orEmpty(),
                    doubleLine = call.getBoolean("doubleLine", true) ?: true,
                    showTranslation = call.getBoolean("showTranslation", true) ?: true,
                    align = call.getString("align").orEmpty(),
                    opacity = call.getFloat("opacity") ?: 1f,
                    wordByWord = call.getBoolean("wordByWord", true) ?: true,
                    animation = call.getBoolean("animation", true) ?: true,
                    locked = call.getBoolean("locked", false) ?: false,
                    labelLock = call.getString("labelLock").orEmpty(),
                    labelClose = call.getString("labelClose").orEmpty(),
                    vertical = call.getBoolean("vertical", false) ?: false,
                    labelOrientation = call.getString("labelOrientation").orEmpty(),
                    labelLocked = call.getString("labelLocked").orEmpty(),
                    maxWidth = call.getInt("maxWidth") ?: 0,
                    maxHeight = call.getInt("maxHeight") ?: 0,
                ),
            )
            call.resolve()
        }
    }

    /**
     * 读取逐字推进的帧统计，用于量化掉帧比例
     * @param call - 当前调用，参数 reset 为 true 时读完清零
     */
    @PluginMethod
    fun getPerfStats(call: PluginCall) {
        bridge.executeOnMainThread {
            val view = overlay ?: run {
                call.resolve(JSObject().put("available", false))
                return@executeOnMainThread
            }
            val stats = view.perfStats(call.getBoolean("reset", false) ?: false)
            call.resolve(
                JSObject()
                    .put("available", true)
                    .put("frames", stats.frames)
                    .put("jankFrames", stats.jankFrames)
                    .put("textUpdates", stats.textUpdates)
                    .put("lineUpdates", stats.lineUpdates),
            )
        }
    }

    /**
     * 锚定播放进度，浮窗内部按播放速度自行插值
     * @param call - 当前调用，参数 position 毫秒、playing 与 speed
     */
    @PluginMethod
    fun setPlayback(call: PluginCall) {
        bridge.executeOnMainThread {
            val view = overlay ?: run {
                call.resolve()
                return@executeOnMainThread
            }
            view.updatePlayback(
                position = (call.getDouble("position") ?: 0.0).toLong(),
                playing = call.getBoolean("playing", false) ?: false,
                speed = call.getFloat("speed") ?: 1f,
            )
            call.resolve()
        }
    }

    override fun handleOnResume() {
        val granted = Settings.canDrawOverlays(context)
        if (granted != permissionGranted) {
            permissionGranted = granted
            notifyListeners("permissionChanged", JSObject().put("granted", granted))
        }
        super.handleOnResume()
    }

    override fun handleOnDestroy() {
        removePlaybackObserver?.invoke()
        removePlaybackObserver = null
        removeNativeLyricObserver?.invoke()
        removeNativeLyricObserver = null
        timelines.clear()
        overlay?.release()
        super.handleOnDestroy()
    }

    /** 惰性创建浮窗，回调直接转成渲染层事件 */
    private fun ensureOverlay(): LyricOverlayView =
        overlay ?: LyricOverlayView(
            appContext = context.applicationContext,
            onLockToggled = { locked ->
                notifyListeners("lockChanged", JSObject().put("locked", locked))
            },
            onCloseTapped = {
                overlay?.hide()
                notifyListeners("closed", JSObject())
            },
            onOrientationToggled = { vertical ->
                notifyListeners("orientationChanged", JSObject().put("vertical", vertical))
            },
        ).also { view ->
            // 渲染层的重锚在后台会被限流，浮窗直接从这里取播放服务的真实位置
            view.playbackSource = { SplayerPlayerBridge.service?.playbackSample() }
            overlay = view
        }
}

/**
 * 把通知栏时间轴转换为浮窗兜底时间轴
 *
 * 背景行不参与浮窗滚动，偏移按渲染层口径直接折算进时间，缺失翻译时保留空串
 * @param timeline - 播放器服务保存的通知栏时间轴
 * @param title - 当前曲目名称
 * @param artist - 当前曲目歌手
 * @returns 浮窗时间轴，没有可展示行时为 null
 */
internal fun buildNativeOverlayTimeline(
    timeline: NotificationLyricTimeline,
    title: String,
    artist: String,
): CachedOverlayTimeline? {
    val offsetMs = timeline.offsetMs
    val lines = timeline.marks.asSequence()
        .filter { !it.isBackground }
        .map { mark ->
            OverlayLine(
                startTime = mark.startTime - offsetMs,
                endTime = mark.endTime - offsetMs,
                text = mark.text,
                translation = if (mark.translatedText != mark.text) mark.translatedText else "",
            )
        }
        .filter { it.text.isNotEmpty() }
        .toList()
    if (lines.isEmpty()) return null
    return CachedOverlayTimeline(lines = lines, title = title, artist = artist)
}
