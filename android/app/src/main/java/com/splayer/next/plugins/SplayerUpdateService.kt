package com.splayer.next.plugins

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.splayer.next.MainActivity
import com.splayer.next.R
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.Locale
import java.util.concurrent.TimeUnit

private const val TAG = "SplayerUpdateService"
private const val CHANNEL_ID = "splayer_update"
private const val NOTIFICATION_ID = 2019
private const val ACTION_START = "com.splayer.next.action.START_UPDATE_DOWNLOAD"
private const val EXTRA_URLS = "urls"
private const val EXTRA_FILE_NAME = "fileName"
private const val EXTRA_EXPECTED_SIZE = "expectedSize"
private const val EXTRA_SHA256 = "sha256"
private const val UPDATE_DIR = "updates"
private const val PART_SUFFIX = ".part"
private const val BROWSER_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
private const val COPY_BUFFER_BYTES = 64 * 1024
private const val PROGRESS_MIN_INTERVAL_MS = 250L
private const val CANCEL_JOIN_MS = 1000L
private const val CONNECT_TIMEOUT_SECONDS = 20L
private const val READ_TIMEOUT_SECONDS = 30L
private val UPDATE_FILE_VERSION = Regex("""SPlayer-Next-(\d+(?:\.\d+)*)""", RegexOption.IGNORE_CASE)

/**
 * 从安装包文件名解析目标版本号
 * @param fileName - 形如 SPlayer-Next-1.2.6-arm64-v8a.apk 的文件名
 * @returns 版本号，解析不到返回 null
 */
internal fun versionFromUpdateFileName(fileName: String?): String? {
    if (fileName == null) return null
    return UPDATE_FILE_VERSION.find(fileName)?.groupValues?.get(1)
}

/**
 * 判断已安装版本是否已不低于安装包目标版本
 * @param installed - 当前应用 versionName
 * @param target - 安装包文件名里的版本号
 * @returns 双方都可解析且已安装版本 >= 目标版本时为 true
 */
internal fun isInstalledVersionAtLeast(installed: String?, target: String?): Boolean {
    val current = parseVersion(installed) ?: return false
    val wanted = parseVersion(target) ?: return false
    val length = maxOf(current.size, wanted.size)
    for (index in 0 until length) {
        val left = current.getOrElse(index) { 0 }
        val right = wanted.getOrElse(index) { 0 }
        if (left != right) return left > right
    }
    return true
}

/**
 * 把点分版本号拆成数字段
 * @param raw - 版本号文本
 * @returns 各段数字，含非数字段时返回 null
 */
private fun parseVersion(raw: String?): List<Int>? {
    val parts = raw?.trim()?.split(".") ?: return null
    if (parts.isEmpty() || parts.any { it.isEmpty() || it.toIntOrNull() == null }) return null
    return parts.map { it.toInt() }
}

/**
 * 安装包下载阶段，与渲染层约定的 phase 字段逐字对应
 */
internal object UpdatePhase {
    const val IDLE = "idle"
    const val DOWNLOADING = "downloading"
    const val DOWNLOADED = "downloaded"
    const val INSTALLING = "installing"
    const val ERROR = "error"
}

/**
 * 持久化的下载状态，进程被杀后重新拉起仍能读回
 * @param phase - 当前阶段
 * @param percent - 进度百分比，总量未知时给 0
 * @param bytes - 已下载字节数
 * @param total - 总字节数，未知时给 0
 * @param fileName - 安装包文件名
 * @param filePath - 安装包完整路径
 * @param error - 失败原因
 * @param sha256 - 发布附件给出的 SHA-256，用于下载完成后与安装前复核
 */
internal data class UpdateState(
    val phase: String,
    val percent: Int = 0,
    val bytes: Long = 0L,
    val total: Long = 0L,
    val fileName: String? = null,
    val filePath: String? = null,
    val error: String? = null,
    val sha256: String? = null,
) {
    /**
     * 转成渲染层约定的 UpdateNativeState
     * @returns 可直接交给 JS 的对象
     */
    fun toJSObject(): JSObject = JSObject()
        .put("phase", phase)
        .put("percent", percent)
        .put("bytes", bytes)
        .put("total", total)
        .put("fileName", fileName ?: JSONObject.NULL)
        .put("filePath", filePath ?: JSONObject.NULL)
        .put("error", error ?: JSONObject.NULL)
}

