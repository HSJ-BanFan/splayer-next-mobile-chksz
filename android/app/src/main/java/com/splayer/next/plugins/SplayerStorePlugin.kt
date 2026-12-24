package com.splayer.next.plugins

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.File
import java.io.IOException

/**
 * 原生存储插件
 *
 * 为渲染层提供两类能力：轻量键值偏好（SharedPreferences 快照）与应用私有目录下的文件读写。
 * 文件访问严格限制在应用数据根目录与外置缓存根目录内，越界路径直接拒绝，
 * 避免 WebView 侧传入任意路径读写设备上的其他文件
 */
@CapacitorPlugin(
    name = "SplayerStore",
    permissions = [
        Permission(
            alias = "notifications",
            strings = [Manifest.permission.POST_NOTIFICATIONS],
        ),
    ],
)
class SplayerStorePlugin : Plugin() {
    companion object {
        /** 偏好存储文件名，与 WebView 侧镜像键保持一致 */
        private const val PREFS_NAME = "splayer_store"

        /** 数据根下的日志目录名 */
        private const val LOGS_DIR = "logs"

        /** 数据根下的数据库目录名 */
        private const val DATABASE_DIR = "database"

        /** 通知权限在声明式权限配置里的别名 */
        private const val NOTIFICATION_ALIAS = "notifications"

        /** 可嵌入的封面图片体积上限，超过时只写文本标签 */
        private const val MAX_COVER_BYTES = 8L * 1024 * 1024
    }

