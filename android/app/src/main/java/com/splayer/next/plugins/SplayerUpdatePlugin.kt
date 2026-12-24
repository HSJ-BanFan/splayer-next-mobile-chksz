package com.splayer.next.plugins

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.File
import java.io.IOException

private const val TAG = "SplayerUpdatePlugin"
private const val UPDATE_DIR = "updates"

/**
 * 应用内更新的原生侧入口：下载状态查询、启动下载、拉起安装器、通知点击唤起
 */
@CapacitorPlugin(name = "SplayerUpdate")
class SplayerUpdatePlugin : Plugin() {
    private val mainHandler = Handler(Looper.getMainLooper())

    companion object {
        const val EVENT_PROGRESS = "progress"
        const val EVENT_OPEN_PROGRESS = "openProgress"

        /** 通知点击回传到 Activity 的标记，MainActivity 收到后转给这里 */
        const val EXTRA_OPEN_PROGRESS = "openUpdateProgress"

        @Volatile
        private var instance: SplayerUpdatePlugin? = null

        /** Activity 先收到点击、JS 还没挂监听时先攒着的标记 */
        @Volatile
        private var pendingOpen = false

        /**
         * 向 JS 推事件，没有活性监听就直接丢弃，服务侧随时可调
         * @param event - 事件名
         * @param payload - 事件数据
         */
        internal fun emitToJs(event: String, payload: JSObject) {
            val plugin = instance ?: return
            plugin.mainHandler.post { plugin.emitEvent(event, payload) }
        }

        /**
         * 通知被点击时由 MainActivity 调用，插件已就绪就立刻推事件，否则攒成一次性标记
         */
        @JvmStatic
        fun onOpenRequested() {
            val plugin = instance
            if (plugin == null) {
                pendingOpen = true
                return
            }
            plugin.mainHandler.post { plugin.dispatchOpenRequest() }
        }
    }

    override fun load() {
        instance = this
        reconcileInstallState()
    }

    override fun handleOnResume() {
        super.handleOnResume()
        reconcileInstallState()
    }

    override fun handleOnDestroy() {
        if (instance === this) instance = null
    }

    /**
     * 有监听才推，避免下载过程中把事件堆在桥接队列里
     * @param event - 事件名
     * @param payload - 事件数据
     */
    private fun emitEvent(event: String, payload: JSObject) {
        if (!hasListeners(event)) return
        notifyListeners(event, payload)
    }

    /**
     * 推送 openProgress；渲染层还没监听就退回一次性标记
     */
    private fun dispatchOpenRequest() {
        if (!hasListeners(EVENT_OPEN_PROGRESS)) {
            pendingOpen = true
            return
        }
        pendingOpen = false
        notifyListeners(EVENT_OPEN_PROGRESS, JSObject())
    }

    /**
     * 当前设备首选 ABI
     * @returns 形如 arm64-v8a 的 ABI 名
     */
    @PluginMethod
    fun getAbi(call: PluginCall) {
        val abi = Build.SUPPORTED_ABIS.firstOrNull() ?: "arm64-v8a"
        call.resolve(JSObject().put("abi", abi))
    }

    /**
     * 读取持久化的下载状态，进程重建后也能拿到上次结果
     * @returns UpdateNativeState
     */
    @PluginMethod
    fun getState(call: PluginCall) {
        call.resolve(SplayerUpdateStore.load(context).toJSObject())
    }