/**
 * 更新状态的偏好存储
 */
internal object SplayerUpdateStore {
    private const val PREFS_NAME = "splayer_update"
    private const val KEY_PHASE = "phase"
    private const val KEY_PERCENT = "percent"
    private const val KEY_BYTES = "bytes"
    private const val KEY_TOTAL = "total"
    private const val KEY_FILE_NAME = "fileName"
    private const val KEY_FILE_PATH = "filePath"
    private const val KEY_ERROR = "error"
    private const val KEY_SHA256 = "sha256"

    /**
     * 读回上次写入的状态
     * @param context - 任意上下文
     * @returns 没有存过时返回 idle
     */
    fun load(context: Context): UpdateState {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return UpdateState(
            phase = prefs.getString(KEY_PHASE, null) ?: UpdatePhase.IDLE,
            percent = prefs.getInt(KEY_PERCENT, 0),
            bytes = prefs.getLong(KEY_BYTES, 0L),
            total = prefs.getLong(KEY_TOTAL, 0L),
            fileName = prefs.getString(KEY_FILE_NAME, null),
            filePath = prefs.getString(KEY_FILE_PATH, null),
            error = prefs.getString(KEY_ERROR, null),
            sha256 = prefs.getString(KEY_SHA256, null),
        )
    }

    /**
     * 写入状态，进度回调很密所以用 apply 异步落盘
     * @param context - 任意上下文
     * @param state - 最新状态
     */
    fun save(context: Context, state: UpdateState) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putString(KEY_PHASE, state.phase)
            .putInt(KEY_PERCENT, state.percent)
            .putLong(KEY_BYTES, state.bytes)
            .putLong(KEY_TOTAL, state.total)
            .putString(KEY_FILE_NAME, state.fileName)
            .putString(KEY_FILE_PATH, state.filePath)
            .putString(KEY_ERROR, state.error)
            .putString(KEY_SHA256, state.sha256)
            .apply()
    }
}

/**
 * 一次下载的参数
 * @param urls - 已排好序的候选地址，前面是加速代理、最后一般是 GitHub 原始地址
 * @param fileName - 保存的安装包文件名
 * @param expectedSize - 预期大小，Content-Length 缺失时当总量；Atom 源未知时为 0
 * @param sha256 - 发布附件给出的 64 位小写 SHA-256 摘要
 */
internal data class UpdateDownloadSpec(
    val urls: List<String>,
    val fileName: String,
    val expectedSize: Long,
    val sha256: String,
)

/**
 * 安装包下载前台服务，下载中退出界面也能继续
 */
class SplayerUpdateService : Service() {
    /** 下载状态、线程与代次共用的锁，确保旧线程不能覆盖新任务的发布结果 */
    private val stateLock = Any()

    /** 当前下载线程，仅在持有 stateLock 时读写 */
    private var worker: Thread? = null

    /** 任务代次，线程发现代次变了就自己退出 */
    @Volatile
    private var generation = 0

    /** 正在进行的那次 HTTP 请求，仅在持有 stateLock 时读写 */
    private var activeCall: Call? = null

    /** 最近一次 onStartCommand 的 startId，stopSelf 只结束自己那一次启动 */
    private var latestStartId = 0

