package com.splayer.next.plugins

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.util.Log
import androidx.annotation.RequiresApi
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
            val exitReason = if (!clean && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                lastExitReason(context, lastStart)
            } else {
                null
            }
            note(
                context,
                "${formatProcessExit(clean, exitReason)}：上次启动 ${format(lastStart)}",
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
     * 读取主进程最近一次不早于本轮启动时间的系统退出记录
     * @param context - 任意应用上下文
     * @param lastStart - 上一轮进程启动时间
     * @returns 系统记录的退出原因，低版本或无匹配记录时为 null
     */
    @RequiresApi(Build.VERSION_CODES.R)
    private fun lastExitReason(context: Context, lastStart: Long): Int? {
        val manager =
            context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return null
        return runCatching {
            manager.getHistoricalProcessExitReasons(context.packageName, 0, 5)
                .asSequence()
                .filter { info ->
                    info.processName == context.packageName && info.timestamp >= lastStart
                }
                .maxByOrNull { info -> info.timestamp }
                ?.reason
        }.getOrNull()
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

/**
 * 将进程退出状态格式化为日志说明
 * @param clean - 上一轮是否经过服务正常销毁
 * @param reason - API 30+ 系统退出记录原因，无记录时为 null
 * @returns 可读的退出说明
 */
internal fun formatProcessExit(clean: Boolean, reason: Int?): String {
    if (clean) return "进程正常退出"
    if (reason == null) return "进程异常终止（疑似被系统回收）"
    return when (reason) {
        ApplicationExitInfo.REASON_PACKAGE_UPDATED -> "进程因应用更新重启"
        ApplicationExitInfo.REASON_USER_REQUESTED -> "进程因用户操作退出"
        ApplicationExitInfo.REASON_USER_STOPPED -> "进程被用户强制停止"
        ApplicationExitInfo.REASON_LOW_MEMORY -> "进程因系统低内存被回收"
        ApplicationExitInfo.REASON_CRASH -> "进程因 Java 异常崩溃"
        ApplicationExitInfo.REASON_CRASH_NATIVE -> "进程因原生代码崩溃"
        ApplicationExitInfo.REASON_ANR -> "进程因无响应被系统终止"
        ApplicationExitInfo.REASON_SIGNALED -> "进程因系统信号终止"
        ApplicationExitInfo.REASON_EXIT_SELF -> "进程主动退出"
        ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "进程初始化失败"
        ApplicationExitInfo.REASON_PERMISSION_CHANGE -> "进程因权限变更退出"
        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "进程因资源占用过高被系统回收"
        ApplicationExitInfo.REASON_DEPENDENCY_DIED -> "进程因依赖进程退出而终止"
        ApplicationExitInfo.REASON_OTHER -> "进程因其他原因异常终止"
        else -> "进程异常终止（原因码 $reason）"
    }
}