    /**
     * 启动下载，候选地址按传入顺序逐个尝试
     *
     * 已经在下载时重复调用会取消旧任务重下
     * @param call - 参数 urls / fileName / expectedSize
     * @returns 立即 resolve 当前状态，progress 事件后续推送
     */
    @PluginMethod
    fun startDownload(call: PluginCall) {
        val urls = call.getArray("urls")?.let { array ->
            (0 until array.length()).mapNotNull { index ->
                array.optString(index).takeIf { it.isNotBlank() }
            }
        }.orEmpty()
        if (urls.isEmpty()) {
            call.reject("缺少候选下载地址")
            return
        }
        if (urls.any { !UpdateIntegrityPolicy.isHttpsUrl(it) }) {
            call.reject("更新下载仅允许 HTTPS 地址")
            return
        }
        val fileName = safeFileName(call.getString("fileName"))
        if (fileName == null) {
            call.reject("缺少安装包文件名")
            return
        }
        val expectedSize = call.getLong("expectedSize") ?: 0L
        if (expectedSize < 0L) {
            call.reject("安装包缺少有效的文件大小")
            return
        }
        val sha256 = UpdateIntegrityPolicy.normalizeSha256(call.getString("sha256"))
        if (sha256 == null) {
            call.reject("安装包缺少有效的 SHA-256 摘要")
            return
        }
        val spec = UpdateDownloadSpec(urls, fileName, expectedSize, sha256)
        val initial = UpdateState(
            phase = UpdatePhase.DOWNLOADING,
            fileName = fileName,
            total = expectedSize,
            sha256 = sha256,
        )
        SplayerUpdateStore.save(context, initial)
        try {
            SplayerUpdateService.start(context, spec)
        } catch (error: Exception) {
            // Android 12+ 后台起前台服务会被拒，这里直接把状态置错，别让界面一直等
            Log.w(TAG, "启动更新下载服务失败：${error.message}")
            val message = error.message?.takeIf { it.isNotBlank() } ?: "无法启动下载服务"
            val failed = initial.copy(phase = UpdatePhase.ERROR, error = message)
            SplayerUpdateStore.save(context, failed)
            call.reject(message, message, failed.toJSObject())
            return
        }
        call.resolve(initial.toJSObject())
    }