    private val updateClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .followRedirects(true)
            .followSslRedirects(true)
            .retryOnConnectionFailure(true)
            .connectTimeout(CONNECT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .writeTimeout(READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .addNetworkInterceptor { chain ->
                val request = chain.request()
                if (!request.url.isHttps) {
                    throw UpdateIntegrityException("更新下载仅允许 HTTPS，已拒绝不安全的请求")
                }
                chain.proceed(request)
            }
            .build()
    }

    companion object {
        /**
         * 用下载参数拉起前台服务
         * @param context - 任意上下文
         * @param spec - 下载参数
         */
        internal fun start(context: Context, spec: UpdateDownloadSpec) {
            val intent = Intent(context, SplayerUpdateService::class.java).apply {
                action = ACTION_START
                putStringArrayListExtra(EXTRA_URLS, ArrayList(spec.urls))
                putExtra(EXTRA_FILE_NAME, spec.fileName)
                putExtra(EXTRA_EXPECTED_SIZE, spec.expectedSize)
                putExtra(EXTRA_SHA256, spec.sha256)
            }
            ContextCompat.startForegroundService(context, intent)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val requestIntent = intent?.takeIf { it.action == ACTION_START }
        if (requestIntent == null) {
            // 进程被回收后系统可能用空意图把服务拉回来，没有下载参数只能直接收尾
            stopSelf()
            return START_NOT_STICKY
        }
        val spec = readSpec(requestIntent)
        if (spec == null) {
            val token = cancelWorker(startId)
            fail(token, "下载参数无效，已拒绝下载")
            return START_NOT_STICKY
        }
        startWorker(spec, startId)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        cancelWorker()
        // 走到这里说明服务被系统或用户结束，下载必然没下完，别把界面留在转圈状态
        synchronized(stateLock) {
            val current = SplayerUpdateStore.load(this)
            if (current.phase == UpdatePhase.DOWNLOADING) {
                val interrupted = current.copy(phase = UpdatePhase.ERROR, error = "下载已中断")
                SplayerUpdateStore.save(this, interrupted)
                SplayerUpdatePlugin.emitToJs(
                    SplayerUpdatePlugin.EVENT_PROGRESS,
                    interrupted.toJSObject(),
                )
            }
        }
        super.onDestroy()
    }

    /**
     * 从服务意图里取回下载参数
     * @param intent - 启动服务的意图
     * @returns 地址非 HTTPS、摘要或大小非法时返回 null
     */
    private fun readSpec(intent: Intent): UpdateDownloadSpec? {
        val urls = intent.getStringArrayListExtra(EXTRA_URLS)
            ?.filter { it.isNotBlank() }
            ?.takeIf { candidates -> candidates.all(UpdateIntegrityPolicy::isHttpsUrl) }
            .orEmpty()
        val fileName = intent.getStringExtra(EXTRA_FILE_NAME)
        val expectedSize = intent.getLongExtra(EXTRA_EXPECTED_SIZE, 0L)
        val sha256 = UpdateIntegrityPolicy.normalizeSha256(intent.getStringExtra(EXTRA_SHA256))
        if (urls.isEmpty() || fileName.isNullOrBlank() || expectedSize < 0L || sha256 == null) {
            return null
        }
        return UpdateDownloadSpec(
            urls = urls,
            fileName = fileName,
            expectedSize = expectedSize,
            sha256 = sha256,
        )
    }

    /**
     * 起下载线程，同时把上一次没跑完的任务停掉
     *
     * 重复调用 startDownload 必须先让旧线程退出，否则两个线程会同时写同一个临时文件；
     * 初始态在锁内写入，旧线程即使没在等待时间内退出也无法再覆盖新任务的状态
     * @param spec - 下载参数
     * @param startId - 本次 onStartCommand 的 startId
     */
    private fun startWorker(spec: UpdateDownloadSpec, startId: Int) {
        val initial = UpdateState(
            phase = UpdatePhase.DOWNLOADING,
            fileName = spec.fileName,
            total = spec.expectedSize,
            sha256 = spec.sha256,
        )
        val running: Thread?
        val call: Call?
        val token: Int
        synchronized(stateLock) {
            latestStartId = startId
            generation++
            token = generation
            call = activeCall
            activeCall = null
            running = worker
            worker = null
            SplayerUpdateStore.save(this, initial)
        }
        call?.let { request -> runCatching { request.cancel() } }
        beginForeground(initial)
        running?.let { thread -> runCatching { thread.join(CANCEL_JOIN_MS) } }
        val thread = Thread({ runDownload(spec, token) }, "SplayerUpdateWorker")
        synchronized(stateLock) {
            if (token != generation) return
            worker = thread
        }
        thread.start()
    }

    /**
     * 取消当前下载并等待旧线程退出
     * @param startId - 新启动请求的 startId，取消自旧任务时无需传入
     * @returns 取消后新的任务代次
     */
    private fun cancelWorker(startId: Int? = null): Int {
        val running: Thread?
        val call: Call?
        val token: Int
        synchronized(stateLock) {
            if (startId != null) latestStartId = startId
            generation++
            token = generation
            call = activeCall
            activeCall = null
            running = worker
            worker = null
        }
        call?.let { request -> runCatching { request.cancel() } }
        running?.let { thread -> runCatching { thread.join(CANCEL_JOIN_MS) } }
        return token
    }

    /**
     * 下载主流程，按传入顺序逐个地址尝试，全部失败才置错误态
     * @param spec - 下载参数
     * @param token - 任务代次，和 generation 不一致说明已被新任务取代
     */
    private fun runDownload(spec: UpdateDownloadSpec, token: Int) {
        val directory = File(filesDir, UPDATE_DIR)
        if (!directory.exists() && !directory.mkdirs()) {
            fail(token, "无法创建下载目录")
            return
        }
        val target = File(directory, spec.fileName)
        val staging = File(directory, spec.fileName + PART_SUFFIX)
        var finished = false
        var failure = "所有候选地址都下载失败"
        for (url in spec.urls) {
            if (token != generation) return
            try {
                downloadFromUrl(url, spec, staging, token)
                finished = true
                break
            } catch (error: UpdateIntegrityException) {
                synchronized(stateLock) {
                    if (token != generation) return
                    staging.delete()
                }
                fail(token, "安装包完整性校验失败：${describe(error)}")
                return
            } catch (error: Exception) {
                // 超时、非 2xx、返回网页、断流都按"换下一个候选"处理，不给用户弹错误
                failure = describe(error)
                Log.w(TAG, "候选地址下载失败（$url）：$failure")
            }
        }
        if (token != generation) {
            return
        }
        if (!finished) {
            staging.delete()
            fail(token, failure)
            return
        }
        completeDownload(target, staging, spec, token)
    }

    /**
     * 把临时文件改成正式安装包并收尾
     * @param target - 目标安装包
     * @param staging - 下载用的临时文件
     * @param spec - 本次下载参数，提供摘要与预期大小
     * @param token - 任务代次，校验期间被新任务取代时不再发布结果
     */
    private fun completeDownload(
        target: File,
        staging: File,
        spec: UpdateDownloadSpec,
        token: Int,
    ) {
        val verifiedSize = try {
            UpdateIntegrityPolicy.verifyFile(staging, spec.expectedSize, spec.sha256)
        } catch (error: IOException) {
            synchronized(stateLock) {
                if (token != generation) return
                staging.delete()
            }
            fail(token, "安装包完整性校验失败：${describe(error)}")
            return
        }
        // 改正式文件名、发布结果与结束服务在同一临界区内完成，新任务无法插入其间
        synchronized(stateLock) {
            if (token != generation) return
            if (target.exists() && !target.delete()) {
                staging.delete()
                fail(token, "无法覆盖旧安装包")
                return
            }
            if (!staging.renameTo(target)) {
                staging.delete()
                fail(token, "无法写入安装包")
                return
            }
            if (target.length() != verifiedSize) {
                target.delete()
                fail(token, "安装包大小与发布信息不一致，已拒绝安装包")
                return
            }
            publishLocked(
                UpdateState(
                    phase = UpdatePhase.DOWNLOADED,
                    percent = 100,
                    bytes = verifiedSize,
                    total = verifiedSize,
                    fileName = target.name,
                    filePath = target.absolutePath,
                    sha256 = spec.sha256,
                ),
            )
            notifyFinal(getString(R.string.notification_update_downloaded_title), target.name)
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
            stopSelf(latestStartId)
        }
    }

    /**
     * 下载失败，把可读原因写进状态并退出服务
     * @param token - 任务代次，已被取代时直接忽略
     * @param message - 失败原因
     */
    private fun fail(token: Int, message: String) {
        synchronized(stateLock) {
            if (token != generation) return
            Log.w(TAG, "更新下载失败：$message")
            val current = SplayerUpdateStore.load(this)
            publishLocked(current.copy(phase = UpdatePhase.ERROR, error = message))
            notifyFinal(getString(R.string.notification_update_failed_title), message)
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
            stopSelf(latestStartId)
        }
    }

    /**
     * 把单个地址流式写进临时文件，同时按百分比上报进度
     * @param url - 候选下载地址
     * @param spec - 下载参数，Content-Length 缺失时用 expectedSize 当总量
     * @param staging - 临时文件，每次尝试都从头覆盖
     * @param token - 任务代次
     * @returns 实际写入的字节数
     */
    private fun downloadFromUrl(url: String, spec: UpdateDownloadSpec, staging: File, token: Int): Long {
        if (!UpdateIntegrityPolicy.isHttpsUrl(url)) {
            throw UpdateIntegrityException("更新下载仅允许 HTTPS，已拒绝不安全的请求")
        }
        val request = Request.Builder()
            .url(url)
            .header("User-Agent", BROWSER_UA)
            .header("Accept", "*/*")
            .build()
        val call = updateClient.newCall(request)
        synchronized(stateLock) {
            if (token != generation) throw IOException("下载已取消")
            activeCall = call
        }
        try {
            call.execute().use { response ->
                if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
                val body = response.body
                // 加速代理失效时经常回 200 但内容是错误页，靠类型挡掉，换下一个候选
                val contentType = body.contentType()?.toString().orEmpty()
                if (contentType.contains("text/html", ignoreCase = true)) {
                    throw IOException("返回网页而不是安装包")
                }
                val declared = body.contentLength()
                if (spec.expectedSize > 0L && declared >= 0L && declared != spec.expectedSize) {
                    throw UpdateIntegrityException("安装包大小与发布信息不一致，已拒绝下载")
                }
                val total = if (spec.expectedSize > 0L) spec.expectedSize else declared.coerceAtLeast(0L)
                staging.parentFile?.let { parent -> if (!parent.exists()) parent.mkdirs() }
                var written = 0L
                var lastPercent = -1
                var lastTickAt = 0L
                staging.outputStream().use { sink ->
                    body.byteStream().use { input ->
                        val buffer = ByteArray(COPY_BUFFER_BYTES)
                        while (true) {
                            if (token != generation) throw IOException("下载已取消")
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (read == 0) continue
                            if (spec.expectedSize > 0L && written > spec.expectedSize - read) {
                                throw UpdateIntegrityException("安装包大小与发布信息不一致，已拒绝下载")
                            }
                            sink.write(buffer, 0, read)
                            written += read
                            if (total > 0L) {
                                val percent = ((written.toDouble() / total.toDouble()) * 100.0)
                                    .toInt()
                                    .coerceIn(0, 99)
                                if (percent > lastPercent) {
                                    lastPercent = percent
                                    lastTickAt = SystemClock.elapsedRealtime()
                                    val state = UpdateState(
                                        phase = UpdatePhase.DOWNLOADING,
                                        percent = percent,
                                        bytes = written,
                                        total = total,
                                        fileName = spec.fileName,
                                        sha256 = spec.sha256,
                                    )
                                    if (!publishIfCurrent(token, state)) {
                                        throw IOException("下载已取消")
                                    }
                                }
                            } else {
                                val now = SystemClock.elapsedRealtime()
                                if (now - lastTickAt >= PROGRESS_MIN_INTERVAL_MS) {
                                    lastTickAt = now
                                    val state = UpdateState(
                                        phase = UpdatePhase.DOWNLOADING,
                                        bytes = written,
                                        fileName = spec.fileName,
                                        sha256 = spec.sha256,
                                    )
                                    if (!publishIfCurrent(token, state)) {
                                        throw IOException("下载已取消")
                                    }
                                }
                            }
                        }
                    }
                }
                if (spec.expectedSize > 0L && written != spec.expectedSize) {
                    throw UpdateIntegrityException("安装包大小与发布信息不一致，已拒绝下载")
                }
                if (written <= 0L) throw IOException("没有读到任何数据")
                return written
            }
        } finally {
            synchronized(stateLock) {
                if (activeCall === call) activeCall = null
            }
        }
    }

    /**
     * 仅当任务代次仍有效时写状态存档、刷通知、推桥接事件
     * @param token - 任务代次
     * @param state - 最新状态
     * @returns 是否成功发布，false 表示任务已被新任务取代
     */
    private fun publishIfCurrent(token: Int, state: UpdateState): Boolean {
        synchronized(stateLock) {
            if (token != generation) return false
            publishLocked(state)
        }
        return true
    }

    /**
     * 写状态存档、刷通知、推桥接事件，调用方必须已持有 stateLock 并校验过代次
     * @param state - 最新状态
     */
    private fun publishLocked(state: UpdateState) {
        SplayerUpdateStore.save(this, state)
        updateNotification(state)
        SplayerUpdatePlugin.emitToJs(SplayerUpdatePlugin.EVENT_PROGRESS, state.toJSObject())
    }

    /**
     * 进入前台服务并挂上进度通知
     * @param state - 当前状态
     */
    private fun beginForeground(state: UpdateState) {
        ensureChannel()
        val notification = buildProgressNotification(state)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (error: Exception) {
            // 通知权限缺失时不至于让整条下载失败，只是通知会缺席
            Log.w(TAG, "进入前台服务失败：${error.message}")
        }
    }

    /**
     * 原地更新下载通知
     * @param state - 当前状态
     */
    private fun updateNotification(state: UpdateState) {
        runCatching { notificationManager().notify(NOTIFICATION_ID, buildProgressNotification(state)) }
            .onFailure { Log.w(TAG, "更新下载通知失败：${it.message}") }
    }

    /**
     * 下载结束后的终态通知，可点击回到应用
     * @param title - 通知标题
     * @param text - 通知正文
     */
    private fun notifyFinal(title: String, text: String) {
        ensureChannel()
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_music)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(false)
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(true)
            .setContentIntent(openAppIntent())
            .build()
        runCatching { notificationManager().notify(NOTIFICATION_ID, notification) }
            .onFailure { Log.w(TAG, "更新终态通知失败：${it.message}") }
    }

    /**
     * 构建带进度的下载通知
     * @param state - 当前状态
     * @returns 通知实例
     */
    private fun buildProgressNotification(state: UpdateState): Notification {
        val hasTotal = state.total > 0L
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_music)
            .setContentTitle(getString(R.string.notification_update_downloading_title))
            .setContentText(progressText(state))
            .setProgress(100, if (hasTotal) state.percent else 0, !hasTotal)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setShowWhen(false)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(openAppIntent())
            .build()
    }

