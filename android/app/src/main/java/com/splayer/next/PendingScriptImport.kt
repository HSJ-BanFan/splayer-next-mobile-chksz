package com.splayer.next

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.nio.charset.Charset

/**
 * 系统「打开方式」送进来的脚本
 *
 * 文件管理器与浏览器把 .js 交给本应用时只有一个 URI，WebView 既读不了 content:// 也拿不到 SAF 文档，
 * 脚本文本必须由原生读出再交给渲染层去走插件安装流程；读取放后台线程，渲染层可以在读完之前就来取，
 * 取走即清空，同一次打开只导入一次
 */
object PendingScriptImport {
    /** 脚本字节上限，与 shared/defaults/plugin-api.ts 的 INSTALL_URL_MAX_SIZE 对齐 */
    private const val MAX_SCRIPT_BYTES = 9_000_000

    /** 一次待消费的导入结果 */
    class ScriptImport private constructor(
        /** 来源文件名，失败时用来提示是哪个文件 */
        val name: String,
        /** 脚本文本，读取失败时为 null */
        val text: String?,
        /** 失败原因，读取成功时为 null */
        val error: String?,
    ) {
        companion object {
            /**
             * 构造读取成功的结果
             * @param name - 来源文件名
             * @param text - 脚本文本
             * @returns 成功结果
             */
            fun ready(name: String, text: String) = ScriptImport(name, text, null)

            /**
             * 构造读取失败的结果
             * @param name - 来源文件名
             * @param error - 失败原因
             * @returns 失败结果
             */
            fun failure(name: String, error: String) = ScriptImport(name, null, error)
        }
    }

    /** 一次读取任务，result 为空表示还在读 */
    private class Job {
        /** 读取结果，读完之前为空 */
        @Volatile
        var result: ScriptImport? = null

        /** 是否已有消费者在等这次读取，读取完直接把结果交给它 */
        var claimed = false

        /** 消费者回调，读取完成后调用一次 */
        var waiter: ((ScriptImport?) -> Unit)? = null
    }

    /** 当前待消费的读取任务，空表示没有待导入脚本 */
    private var pending: Job? = null

    /**
     * 受理系统送来的脚本地址，后台读出文本等渲染层来取
     *
     * 上一次还没被取走时直接覆盖，用户连续点开多个脚本以最后一次为准
     * @param context - 读取 content:// 用的上下文
     * @param uri - 文件管理器或浏览器给的目标地址
     */
    @JvmStatic
    fun accept(context: Context, uri: Uri) {
        val job = Job()
        synchronized(this) {
            pending = job
        }
        Thread {
            val result = read(context.applicationContext, uri)
            var waiter: ((ScriptImport?) -> Unit)? = null
            synchronized(this) {
                job.result = result
                if (job.claimed) {
                    waiter = job.waiter
                    job.waiter = null
                    if (pending === job) pending = null
                }
            }
            waiter?.invoke(result)
        }.start()
    }

    /**
     * 取走待导入脚本，读取还没结束时会等读完再回调
     * @param callback - 结果回调，没有待导入脚本时回调 null
     */
    @JvmStatic
    fun consume(callback: (ScriptImport?) -> Unit) {
        var immediate: ScriptImport? = null
        var waiting = false
        synchronized(this) {
            val job = pending
            val result = job?.result
            when {
                job == null -> Unit
                result != null -> {
                    pending = null
                    immediate = result
                }
                // 已有消费者在等这次读取，后来者按没有待导入脚本处理，避免同一份脚本被装两遍
                job.claimed -> Unit
                else -> {
                    job.claimed = true
                    job.waiter = callback
                    waiting = true
                }
            }
        }
        if (!waiting) callback(immediate)
    }

    /**
     * 读出脚本文本
     * @param context - 上下文
     * @param uri - 目标地址
     * @returns 读取结果，失败时带原因
     */
    private fun read(context: Context, uri: Uri): ScriptImport {
        val name = displayName(context, uri)
        return try {
            val bytes = when (uri.scheme?.lowercase()) {
                "file" -> readFile(uri)
                "content" -> readContent(context.contentResolver, uri)
                else -> throw IllegalStateException("不支持的脚本来源：${uri.scheme}")
            }
            val text = decode(bytes)
            if (text.isBlank()) {
                ScriptImport.failure(name, "脚本文件为空")
            } else {
                ScriptImport.ready(name, text)
            }
        } catch (error: Exception) {
            ScriptImport.failure(name, error.message ?: "读取脚本失败")
        }
    }

    /**
     * 读取 file:// 地址
     * @param uri - file 地址
     * @returns 脚本字节
     */
    private fun readFile(uri: Uri): ByteArray {
        val file = File(uri.path ?: throw IllegalStateException("路径为空"))
        if (file.length() > MAX_SCRIPT_BYTES) {
            throw IllegalStateException("脚本超过 9 MB 上限")
        }
        return file.readBytes()
    }

    /**
     * 读取 content:// 地址，先按文档大小预检再限量读取
     * @param resolver - 内容解析器
     * @param uri - content 地址
     * @returns 脚本字节
     */
    private fun readContent(resolver: ContentResolver, uri: Uri): ByteArray {
        val declared = resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use {
            if (it.moveToFirst() && !it.isNull(0)) it.getLong(0) else 0L
        } ?: 0L
        if (declared > MAX_SCRIPT_BYTES) {
            throw IllegalStateException("脚本超过 9 MB 上限")
        }
        val stream = resolver.openInputStream(uri) ?: throw IllegalStateException("无法打开脚本")
        return stream.use { readLimited(it) }
    }

    /**
     * 限量读取输入流，超过上限立即中止，避免把超大文件整个读进内存
     * @param stream - 输入流
     * @returns 脚本字节
     */
    private fun readLimited(stream: InputStream): ByteArray {
        val buffer = ByteArrayOutputStream()
        val chunk = ByteArray(8 * 1024)
        while (true) {
            val read = stream.read(chunk)
            if (read < 0) break
            buffer.write(chunk, 0, read)
            if (buffer.size() > MAX_SCRIPT_BYTES) {
                throw IllegalStateException("脚本超过 9 MB 上限")
            }
        }
        return buffer.toByteArray()
    }

    /**
     * 解码脚本文本
     *
     * 第三方音源脚本有不少是 GBK，按 UTF-8 解出替换字符时改用 GB18030 再解一次，
     * 否则 `@name` 等头部字段会变成乱码，装好后认不出插件
     * @param bytes - 脚本字节
     * @returns 脚本文本
     */
    private fun decode(bytes: ByteArray): String {
        val utf8 = String(bytes, Charsets.UTF_8)
        if (!utf8.contains('\uFFFD')) return utf8
        return try {
            String(bytes, Charset.forName("gb18030"))
        } catch (_: Exception) {
            utf8
        }
    }

    /**
     * 取来源文件名，取不到时退回 URI 末段
     * @param context - 上下文
     * @param uri - 目标地址
     * @returns 展示用文件名
     */
    private fun displayName(context: Context, uri: Uri): String {
        if (uri.scheme == "content") {
            val name = context.contentResolver
                .query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                ?.use { if (it.moveToFirst() && !it.isNull(0)) it.getString(0) else null }
            if (!name.isNullOrBlank()) return name
        }
        return uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "plugin.js"
    }
}