    /**
     * 拉起系统安装器安装已下载的安装包
     * @returns ok 与可读错误
     */
    @PluginMethod
    fun install(call: PluginCall) {
        val state = SplayerUpdateStore.load(context)
        // 用户取消系统安装后保留 installing 状态，允许对同一安装包重新校验并重试
        if (state.phase != UpdatePhase.DOWNLOADED && state.phase != UpdatePhase.INSTALLING) {
            call.resolve(result(false, "还没有下载完成的安装包"))
            return
        }
        val apk = resolveApk(state)
        if (apk == null || !apk.exists()) {
            call.resolve(result(false, "安装包已不存在，请重新下载"))
            return
        }
        val expectedSha256 = UpdateIntegrityPolicy.normalizeSha256(state.sha256)
        if (expectedSha256 == null || state.total <= 0L) {
            failPackage(call, state, apk, "安装包缺少完整的摘要或大小信息，请重新下载")
            return
        }
        try {
            UpdateIntegrityPolicy.verifyFile(apk, state.total, expectedSha256)
        } catch (error: IOException) {
            val reason = error.message?.takeIf { it.isNotBlank() } ?: "安装包完整性校验失败"
            failPackage(call, state, apk, "安装包完整性校验失败：$reason")
            return
        }
        if (!context.packageManager.canRequestPackageInstalls()) {
            val opened = openInstallPermissionSettings()
            val message = if (opened) {
                "请在系统设置中允许本应用安装未知应用，返回后再次点击「安装」"
            } else {
                "无法打开安装权限设置，请手动在系统设置中允许本应用安装未知应用"
            }
            call.resolve(result(false, message))
            return
        }
        val uri = try {
            FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
        } catch (error: Exception) {
            call.resolve(result(false, "无法读取安装包：${error.message ?: "未知错误"}"))
            return
        }
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            context.startActivity(intent)
        } catch (error: ActivityNotFoundException) {
            call.resolve(result(false, "系统没有可用的安装器"))
            return
        } catch (error: Exception) {
            call.resolve(result(false, "无法打开安装器：${error.message ?: "未知错误"}"))
            return
        }
        SplayerUpdateStore.save(
            context,
            state.copy(phase = UpdatePhase.INSTALLING, error = null),
        )
        // 安装器已拉起，把 installing 也广播出去，进度窗口不用再轮询 getState
        emitToJs(EVENT_PROGRESS, SplayerUpdateStore.load(context).toJSObject())
        call.resolve(JSObject().put("ok", true).put("error", JSONObject.NULL))
    }

    /**
     * 取走「用户点了下载通知」的一次性标记
     * @returns open 为 true 表示需要打开进度窗口
     */
    @PluginMethod
    fun consumeOpenRequest(call: PluginCall) {
        val open = pendingOpen
        pendingOpen = false
        call.resolve(JSObject().put("open", open))
    }

    /**
     * 对齐持久化的安装状态与当前安装结果
     *
     * 应用更新成功后进程会重启，旧的 installing 状态如果原样保留会让界面一直停在「正在安装更新」；
     * 用户取消系统安装器返回界面时也要退回 downloaded，允许再次点击安装
     */
    private fun reconcileInstallState() {
        val state = SplayerUpdateStore.load(context)
        if (state.phase != UpdatePhase.INSTALLING && state.phase != UpdatePhase.DOWNLOADED) return
        val apk = resolveApk(state)
        val installedVersion = currentVersionName()
        val targetVersion = versionFromUpdateFileName(state.fileName)
            ?: versionFromUpdateFileName(apk?.name)
        if (isInstalledVersionAtLeast(installedVersion, targetVersion)) {
            apk?.delete()
            publishState(UpdateState(phase = UpdatePhase.IDLE))
            return
        }
        if (state.phase != UpdatePhase.INSTALLING) return
        if (apk != null && apk.exists()) {
            val size = apk.length()
            publishState(
                UpdateState(
                    phase = UpdatePhase.DOWNLOADED,
                    percent = 100,
                    bytes = size,
                    total = state.total.takeIf { it > 0L } ?: size,
                    fileName = apk.name,
                    filePath = apk.absolutePath,
                    sha256 = state.sha256,
                ),
            )
        } else {
            publishState(UpdateState(phase = UpdatePhase.IDLE))
        }
    }

    /**
     * 写入状态并通知渲染层
     * @param state - 新的更新状态
     */
    private fun publishState(state: UpdateState) {
        SplayerUpdateStore.save(context, state)
        emitToJs(EVENT_PROGRESS, state.toJSObject())
    }

    /**
     * 读取当前应用安装的版本号
     * @returns versionName，读取失败时为 null
     */
    private fun currentVersionName(): String? = try {
        context.packageManager.getPackageInfo(context.packageName, 0).versionName
    } catch (error: Exception) {
        Log.w(TAG, "读取当前版本失败：${error.message}")
        null
    }

    /**
     * 定位待安装的安装包，只按经验证的文件名从私有 updates 目录重建路径
     * @param state - 当前下载状态
     * @returns 安装包文件，定位不到返回 null
     */
    private fun resolveApk(state: UpdateState): File? {
        val name = safeFileName(state.fileName) ?: return null
        return File(File(context.filesDir, UPDATE_DIR), name)
    }

    /**
     * 记录校验失败、清理不可信安装包并明确返回错误，不拉起系统安装器
     * @param call - 当前安装调用
     * @param state - 校验前的下载状态
     * @param apk - 待清理的安装包
     * @param message - 可展示的失败原因
     */
    private fun failPackage(call: PluginCall, state: UpdateState, apk: File, message: String) {
        val cleaned = !apk.exists() || apk.delete()
        val finalMessage = if (cleaned) message else "$message；安装包清理失败"
        Log.w(TAG, finalMessage)
        val failed = state.copy(
            phase = UpdatePhase.ERROR,
            percent = 0,
            bytes = 0L,
            filePath = null,
            error = finalMessage,
        )
        SplayerUpdateStore.save(context, failed)
        emitToJs(EVENT_PROGRESS, failed.toJSObject())
        call.resolve(result(false, finalMessage))
    }

    /**
     * 打开本应用的「安装未知应用」系统设置页
     *
     * 优先直达授权开关，个别系统没有该页面时退回应用详情页；
     * 返回后用户再次点击安装即可拉起系统安装器
     * @returns 有任一设置页成功打开时为 true
     */
    private fun openInstallPermissionSettings(): Boolean {
        val packageUri = Uri.parse("package:${context.packageName}")
        val candidates = listOf(
            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, packageUri),
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri),
        )
        for (intent in candidates) {
            try {
                context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                return true
            } catch (error: Exception) {
                Log.w(TAG, "打开安装权限设置失败：${error.message}")
            }
        }
        return false
    }

    /**
     * 只接受安全的 APK 文件名，拒绝路径分隔符、控制字符与隐藏文件
     * @param raw - 渲染层给的文件名
     * @returns 可拼接进 updates 目录的文件名，非法时为 null
     */
    private fun safeFileName(raw: String?): String? {
        val name = raw?.trim() ?: return null
        if (name.isEmpty() || name.startsWith(".") || !name.endsWith(".apk", ignoreCase = true)) {
            return null
        }
        if (name.any { it == '/' || it == '\\' || it.isISOControl() || it.isWhitespace() }) {
            return null
        }
        return name
    }

    /**
     * 组装 install 的返回结构
     * @param ok - 是否成功
     * @param error - 失败原因
     * @returns 返回给 JS 的对象
     */
    private fun result(ok: Boolean, error: String?): JSObject =
        JSObject().put("ok", ok).put("error", error ?: JSONObject.NULL)
}