    /**
     * 通知正文：有总量报百分比与大小，没有总量只报已下载字节
     * @param state - 当前状态
     * @returns 通知正文
     */
    private fun progressText(state: UpdateState): String {
        if (state.total <= 0L) return "已下载 ${formatSize(state.bytes)}"
        return String.format(
            Locale.US,
            "%d%% · %s / %s",
            state.percent,
            formatSize(state.bytes),
            formatSize(state.total),
        )
    }

    /**
     * 字节数换算成人类可读尺寸
     * @param bytes - 字节数
     * @returns 形如 12.3 MB 的字符串
     */
    private fun formatSize(bytes: Long): String = when {
        bytes >= 1024L * 1024L -> String.format(Locale.US, "%.1f MB", bytes / 1024.0 / 1024.0)
        bytes >= 1024L -> String.format(Locale.US, "%.1f KB", bytes / 1024.0)
        else -> "$bytes B"
    }

    /**
     * 点击通知回到应用并带上更新进度标记
     * @returns 可复用的 PendingIntent
     */
    private fun openAppIntent(): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(SplayerUpdatePlugin.EXTRA_OPEN_PROGRESS, true)
        }
        return PendingIntent.getActivity(
            this,
            NOTIFICATION_ID,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun notificationManager(): NotificationManager =
        getSystemService(NotificationManager::class.java)

    /**
     * 建下载通知渠道，已存在就不重建，免得用户调过的设置被覆盖
     */
    private fun ensureChannel() {
        val manager = notificationManager() ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.notification_channel_update),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.notification_update_downloading_title)
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    /**
     * 把异常翻成能显示在通知栏的一句话
     * @param error - 捕获到的异常
     * @returns 可读原因
     */
    private fun describe(error: Exception): String =
        error.message?.takeIf { it.isNotBlank() } ?: error.javaClass.simpleName
}
