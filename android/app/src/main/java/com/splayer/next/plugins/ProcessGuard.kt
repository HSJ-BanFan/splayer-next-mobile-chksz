package com.splayer.next.plugins

import android.content.Context
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 进程存活哨兵
 *
 * OEM 的清理器不走系统 kill 记录，用户在真机上也没有 adb 与日志导出入口，
 * 因此每次进程启动都落一份标记，服务正常销毁时清掉，下次启动读到残留标记就能判定上轮是被系统回收
 */
object ProcessGuard {
    /** 标记所在的 SharedPreferences 文件 */
    private const val PREFS_NAME = "splayer_keepalive"

    /** 最近一次进程启动时间 */
    private const val KEY_START_AT = "lastStartAt"

    /** 上一轮是否正常退出 */
    private const val KEY_CLEAN = "cleanExit"

    /** 外部存储上的日志文件名 */
    private const val LOG_FILE = "keepalive.log"

    /** 日志文件体积上限（256KB），超过后保留最新一半，避免长期驻留撑大存储 */
    private const val MAX_LOG_BYTES = 256 * 1024L

    /** 截断后保留的尾部大小（128KB） */
    private const val KEEP_LOG_BYTES = 128 * 1024

    /** 日志标签 */
    private const val TAG = "SplayerKeepalive"

    /**
     * 进程启动时落标记，并把上一轮的退出方式写进日志
     * @param context - 任意应用上下文
     */
    fun onProcessStart(context: Context) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val lastStart = prefs.getLong(KEY_START_AT, 0L)
        val clean = prefs.getBoolean(KEY_CLEAN, true)
        val now = System.currentTimeMillis()
        if (lastStart > 0L) {
            note(
                context,
                if (clean) "进程正常退出：上次启动 ${format(lastStart)}"
                else "进程异常终止（疑似被系统回收）：上次启动 ${format(lastStart)}",
            )
        }
        prefs.edit().putLong(KEY_START_AT, now).putBoolean(KEY_CLEAN, false).apply()
        note(context, "进程启动 ${format(now)}")
    }

    /**
     * 服务正常销毁时清标记
     * @param context - 任意应用上下文
     */
    fun onCleanExit(context: Context) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_CLEAN, true)
            .apply()
        note(context, "服务正常销毁 ${format(System.currentTimeMillis())}")
    }

    /**
     * 追加一条存活日志，同时写 logcat 与外部目录文件
     * @param context - 任意应用上下文
     * @param line - 日志内容
     */
    @JvmStatic
    fun note(context: Context, line: String) {
        Log.w(TAG, line)
        runCatching {
            val dir = context.getExternalFilesDir(null) ?: context.filesDir
            val file = File(dir, LOG_FILE)
            trimIfOversized(file)
            file.appendText("${format(System.currentTimeMillis())} $line\n")
        }
    }

    /** 超过体积上限时按行边界保留最新尾部内容 */
    private fun trimIfOversized(file: File) {
        if (!file.exists() || file.length() <= MAX_LOG_BYTES) return
        val bytes = file.readBytes()
        if (bytes.size <= KEEP_LOG_BYTES) return
        val start = bytes.size - KEEP_LOG_BYTES
        val newline = bytes.indexOf('\n'.code.toByte(), start)
        val cut = if (newline in start until bytes.size - 1) newline + 1 else start
        file.writeBytes(bytes.copyOfRange(cut, bytes.size))
    }

    private fun ByteArray.indexOf(target: Byte, fromIndex: Int): Int {
        for (i in fromIndex until size) {
            if (this[i] == target) return i
        }
        return -1
    }

    /**
     * 把时间戳格式化成可读文本
     * @param at - 毫秒时间戳
     * @returns 形如 2026-12-12 08:00:00 的文本
     */
    private fun format(at: Long): String =
        SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.CHINA).format(Date(at))
}
