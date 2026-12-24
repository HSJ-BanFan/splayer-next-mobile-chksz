package com.splayer.next.plugins

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.splayer.next.PendingScriptImport
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * 系统级动作插件
 *
 * 主框架 WebView 没有开多窗口，外链一旦走 WebView 导航就会把 Vue 界面整页替换掉且无法返回，
 * 因此外链必须经由系统浏览器离开 App；选图同理，WebView 的 `<input type="file">` 只会拉起
 * 文件管理器，相册这类场景改由原生选择器承接
 */
@CapacitorPlugin(name = "SplayerSystem")
class SplayerSystemPlugin : Plugin() {
    /** 主线程 Handler，事件与回调必须在主线程发出 */
    private val mainHandler = Handler(Looper.getMainLooper())

    companion object {
        /** 脚本送达事件，渲染层收到后立刻去取待导入脚本 */
        private const val EVENT_SCRIPT_IMPORT = "scriptImport"

        /** 单张图片回传上限，避免把超大原图整体读入内存并做 Base64 */
        private const val MAX_PICK_IMAGE_BYTES = 10L * 1024L * 1024L

        /** 当前插件实例，渲染层还没加载时为空 */
        @Volatile
        private var instance: SplayerSystemPlugin? = null

        /**
         * 交给系统处理 http(s) 链接
         *
         * 从 WebView 回调等非 Activity 上下文发起时任务栈为空，固定带 NEW_TASK 才能拉起外部应用
         * @param context - 发起跳转的上下文
         * @param url - 目标地址，仅接受 http 与 https
         * @returns 是否真的拉起了外部应用
         */
        @JvmStatic
        fun openExternalUrl(context: Context, url: String): Boolean {
            val uri = Uri.parse(url)
            val scheme = uri.scheme ?: return false
            if (scheme != "http" && scheme != "https") return false
            val intent = Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (intent.resolveActivity(context.packageManager) == null) return false
            return try {
                context.startActivity(intent)
                true
            } catch (_: ActivityNotFoundException) {
                false
            }
        }

        /**
         * 通知渲染层有脚本送达
         *
         * 渲染层还没加载时不记标记：冷启动会自己去拉一次，拉取即拿得到
         */
        @JvmStatic
        fun onScriptImportRequested() {
            val plugin = instance ?: return
            plugin.mainHandler.post { plugin.dispatchScriptImport() }
        }
    }

    /**
     * 插件加载完成时记录实例，事件才有地方发
     */
    override fun load() {
        instance = this
    }

    /**
     * 插件销毁时清掉实例，避免事件发到已销毁的桥
     */
    override fun handleOnDestroy() {
        if (instance === this) instance = null
    }

    /**
     * 发出脚本送达事件
     */
    private fun dispatchScriptImport() {
        if (!hasListeners(EVENT_SCRIPT_IMPORT)) return
        notifyListeners(EVENT_SCRIPT_IMPORT, JSObject())
    }

    /**
     * 取走系统「打开方式」送进来的脚本
     *
     * 一次性契约：取走即清空，同一次打开只导入一次；读取在后台线程结束，回调要回到主线程再 resolve
     * @param call - 有脚本时回传 `{status:"ready",name,text}`，读取失败回传 `{status:"error",name,error}`，
     * 没有待导入脚本时无返回
     */
    @PluginMethod
    fun consumePendingPlugin(call: PluginCall) {
        PendingScriptImport.consume { pending ->
            mainHandler.post {
                if (pending == null) {
                    call.resolve()
                    return@post
                }
                val payload = JSObject().put("name", pending.name)
                val text = pending.text
                if (text != null) {
                    payload.put("status", "ready").put("text", text)
                } else {
                    payload.put("status", "error").put("error", pending.error ?: "")
                }
                call.resolve(payload)
            }
        }
    }

    /**
     * 打开外链
     * @param call - 参数 url 为 http(s) 地址，无返回值
     */
    @PluginMethod
    fun openExternal(call: PluginCall) {
        val url = call.getString("url")
        if (url.isNullOrBlank()) {
            call.reject("缺少参数：url")
            return
        }
        if (openExternalUrl(context, url)) call.resolve() else call.reject("no activity")
    }

    /**
     * 拉起系统相册选择图片
     *
     * Android 13 起用系统照片选择器，低版本用相册 ACTION_PICK，两者都不需要存储权限，
     * 也不会把整机相册的其它文件暴露给 WebView
     * @param call - 选中时回传 `{base64, mimeType}`，用户取消时无返回
     */
    @PluginMethod
    fun pickImage(call: PluginCall) {
        val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Intent(MediaStore.ACTION_PICK_IMAGES).setType("image/*")
        } else {
            Intent(Intent.ACTION_PICK, MediaStore.Images.Media.EXTERNAL_CONTENT_URI)
        }
        try {
            startActivityForResult(call, intent, "imagePicked")
        } catch (_: ActivityNotFoundException) {
            // 相册缺失时 launch 会同步抛出，这里必须结算调用，否则前面的 Promise 永远挂起
            call.reject("没有可用的相册应用", "NO_GALLERY")
        }
    }

    /**
     * 相册选择回调，只读字节不解码，避免大图 Bitmap 撑爆内存
     * @param call - 原始调用
     * @param result - 活动结果，取消时没有 uri
     */
    @ActivityCallback
    private fun imagePicked(call: PluginCall, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            // 取消时按契约返回 undefined，调用方用真值判断
            call.resolve()
            return
        }
        val resolver = getContext().contentResolver
        Thread {
            try {
                val bytes = resolver.openInputStream(uri)?.use { stream ->
                    BoundedRead.readBounded(stream, MAX_PICK_IMAGE_BYTES)
                }
                    ?: throw IllegalStateException("无法读取所选图片")
                val mimeType = resolver.getType(uri) ?: "application/octet-stream"
                call.resolve(JSObject().apply {
                    put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                    put("mimeType", mimeType)
                })
            } catch (error: BoundedRead.LimitExceededException) {
                call.reject("所选图片超过 ${error.limit} 字节上限", "IMAGE_TOO_LARGE")
            } catch (error: Exception) {
                call.reject("读取图片失败: ${error.message}", "IMAGE_READ_FAILED")
            }
        }.start()
    }
}
