package com.splayer.next.plugins

import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Base64
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.splayer.next.R
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.max

/** 桌面音频采集事件桥，插件在 load 时挂接收方，服务只负责把事件投进来 */
internal object SplayerAudioCaptureBridge {
    /** 事件接收方，由插件在加载时注册 */
    interface Sink {
        /**
         * 推送一条采集事件
         * @param event - 事件名，取值 pcm / state
         * @param payload - 事件负载
         */
        fun emit(event: String, payload: JSObject)
    }

    /** 当前插件的事件接收方，未注册时事件直接丢弃 */
    @Volatile
    var sink: Sink? = null

    /**
     * 推送事件
     * @param event - 事件名
     * @param payload - 事件负载
     */
    fun emit(event: String, payload: JSObject) {
        sink?.emit(event, payload)
    }
}

/**
 * 桌面音频采集前台服务
 *
 * Android 14 起取 MediaProjection 要求 mediaProjection 类型的前台服务已在运行，
 * 所以录屏授权凭证交给本服务：先起前台通知，再取投影、建 AudioRecord，
 * 由服务把声音降到 8 kHz 单声道后抛给插件
 */
class SplayerAudioCaptureService : Service() {
    companion object {
        /** 启动采集 */
        const val ACTION_START = "com.splayer.next.action.AUDIO_CAPTURE_START"

        /** 录屏授权结果码，随 Intent 传进来 */
        const val EXTRA_RESULT_CODE = "resultCode"

        /** 录屏授权结果数据，随 Intent 传进来 */
        const val EXTRA_RESULT_DATA = "resultData"

        /** 采集通知通道，独立于播放通知 */
        private const val CAPTURE_CHANNEL_ID = "splayer_audio_capture"

        /** 采集通知 id，与播放通知错开 */
        private const val CAPTURE_NOTIFICATION_ID = 1002

        /** 目标采样率，指纹匹配只认 8 kHz */
        private const val OUTPUT_RATE = 8000

        /** 单条 pcm 事件的样本数，100ms 一块，够识别又不会把事件桥压垮 */
        private const val CHUNK_SAMPLES = OUTPUT_RATE / 10

        /** 单次最多采集的秒数，兜底防止调用方漏了停止 */
        private const val MAX_SECONDS = 30

        /** 采集音源的首选采样率，设备拒绝时逐级降级 */
        private val INPUT_RATES = intArrayOf(48000, 44100, 16000)

        /** 日志标签 */
        private const val TAG = "SplayerAudioCapture"

        /** 当前在跑的实例，插件停止时直接找它，不再另起一次服务 */
        @Volatile
        private var running: SplayerAudioCaptureService? = null

        /** 主线程 handler，停止请求从这里排队 */
        private val mainHandler = Handler(Looper.getMainLooper())

        /**
         * 带上录屏授权凭证启动采集服务
         * @param context - 任意应用上下文
         * @param resultCode - 录屏授权结果码
         * @param data - 录屏授权结果数据
         */
        fun start(context: Context, resultCode: Int, data: Intent) {
            val intent =
                Intent(context, SplayerAudioCaptureService::class.java)
                    .setAction(ACTION_START)
                    .putExtra(EXTRA_RESULT_CODE, resultCode)
                    .putExtra(EXTRA_RESULT_DATA, data)
            ContextCompat.startForegroundService(context, intent)
        }

        /** 停止采集并退出服务 */
        fun stop() {
            val service = running ?: return
            mainHandler.post { service.shutdown() }
        }
    }

    /** 采集线程，AudioRecord 读取必须离开主线程 */
    private var worker: Thread? = null

    /** 是否仍在采集，置 false 后采集循环自行退出 */
    @Volatile
    private var capturing = false

    /** 当前持有的投影，释放时先置空再停，避免回调重入 */
    private var projection: MediaProjection? = null

    /** 当前持有的录音对象 */
    private var record: AudioRecord? = null

    /** 当前录音会话 id，用于向音频焦点策略标明自身录音，避免把听歌识曲当成其他应用录音 */
    private var recordSessionId = 0

    /** 输入采样率，降采样时要用 */
    private var inputRate = 0

    /** 输入是否立体声，降采样前先做声道平均 */
    private var stereo = false

    /** 当前正在填充的样本块，发完立即清空，不累积历史 */
    private val chunk = FloatArray(CHUNK_SAMPLES)

    /** 当前样本块已填样本数 */
    private var chunkFill = 0

    /** 已发出的样本总数，用于兜底时长 */
    private var emittedSamples = 0

    /** 投影被系统或用户收回时的收尾 */
    private val projectionCallback =
        object : MediaProjection.Callback() {
            override fun onStop() {
                shutdown()
            }
        }