    /** 偏好存储，键值均为字符串 */
    private val prefs by lazy { context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE) }

    /** 应用数据根目录，优先使用外置私有目录，卸载后随应用一起清理 */
    private val dataRoot: File by lazy {
        val dir = context.getExternalFilesDir(null) ?: context.filesDir
        if (!dir.exists()) dir.mkdirs()
        dir
    }

    /** 缓存根目录 */
    private val cacheRoot: File by lazy {
        val dir = context.cacheDir
        if (!dir.exists()) dir.mkdirs()
        dir
    }

    /**
     * 判断目标路径是否位于根目录之内
     * @param file - 已规范化的目标路径
     * @param root - 已规范化的根目录
     * @returns 位于根目录及其子目录时为 true
     */
    private fun isInside(file: File, root: File): Boolean {
        val rootPath = root.canonicalPath
        val targetPath = file.canonicalPath
        return targetPath == rootPath || targetPath.startsWith(rootPath + File.separator)
    }

    /**
     * 校验并解析调用参数中的路径
     *
     * 解析结果必须是绝对路径，且落在数据根或缓存根之内；违规时直接 reject 并返回 null
     * @param call - 当前调用
     * @param name - 参数名
     * @returns 规范化后的文件对象，校验失败时为 null
     */
    private fun resolvePath(call: PluginCall, name: String): File? {
        val raw = call.getString(name)
        if (raw.isNullOrBlank()) {
            call.reject("缺少路径参数：$name")
            return null
        }
        val candidate = File(raw)
        if (!candidate.isAbsolute) {
            call.reject("路径必须为绝对路径")
            return null
        }
        val canonical = try {
            candidate.canonicalFile
        } catch (error: IOException) {
            call.reject("路径无法解析", error)
            return null
        }
        if (!isInside(canonical, dataRoot) && !isInside(canonical, cacheRoot)) {
            call.reject("路径越界：仅允许访问应用数据目录与缓存目录")
            return null
        }
        return canonical
    }

    /**
     * 统计目录下的文件总字节数与文件个数
     * @param dir - 目标目录
     * @returns 字节数与文件数，目录不可读时为 0
     */
    private fun sumDirectory(dir: File): Pair<Long, Int> {
        var bytes = 0L
        var files = 0
        val children = dir.listFiles() ?: return bytes to files
        for (child in children) {
            if (child.isDirectory) {
                val nested = sumDirectory(child)
                bytes += nested.first
                files += nested.second
            } else if (child.isFile) {
                bytes += child.length()
                files += 1
            }
        }
        return bytes to files
    }

    /**
     * 读取全部偏好快照
     * @param call - 当前调用，返回 values 对象
     */
    @PluginMethod
    fun getPrefs(call: PluginCall) {
        val values = JSObject()
        for ((key, value) in prefs.all) {
            if (value is String) values.put(key, value)
        }
        call.resolve(JSObject().put("values", values))
    }

    /**
     * 写入单个偏好
     * @param call - 当前调用，参数 key 与 value
     */
    @PluginMethod
    fun setPref(call: PluginCall) {
        val key = call.getString("key")
        val value = call.getString("value")
        if (key.isNullOrBlank() || value == null) {
            call.reject("缺少参数：key 或 value")
            return
        }
        prefs.edit().putString(key, value).apply()
        call.resolve()
    }

    /**
     * 批量写入偏好
     * @param call - 当前调用，参数 values 为键值对象
     */
    @PluginMethod
    fun setPrefs(call: PluginCall) {
        val values = call.getObject("values")
        if (values == null) {
            call.reject("缺少参数：values")
            return
        }
        val editor = prefs.edit()
        val keys = values.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            editor.putString(key, values.optString(key, ""))
        }
        editor.apply()
        call.resolve()
    }

    /**
     * 删除单个偏好
     * @param call - 当前调用，参数 key
     */
    @PluginMethod
    fun removePref(call: PluginCall) {
        val key = call.getString("key")
        if (key.isNullOrBlank()) {
            call.reject("缺少参数：key")
            return
        }
        prefs.edit().remove(key).apply()
        call.resolve()
    }

    /**
     * 读取文本文件
     * @param call - 当前调用，参数 path，返回 text
     */
    @PluginMethod
    fun readText(call: PluginCall) {
        val file = resolvePath(call, "path") ?: return
        bridge.execute {
            if (!file.isFile) {
                call.reject("文件不存在：${file.name}")
                return@execute
            }
            try {
                call.resolve(JSObject().put("text", file.readText(Charsets.UTF_8)))
            } catch (error: IOException) {
                call.reject("读取失败：${file.name}", error)
            }
        }
    }

    /**
     * 写入文本文件，父目录不存在时自动创建
     * @param call - 当前调用，参数 path 与 text，返回写入字节数 size
     */
    @PluginMethod
    fun writeText(call: PluginCall) {
        val file = resolvePath(call, "path") ?: return
        val text = call.getString("text") ?: ""
        bridge.execute {
            try {
                file.parentFile?.mkdirs()
                file.writeText(text, Charsets.UTF_8)
                call.resolve(JSObject().put("size", file.length()))
            } catch (error: IOException) {
                call.reject("写入失败：${file.name}", error)
            }
        }
    }

    /**
     * 判断文件或目录是否存在
     * @param call - 当前调用，参数 path，返回 boolean 型 exists
     */
    @PluginMethod
    fun exists(call: PluginCall) {
        val file = resolvePath(call, "path") ?: return
        call.resolve(JSObject().put("exists", file.exists()))
    }

    /**
     * 删除文件或目录，目录递归删除，目标不存在时视为成功
     * @param call - 当前调用，参数 path
     */
    @PluginMethod
    fun remove(call: PluginCall) {
        val file = resolvePath(call, "path") ?: return
        bridge.execute {
            if (!file.exists()) {
                call.resolve()
                return@execute
            }
            if (file.deleteRecursively()) {
                call.resolve()
            } else {
                call.reject("删除失败：${file.name}")
            }
        }
    }

    /**
     * 列出目录下的直接子项
     * @param call - 当前调用，参数 path，返回 entries 数组
     */
    @PluginMethod
    fun list(call: PluginCall) {
        val dir = resolvePath(call, "path") ?: return
        if (!dir.isDirectory) {
            call.reject("目录不存在：${dir.name}")
            return
        }
        bridge.execute {
            val entries = JSArray()
            val children = dir.listFiles() ?: emptyArray()
            for (child in children) {
                val entry = JSObject()
                    .put("path", child.absolutePath)
                    .put("name", child.name)
                    .put("isDirectory", child.isDirectory)
                    .put("size", if (child.isFile) child.length() else 0L)
                    .put("modifiedAt", child.lastModified())
                entries.put(entry)
            }
            call.resolve(JSObject().put("entries", entries))
        }
    }

    /**
     * 创建目录，父目录不存在时一并创建
     * @param call - 当前调用，参数 path
     */
    @PluginMethod
    fun mkdir(call: PluginCall) {
        val dir = resolvePath(call, "path") ?: return
        bridge.execute {
            if (dir.isDirectory || dir.mkdirs()) {
                call.resolve()
            } else {
                call.reject("创建目录失败：${dir.name}")
            }
        }
    }

    /**
     * 统计目录占用，目录不存在时返回零值
     * @param call - 当前调用，参数 path，返回 bytes 与 files
     */
    @PluginMethod
    fun statDir(call: PluginCall) {
        val dir = resolvePath(call, "path") ?: return
        bridge.execute {
            val (bytes, files) = if (dir.isDirectory) sumDirectory(dir) else 0L to 0
            call.resolve(JSObject().put("bytes", bytes).put("files", files))
        }
    }

    /**
     * 返回四个应用目录，供渲染层拼接缓存与日志路径
     * @param call - 当前调用，返回 data、cache、logs、database
     */
    @PluginMethod
    fun getPaths(call: PluginCall) {
        bridge.execute {
            val logs = File(dataRoot, LOGS_DIR)
            val database = File(dataRoot, DATABASE_DIR)
            if (!logs.exists()) logs.mkdirs()
            if (!database.exists()) database.mkdirs()
            call.resolve(
                JSObject()
                    .put("data", dataRoot.absolutePath)
                    .put("cache", cacheRoot.absolutePath)
                    .put("logs", logs.absolutePath)
                    .put("database", database.absolutePath),
            )
        }
    }

    /**
     * 把标题、歌手、专辑与封面写入音频文件的标签
     *
     * 封面读取失败时只放弃封面，文本标签照常写入；容器不支持时返回 skipped，文件保持原样
     * @param call - 当前调用，参数 path、coverPath 与各标签字段，返回 ok、container、skipped、message
     */
    @PluginMethod
    fun writeTags(call: PluginCall) {
        val file = resolvePath(call, "path") ?: return
        val coverPath = call.getString("coverPath")
        val fields = TagFields(
            title = call.getString("title"),
            artist = call.getString("artist"),
            album = call.getString("album"),
            albumArtist = call.getString("albumArtist"),
            year = call.getInt("year"),
            genre = call.getString("genre"),
            trackNumber = call.getInt("trackNumber"),
            discNumber = call.getInt("discNumber"),
            lyrics = call.getString("lyrics"),
        )
        bridge.execute {
            if (!file.isFile) {
                call.reject("文件不存在：${file.name}")
                return@execute
            }
            val cover = coverPath?.takeIf { it.isNotBlank() }?.let { readCover(File(it)) }
            val result = AudioTagWriter.write(file, fields.copy(cover = cover))
            call.resolve(
                JSObject()
                    .put("ok", result.ok)
                    .put("container", result.container)
                    .put("skipped", result.skipped)
                    .put("message", result.message ?: ""),
            )
        }
    }

    /**
     * 读取并校验封面图片
     *
     * 只接受位于应用数据目录或缓存目录内、体积不超上限的 JPEG/PNG，其余情况返回 null
     * @param candidate - 封面路径
     * @returns 图片字节，校验失败时为 null
     */
    private fun readCover(candidate: File): ByteArray? {
        val file = try {
            candidate.canonicalFile
        } catch (error: IOException) {
            return null
        }
        if (!isInside(file, dataRoot) && !isInside(file, cacheRoot)) {
            return null
        }
        if (!file.isFile || file.length() > MAX_COVER_BYTES) {
            return null
        }
        val bytes = try {
            file.readBytes()
        } catch (error: IOException) {
            return null
        }
        val isJpeg = bytes.size >= 3 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte()
        val isPng = bytes.size >= 8 &&
            bytes[0] == 0x89.toByte() &&
            bytes[1] == 'P'.code.toByte() &&
            bytes[2] == 'N'.code.toByte() &&
            bytes[3] == 'G'.code.toByte()
        return if (isJpeg || isPng) bytes else null
    }

    /**
     * 结束当前 Activity，用于返回键在根页面时退出应用
     * @param call - 当前调用，无返回值
     */
    @PluginMethod
    fun exitApp(call: PluginCall) {
        call.resolve()
        bridge.activity?.finish()
    }

    /**
     * 重建当前 Activity 以重新加载界面与设置
     * @param call - 原生调用，用于回传是否成功发起重建
     */
    @PluginMethod
    fun relaunch(call: PluginCall) {
        if (bridge.activity == null) {
            call.reject("当前没有可重建的 Activity")
            return
        }
        call.resolve()
        bridge.activity?.recreate()
    }

    /**
     * 读取系统栏安全区，单位 dp
     * 说明：Android WebView 的 env(safe-area-inset-*) 多数机型恒为 0，
     * 渲染层启动时取真实值写入 --safe-top / --safe-bottom，避免内容顶到状态栏下
     * @param call - 返回 { top, bottom }
     */
    @PluginMethod
    fun getInsets(call: PluginCall) {
        val activity = bridge.activity
        val insets = ViewCompat.getRootWindowInsets(activity.window.decorView)
        val density = activity.resources.displayMetrics.density
        val bars =
            insets?.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
        val fallback = fallbackBarSizes(activity)
        val topPx = if (bars != null && (bars.top > 0 || bars.bottom > 0)) bars.top else fallback.first
        val bottomPx =
            if (bars != null && (bars.top > 0 || bars.bottom > 0)) bars.bottom else fallback.second
        call.resolve(
            JSObject()
                .put("top", Math.round(topPx.toFloat() / density))
                .put("bottom", Math.round(bottomPx.toFloat() / density)),
        )
    }

    /**
     * 打开系统的应用详情页，供用户手动改权限
     *
     * 部分 ROM 阉割了应用详情页，逐个 Intent 判空后才跳转，全部不可用时返回 ok 为 false
     * @param call - 当前调用，返回 ok 表示是否成功拉起系统页面
     */
    @PluginMethod
    fun openAppSettings(call: PluginCall) {
        val packageUri = Uri.fromParts("package", context.packageName, null)
        val targets = listOf(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        for (intent in targets) {
            val canHandle = context.packageManager
                .queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)
                .isNotEmpty()
            if (!canHandle) continue
            if (runCatching { context.startActivity(intent) }.isSuccess) {
                call.resolve(JSObject().put("ok", true))
                return
            }
        }
        call.resolve(JSObject().put("ok", false))
    }

    /**
     * 查询通知能否真正发出，不弹任何系统弹框
     *
     * Android 13 才引入 POST_NOTIFICATIONS 运行时权限，更早的系统上它是安装期权限，
     * 直接视为已授权，避免引导页在无法弹框的系统上卡住
     * @param call - 当前调用，返回 granted
     */
    @PluginMethod
    fun checkNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            call.resolve(JSObject().put("granted", true))
            return
        }
        call.resolve(JSObject().put("granted", notificationsEnabled()))
    }

    /**
     * 申请通知权限，未授权时弹出系统授权框
     *
     * 用户点「拒绝」或「不再询问」后系统不再弹框，结果由回调里的实际状态给出，
     * 调用方不要自行重试
     * @param call - 当前调用，弹框结束后返回 granted
     */
    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            call.resolve(JSObject().put("granted", true))
            return
        }
        requestPermissionForAlias(NOTIFICATION_ALIAS, call, "notificationCallback")
    }

    /**
     * 通知权限申请结果回调
     * @param call - 当前调用，返回最新的 granted
     */
    @PermissionCallback
    private fun notificationCallback(call: PluginCall) {
        call.resolve(JSObject().put("granted", notificationsEnabled()))
    }

    /**
     * 判断通知是否真正可用
     *
     * areNotificationsEnabled 只反映总开关，用户单独关掉某个通道时它仍返回 true，
     * 因此再逐个通道比对 importance（通知通道从 API 26 起才有，与 minSdk 一致）
     * @returns 总开关打开且没有通道被关闭时为 true
     */
    private fun notificationsEnabled(): Boolean {
        val service = context.getSystemService(Context.NOTIFICATION_SERVICE)
        val manager = service as? NotificationManager ?: return false
        if (!manager.areNotificationsEnabled()) return false
        return manager.notificationChannels.none {
            it.importance == NotificationManager.IMPORTANCE_NONE
        }
    }

    /**
     * 系统栏兜底尺寸
     * 说明：个别机型首帧拿不到 root insets，按系统资源推算，避免安全区恒为 0
     * @param activity - 当前活动
     * @returns 状态栏与导航栏高度（单位 px）
     */
    private fun fallbackBarSizes(activity: Activity): Pair<Int, Int> {
        val resources = activity.resources
        val statusId = resources.getIdentifier("status_bar_height", "dimen", "android")
        val navId = resources.getIdentifier("navigation_bar_height", "dimen", "android")
        val top = if (statusId > 0) resources.getDimensionPixelSize(statusId) else 0
        val bottom = if (navId > 0) resources.getDimensionPixelSize(navId) else 0
        return top to bottom
    }
}