    override fun onCreate() {
        super.onCreate()
        running = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action != ACTION_START) {
            stopSelf()
            return START_NOT_STICKY
        }
        val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
        @Suppress("DEPRECATION")
        val data = intent.getParcelableExtra<Intent>(EXTRA_RESULT_DATA)
        if (resultCode != Activity.RESULT_OK || data == null) {
            fail("permission-denied", "缺少录屏授权结果")
            return START_NOT_STICKY
        }
        startCapture(resultCode, data)
        return START_NOT_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        val wasCapturing = capturing
        stopCapture()
        if (wasCapturing) deliverState("stopped")
        if (running === this) running = null
        super.onDestroy()
    }

    /**
     * 取投影并开始采集
     * @param resultCode - 录屏授权结果码
     * @param data - 录屏授权结果数据
     */
    private fun startCapture(resultCode: Int, data: Intent) {
        if (capturing) return
        if (!beginForeground()) return
        val manager = getSystemService(MediaProjectionManager::class.java)
        val activeProjection =
            try {
                manager?.getMediaProjection(resultCode, data)
            } catch (error: Exception) {
                Log.w(TAG, "取投影失败", error)
                null
            }
        if (activeProjection == null) {
            fail("permission-denied", "无法获取录屏授权")
            return
        }
        activeProjection.registerCallback(projectionCallback, mainHandler)
        projection = activeProjection
        val recorder = createRecorder(activeProjection)
        if (recorder == null) {
            fail("capture-failed", "无法创建 AudioRecord")
            return
        }
        val started =
            try {
                recorder.startRecording()
                true
            } catch (error: Exception) {
                Log.w(TAG, "启动录音失败", error)
                false
            }
        if (!started) {
            recorder.release()
            fail("capture-failed", "无法启动 AudioRecord")
            return
        }
        record = recorder
        recordSessionId = recorder.audioSessionId
        if (recordSessionId != 0) SplayerPlayerBridge.ownRecordingSessionIds.add(recordSessionId)
        capturing = true
        deliverState("capturing")
        worker = Thread({ pump(recorder) }, "SplayerAudioCaptureWorker").also { it.start() }
    }

    /**
     * 起前台通知，Android 14 起取投影前必须先有 mediaProjection 类型的前台服务
     * @returns 前台服务是否已就绪
     */
    private fun beginForeground(): Boolean {
        val manager = getSystemService(NotificationManager::class.java)
        if (manager?.getNotificationChannel(CAPTURE_CHANNEL_ID) == null) {
            val channel =
                NotificationChannel(
                    CAPTURE_CHANNEL_ID,
                    getString(R.string.notification_channel_audio_capture),
                    NotificationManager.IMPORTANCE_LOW,
                )
            channel.setShowBadge(false)
            manager?.createNotificationChannel(channel)
        }
        val notification =
            NotificationCompat.Builder(this, CAPTURE_CHANNEL_ID)
                .setContentTitle(getString(R.string.notification_audio_capture_title))
                .setContentText(getString(R.string.notification_audio_capture_text))
                .setSmallIcon(R.drawable.ic_stat_music)
                .setOngoing(true)
                .setSilent(true)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .build()
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    CAPTURE_NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION,
                )
            } else {
                startForeground(CAPTURE_NOTIFICATION_ID, notification)
            }
            true
        } catch (error: Exception) {
            Log.w(TAG, "起前台服务失败", error)
            fail("permission-denied", "无法启动采集前台服务")
            false
        }
    }

    /**
     * 按投影构造采集器，优先 48 kHz 立体声，设备拒绝时依次降级
     * @param activeProjection - 已授权的投影
     * @returns 已初始化的 AudioRecord，全部降级失败时为 null
     */
    private fun createRecorder(activeProjection: MediaProjection): AudioRecord? {
        val config =
            AudioPlaybackCaptureConfiguration.Builder(activeProjection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .build()
        val channelMasks =
            intArrayOf(AudioFormat.CHANNEL_IN_STEREO, AudioFormat.CHANNEL_IN_MONO)
        for (rate in INPUT_RATES) {
            for (channelMask in channelMasks) {
                val minBuffer =
                    AudioRecord.getMinBufferSize(rate, channelMask, AudioFormat.ENCODING_PCM_FLOAT)
                if (minBuffer <= 0) continue
                val channels = if (channelMask == AudioFormat.CHANNEL_IN_STEREO) 2 else 1
                // 缓冲按 100ms 准备，太小会因读取不及时丢帧
                val bufferBytes = max(minBuffer * 2, rate / 10 * channels * Float.SIZE_BYTES)
                val recorder =
                    try {
                        AudioRecord.Builder()
                            .setAudioFormat(
                                AudioFormat.Builder()
                                    .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
                                    .setSampleRate(rate)
                                    .setChannelMask(channelMask)
                                    .build(),
                            ).setBufferSizeInBytes(bufferBytes)
                            .setAudioPlaybackCaptureConfig(config)
                            .build()
                    } catch (error: Exception) {
                        Log.w(TAG, "采集器构造失败 rate=$rate mask=$channelMask", error)
                        null
                    } ?: continue
                if (recorder.state != AudioRecord.STATE_INITIALIZED) {
                    recorder.release()
                    continue
                }
                inputRate = rate
                stereo = channelMask == AudioFormat.CHANNEL_IN_STEREO
                return recorder
            }
        }
        return null
    }

    /**
     * 采集循环：读 float 帧、线性插值降到 8 kHz、按块发送
     * @param recorder - 正在录音的采集器
     */
    private fun pump(recorder: AudioRecord) {
        val channels = if (stereo) 2 else 1
        val framesPerRead = max(inputRate / 100, 256)
        val buffer = FloatArray(framesPerRead * channels)
        val step = inputRate.toDouble() / OUTPUT_RATE
        var index = 0.0
        var previousIndex = -1.0
        var previous = 0.0
        var nextAt = 0.0
        while (capturing) {
            val read = recorder.read(buffer, 0, buffer.size, AudioRecord.READ_BLOCKING)
            if (read < 0) {
                // 通道异常或已被停止：退出循环，异常时补报错误，避免空转吃 CPU
                if (capturing) {
                    mainHandler.post { fail("capture-failed", "采集通道异常：$read") }
                }
                break
            }
            if (read == 0) continue
            val frames = read / channels
            for (frame in 0 until frames) {
                val base = frame * channels
                val current =
                    if (channels == 2) {
                        (buffer[base] + buffer[base + 1]) / 2f
                    } else {
                        buffer[base]
                    }.toDouble()
                if (previousIndex < 0) {
                    previous = current
                    previousIndex = index
                }
                while (capturing && nextAt <= index) {
                    val cross = (nextAt - previousIndex).toFloat().coerceIn(0f, 1f)
                    push(previous + (current - previous) * cross)
                    nextAt += step
                }
                previous = current
                previousIndex = index
                index += 1.0
            }
        }
    }

    /**
     * 追加一个 8 kHz 样本，攒满一块就发出去
     * @param value - 单声道样本值
     */
    private fun push(value: Double) {
        chunk[chunkFill++] = value.toFloat()
        if (chunkFill < CHUNK_SAMPLES) return
        emitChunk()
        if (emittedSamples >= OUTPUT_RATE * MAX_SECONDS) {
            mainHandler.post { shutdown() }
        }
    }

    /** 把当前样本块按小端 float32 编码成 base64 发出，发完即弃 */
    private fun emitChunk() {
        if (chunkFill == 0) return
        val bytes = ByteBuffer.allocate(chunkFill * Float.SIZE_BYTES).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until chunkFill) {
            bytes.putFloat(chunk[i])
        }
        val payload = JSObject()
        payload.put("data", Base64.encodeToString(bytes.array(), Base64.NO_WRAP))
        payload.put("samples", chunkFill)
        payload.put("sampleRate", OUTPUT_RATE)
        SplayerAudioCaptureBridge.emit("pcm", payload)
        emittedSamples += chunkFill
        chunkFill = 0
    }

    /** 停止采集并释放录音、投影资源，服务本身是否销毁由调用方决定 */
    private fun stopCapture() {
        capturing = false
        if (recordSessionId != 0) SplayerPlayerBridge.ownRecordingSessionIds.remove(recordSessionId)
        recordSessionId = 0
        val recorder = record
        record = null
        if (recorder != null) {
            runCatching { recorder.stop() }
            runCatching { recorder.release() }
        }
        worker?.let { thread -> runCatching { thread.join(500) } }
        worker = null
        val activeProjection = projection
        projection = null
        if (activeProjection != null) {
            runCatching { activeProjection.unregisterCallback(projectionCallback) }
            runCatching { activeProjection.stop() }
        }
        chunkFill = 0
        emittedSamples = 0
    }

    /** 采集结束的统一收尾：停采集、报停止、撤通知并退出服务 */
    private fun shutdown() {
        val wasCapturing = capturing
        stopCapture()
        if (wasCapturing) deliverState("stopped")
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /**
     * 采集失败：停掉采集、报错误状态并退出服务，绝不静默
     * @param code - 稳定错误码，取值 unsupported / permission-denied / capture-failed
     * @param message - 诊断信息
     */
    private fun fail(code: String, message: String) {
        Log.w(TAG, "采集失败 $code $message")
        stopCapture()
        deliverState("error", code, message)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /**
     * 推送采集状态
     * @param state - 取值 capturing / stopped / error
     * @param code - 错误码，仅 error 时给出
     * @param message - 诊断信息，仅 error 时给出
     */
    private fun deliverState(state: String, code: String? = null, message: String? = null) {
        val payload = JSObject()
        payload.put("state", state)
        if (code != null) payload.put("code", code)
        if (message != null) payload.put("message", message)
        SplayerAudioCaptureBridge.emit("state", payload)
    }
}
