package com.splayer.next.plugins

import android.Manifest
import android.content.ContentResolver
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Size
import androidx.activity.result.ActivityResult
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets

/**
 * 本地曲库插件
 *
 * 负责 MediaStore 音频枚举、读取音频权限申请、外挂歌词选择、播放文件物化与缓存清理。
 * 扫描结果以 JSON 数组写入缓存目录，由渲染层的 library 适配器读回并归一化为 Track，
 * 曲库索引的持久化与查询都在渲染层完成，这里只提供设备侧能力。
 */
@CapacitorPlugin(
    name = "SplayerLibrary",
    permissions = [
        Permission(
            alias = "mediaAudio",
            strings = [Manifest.permission.READ_MEDIA_AUDIO],
        ),
        Permission(
            alias = "externalStorage",
            strings = [Manifest.permission.READ_EXTERNAL_STORAGE],
        ),
    ],
)
class SplayerLibraryPlugin : Plugin() {

    /** 扫描结果文件，固定落盘位置便于渲染层复用 */
    private val scanFile: File
        get() = File(File(getContext().cacheDir, "scan"), "library-scan.json")

    /** 播放物化目录 */
    private val playbackDir: File
        get() = File(getContext().cacheDir, "playback")

    /** 专辑封面缓存目录 */
    private val coverDir: File
        get() = File(getContext().cacheDir, "covers")

    /** 外挂歌词临时目录 */
    private val lyricDir: File
        get() = File(getContext().cacheDir, "lyrics")

    /**
     * 查询读取音频的权限状态
     *
     * @param call - 原生调用，回调 `{granted, partial}`
     */
    @PluginMethod
    fun checkPermission(call: PluginCall) {
        call.resolve(permissionSnapshot())
    }

    /**
     * 申请读取音频的权限，按系统版本选择 READ_MEDIA_AUDIO 或 READ_EXTERNAL_STORAGE
     *
     * @param call - 原生调用，结果在权限回调中回传
     */
    @PluginMethod
    fun requestPermission(call: PluginCall) {
        val snapshot = permissionSnapshot()
        if (snapshot.getBool("granted") == true) {
            call.resolve(snapshot)
            return
        }
        requestPermissionForAlias(requiredAlias(), call, "permissionCallback")
    }

    /** 权限回调，回传最新的授权快照 */
    @PermissionCallback
    private fun permissionCallback(call: PluginCall) {
        call.resolve(permissionSnapshot())
    }

    /**
     * 枚举设备音频，结果写入缓存目录的 JSON 文件
     *
     * @param call - 原生调用，回调 `{path, count}`
     */
    @PluginMethod
    fun scan(call: PluginCall) {
        if (permissionSnapshot().getBool("granted") != true) {
            call.reject("没有读取音频的权限", "PERMISSION_DENIED")
            return
        }
        val context = getContext()
        Thread {
            try {
                val rows = queryAudioRows(context)
                emitProgress("enumerating", 0, rows.size)
                scanFile.parentFile?.mkdirs()
                val array = JSONArray()
                val probe = rows.size <= MAX_PROBE_TRACKS
                rows.forEachIndexed { index, row ->
                    val audio = if (probe) probeAudio(context, row.uri) else AudioProbe()
                    array.put(row.toJson(audio))
                    if (index % PROGRESS_STEP == 0 || index == rows.lastIndex) {
                        emitProgress("metadata", index + 1, rows.size)
                    }
                }
                scanFile.writeText(array.toString())
                emitProgress("done", rows.size, rows.size)
                call.resolve(JSObject().apply {
                    put("path", scanFile.absolutePath)
                    put("count", rows.size)
                })
            } catch (error: Exception) {
                call.reject("扫描失败: ${error.message}", "SCAN_FAILED")
            }
        }.start()
    }

    /**
     * 选择外挂歌词文件并读回文本
     *
     * @param call - 原生调用，选中时回调 `{path, text, name}`，取消时无返回
     */
    @PluginMethod
    fun pickLyricFile(call: PluginCall) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
        }
        startActivityForResult(call, intent, "lyricFilePicked")
    }

    /** 歌词文件选择回调 */
    @ActivityCallback
    private fun lyricFilePicked(call: PluginCall, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != android.app.Activity.RESULT_OK || uri == null) {
            // 取消时按契约返回 undefined，调用方用真值判断
            call.resolve()
            return
        }
        val context = getContext()
        Thread {
            try {
                val bytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() }
                    ?: throw IllegalStateException("无法读取所选文件")
                val text = decodeText(bytes)
                val name = displayNameOf(context.contentResolver, uri)
                lyricDir.mkdirs()
                val target = File(lyricDir, "lyric-${System.currentTimeMillis()}.lrc")
                target.writeText(text)
                call.resolve(JSObject().apply {
                    put("path", target.absolutePath)
                    put("text", text)
                    put("name", name)
                })
            } catch (error: Exception) {
                call.reject("读取歌词失败: ${error.message}", "LYRIC_READ_FAILED")
            }
        }.start()
    }

    /**
     * 把不可直接播放的媒体复制到私有缓存，返回 file:// 地址
     *
     * content:// 交给系统解析，file:// 与裸路径仅允许应用私有目录，避免复制任意文件
     * @param call - 原生调用，需 `uri` 与 `token`
     */
    @PluginMethod
    fun materializeForPlayback(call: PluginCall) {
        val uriText = call.getString("uri")
        if (uriText.isNullOrBlank()) {
            call.reject("缺少 uri", "INVALID_ARGUMENT")
            return
        }
        val token = sanitizeToken(call.getString("token") ?: "current")
        val context = getContext()
        Thread {
            try {
                val uri = Uri.parse(uriText)
                val extension = extensionOf(context.contentResolver, uri)
                playbackDir.mkdirs()
                val target = File(playbackDir, "$token$extension")
                if (!target.exists() || target.length() == 0L) {
                    openMaterializeStream(context, uri)?.use { input ->
                        target.outputStream().use { output -> input.copyTo(output) }
                    } ?: throw IllegalStateException("无法打开媒体")
                }
                call.resolve(JSObject().apply { put("url", "file://" + target.absolutePath) })
            } catch (error: Exception) {
                call.reject("物化播放文件失败: ${error.message}", "MATERIALIZE_FAILED")
            }
        }.start()
    }

    /**
     * 清理播放物化缓存
     *
     * @param call - 原生调用，回调释放的字节数
     */
    @PluginMethod
    fun clearPlaybackCache(call: PluginCall) {
        Thread {
            var bytes = 0L
            playbackDir.listFiles()?.forEach { file ->
                bytes += file.length()
                file.delete()
            }
            call.resolve(JSObject().apply { put("bytes", bytes) })
        }.start()
    }

    /**
     * 查找音频同目录的歌词文件
     *
     * 只返回与音频同名的候选，格式优先级由渲染层决定；目录不可读时返回空列表
     *
     * @param call - 原生调用，需 `uri`，回调 `{items}`，每项为 `{path, name}`
     */
    @PluginMethod
    fun findSidecarLyrics(call: PluginCall) {
        val uriText = call.getString("uri")
        if (uriText.isNullOrBlank()) {
            call.reject("缺少 uri", "INVALID_ARGUMENT")
            return
        }
        val context = getContext()
        Thread {
            val items = JSONArray()
            try {
                sidecarCandidates(context, Uri.parse(uriText)).forEach { (path, name) ->
                    items.put(JSObject().apply {
                        put("path", path)
                        put("name", name)
                    })
                }
            } catch (error: Exception) {
                // 目录不可读时按无外挂歌词处理，不能打断播放
            }
            call.resolve(JSObject().apply { put("items", items) })
        }.start()
    }

    /**
     * 读取歌词文件文本
     *
     * 支持 content:// 与 file:// 地址，超出上限时截断，读取失败时返回空串
     *
     * @param call - 原生调用，需 `uri`，回调 `{text}`
     */
    @PluginMethod
    fun readLyricText(call: PluginCall) {
        val uriText = call.getString("uri")
        if (uriText.isNullOrBlank()) {
            call.reject("缺少 uri", "INVALID_ARGUMENT")
            return
        }
        val context = getContext()
        Thread {
            val text = try {
                openLyricStream(context, uriText)?.use { stream -> decodeText(readLimited(stream)) } ?: ""
            } catch (error: Exception) {
                ""
            }
            call.resolve(JSObject().apply { put("text", text) })
        }.start()
    }

    /**
     * 枚举音频同目录同名的歌词候选
     *
     * 新版按 RELATIVE_PATH 在 MediaStore.Files 中匹配，旧版按 DATA 目录匹配；
     * 音频本身是普通文件路径时直接列目录
     *
     * @param context - 应用上下文
     * @param audioUri - 音频 uri
     * @returns 可读地址与文件名的组合
     */
    private fun sidecarCandidates(context: Context, audioUri: Uri): List<Pair<String, String>> {
        if (audioUri.scheme == "file") {
            val audio = File(audioUri.path ?: return emptyList())
            return fileSidecars(audio.parentFile ?: return emptyList(), audio.nameWithoutExtension)
        }
        if (audioUri.scheme != "content") return emptyList()

        val resolver = context.contentResolver
        val modern = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
        val projection = if (modern) {
            arrayOf(OpenableColumns.DISPLAY_NAME, MediaStore.Audio.Media.RELATIVE_PATH)
        } else {
            @Suppress("DEPRECATION")
            arrayOf(OpenableColumns.DISPLAY_NAME, MediaStore.Audio.Media.DATA)
        }
        var displayName: String? = null
        var location: String? = null
        resolver.query(audioUri, projection, null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                displayName = cursor.getString(0)
                location = cursor.getString(1)
            }
        }
        val audioName = displayName ?: audioUri.lastPathSegment ?: return emptyList()
        val base = audioName.substringBeforeLast('.', audioName)
        if (base.isBlank()) return emptyList()

        val filesUri = MediaStore.Files.getContentUri("external")
        val selection: String
        val arguments: Array<String>
        if (modern) {
            val relativePath = location ?: return emptyList()
            selection = "${MediaStore.Files.FileColumns.RELATIVE_PATH} = ? " +
                "AND LOWER(${MediaStore.Files.FileColumns.DISPLAY_NAME}) LIKE ?"
            arguments = arrayOf(relativePath, "${base.lowercase()}.%")
        } else {
            @Suppress("DEPRECATION")
            val directory = location?.substringBeforeLast('/') ?: return emptyList()
            selection = "${MediaStore.Files.FileColumns.DATA} LIKE ?"
            arguments = arrayOf("$directory/$base.%")
        }
        val candidates = mutableListOf<Pair<String, String>>()
        resolver.query(
            filesUri,
            arrayOf(MediaStore.Files.FileColumns._ID, MediaStore.Files.FileColumns.DISPLAY_NAME),
            selection,
            arguments,
            null,
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                val name = cursor.getString(1) ?: continue
                if (!isLyricName(name, base)) continue
                val uri = ContentUris.withAppendedId(filesUri, cursor.getLong(0))
                candidates.add(uri.toString() to name)
            }
        }
        return candidates
    }

    /**
     * 列出普通目录下的歌词候选
     *
     * @param directory - 音频所在目录
     * @param base - 音频去掉扩展名的文件名
     * @returns 可读地址与文件名的组合
     */
    private fun fileSidecars(directory: File, base: String): List<Pair<String, String>> =
        directory.listFiles()
            ?.filter { it.isFile && isLyricName(it.name, base) }
            ?.map { "file://${it.absolutePath}" to it.name }
            ?: emptyList()

    /**
     * 判断文件是否是与音频同名的歌词文件
     *
     * @param name - 候选文件名
     * @param base - 音频去掉扩展名的文件名
     * @returns 同名且扩展名属于歌词格式时为 true
     */
    private fun isLyricName(name: String, base: String): Boolean {
        val prefix = "${base.lowercase()}."
        if (!name.lowercase().startsWith(prefix)) return false
        return name.substringAfterLast('.').lowercase() in LYRIC_EXTENSIONS
    }

    /**
     * 打开歌词文件流
     *
     * file:// 与裸路径仅允许应用私有目录，content:// 交由系统解析
     * @param context - 应用上下文
     * @param path - content:// 地址、应用私有目录内的 file:// 地址或绝对路径
     * @returns 输入流，无法打开时为 null
     */
    private fun openLyricStream(context: Context, path: String): InputStream? {
        val uri = Uri.parse(path)
        return when (uri.scheme) {
            "content" -> context.contentResolver.openInputStream(uri)
            "file" -> AppFilePolicy.resolveInside(uri.path, AppFilePolicy.roots(context))?.inputStream()
            null -> AppFilePolicy.resolveInside(path, AppFilePolicy.roots(context))?.inputStream()
            else -> null
        }
    }

    /**
     * 按来源打开待物化的媒体流
     *
     * content:// 交由系统解析；file:// 与裸路径仅允许应用私有目录，避免复制任意文件
     * @param context - 应用上下文
     * @param uri - 媒体地址
     * @returns 输入流，来源不受支持或越界时为 null
     */
    private fun openMaterializeStream(context: Context, uri: Uri): InputStream? {
        return when (uri.scheme) {
            "content" -> context.contentResolver.openInputStream(uri)
            "file" -> AppFilePolicy.resolveInside(uri.path, AppFilePolicy.roots(context))?.inputStream()
            null -> AppFilePolicy.resolveInside(uri.path, AppFilePolicy.roots(context))?.inputStream()
            else -> null
        }
    }

    /**
     * 按上限读取流，避免超大文件占用内存
     *
     * @param stream - 输入流
     * @returns 读到的字节，最多 `MAX_LYRIC_BYTES`
     */
    private fun readLimited(stream: InputStream): ByteArray {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(LYRIC_BUFFER_SIZE)
        while (output.size() < MAX_LYRIC_BYTES) {
            val read = stream.read(buffer)
            if (read <= 0) break
            output.write(buffer, 0, minOf(read, MAX_LYRIC_BYTES - output.size()))
        }
        return output.toByteArray()
    }

    /**
     * 导出专辑封面为缓存文件
     *
     * MediaStore 不直接提供封面文件，优先取系统缩略图，失败时回退旧版 albumart 通道
     *
     * @param call - 原生调用，需 `albumId`，回调 `{path}`（无封面为 null）
     */
    @PluginMethod
    fun albumCover(call: PluginCall) {
        val albumIdText = call.getString("albumId")
        val albumId = albumIdText?.toLongOrNull()
        if (albumId == null || permissionSnapshot().getBool("granted") != true) {
            call.resolve(JSObject().apply { put("path", JSONObject.NULL) })
            return
        }
        val context = getContext()
        val target = File(coverDir, "album-$albumId.jpg")
        if (target.exists() && target.length() > 0L) {
            call.resolve(JSObject().apply { put("path", target.absolutePath) })
            return
        }
        Thread {
            val written = try {
                coverDir.mkdirs()
                writeAlbumCover(context, albumId, target)
            } catch (error: Exception) {
                false
            }
            call.resolve(JSObject().apply {
                put("path", if (written) target.absolutePath else JSONObject.NULL)
            })
        }.start()
    }

    /**
     * 请求系统删除音频文件
     *
     * Android 11+ 删除他人媒体需用户确认，系统拒绝时返回 `deleted=false`
     *
     * @param call - 原生调用，需 `uri`
     */
    @PluginMethod
    fun deleteAudio(call: PluginCall) {
        val uriText = call.getString("uri")
        if (uriText.isNullOrBlank()) {
            call.reject("缺少 uri", "INVALID_ARGUMENT")
            return
        }
        val context = getContext()
        val uri = Uri.parse(uriText)
        val deleted = try {
            context.contentResolver.delete(uri, null, null) > 0
        } catch (error: SecurityException) {
            false
        } catch (error: Exception) {
            false
        }
        call.resolve(JSObject().apply {
            put("deleted", deleted)
            if (!deleted) put("reason", "DENIED_BY_SYSTEM")
        })
    }

    /** 当前系统版本对应的权限别名 */
    private fun requiredAlias(): String =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) "mediaAudio" else "externalStorage"

    /** 当前系统版本对应的权限名 */
    private fun requiredPermission(): String =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.READ_MEDIA_AUDIO
        } else {
            Manifest.permission.READ_EXTERNAL_STORAGE
        }

    /**
     * 生成授权快照，partial 表示只有部分权限可用
     *
     * @return 含 granted 与 partial 的 JSON
     */
    private fun permissionSnapshot(): JSObject {
        val context = getContext()
        val required = requiredPermission()
        val granted = ContextCompat.checkSelfPermission(context, required) == PackageManager.PERMISSION_GRANTED
        val legacyGranted = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.READ_EXTERNAL_STORAGE,
        ) == PackageManager.PERMISSION_GRANTED
        return JSObject().apply {
            put("granted", granted)
            put("partial", !granted && legacyGranted)
        }
    }

    /** 广播扫描进度，事件回调必须在主线程触发 */
    private fun emitProgress(phase: String, current: Int, total: Int) {
        val payload = JSObject().apply {
            put("phase", phase)
            put("current", current)
            put("total", total)
        }
        Handler(Looper.getMainLooper()).post { notifyListeners("scanProgress", payload) }
    }

    /**
     * 查询 MediaStore 音频列表
     *
     * @param context - 应用上下文
     * @return 扫描行集合
     */
    private fun queryAudioRows(context: Context): List<AudioRow> {
        val resolver = context.contentResolver
        val modern = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
        val projection = mutableListOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.TITLE,
            MediaStore.Audio.Media.ARTIST,
            MediaStore.Audio.Media.ALBUM,
            MediaStore.Audio.Media.ALBUM_ID,
            MediaStore.Audio.Media.DURATION,
            MediaStore.Audio.Media.SIZE,
            MediaStore.Audio.Media.DATE_MODIFIED,
            MediaStore.Audio.Media.DISPLAY_NAME,
            MediaStore.Audio.Media.IS_MUSIC,
        )
        if (modern) {
            projection.add(MediaStore.Audio.Media.RELATIVE_PATH)
        } else {
            @Suppress("DEPRECATION")
            projection.add(MediaStore.Audio.Media.DATA)
        }
        val rows = mutableListOf<AudioRow>()
        resolver.query(
            MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
            projection.toTypedArray(),
            "${MediaStore.Audio.Media.IS_MUSIC} != 0 AND ${MediaStore.Audio.Media.SIZE} > 0",
            null,
            "${MediaStore.Audio.Media._ID} ASC",
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getLong(0)
                @Suppress("DEPRECATION")
                val dataPath = if (modern) null else cursor.getString(10)
                val storedRelative = if (modern) cursor.getString(10) else null
                rows.add(
                    AudioRow(
                        uri = ContentUris.withAppendedId(
                            MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                            id,
                        ),
                        title = cursor.getString(1) ?: "",
                        artist = cursor.getString(2) ?: "",
                        album = cursor.getString(3) ?: "",
                        albumId = cursor.getLong(4),
                        duration = cursor.getLong(5),
                        size = cursor.getLong(6),
                        dateModified = cursor.getLong(7) * 1000L,
                        displayName = cursor.getString(8) ?: "",
                        isMusic = cursor.getInt(9) != 0,
                        relativePath = relativePathOf(dataPath, storedRelative),
                    ),
                )
            }
        }
        return rows
    }

    /**
     * 由 DATA 或 RELATIVE_PATH 推断相对路径，统一带结尾斜杠
     *
     * @param dataPath - 旧版本绝对路径，可能为空
     * @param storedRelative - 新版本相对路径，可能为空
     * @return 相对路径
     */
    private fun relativePathOf(dataPath: String?, storedRelative: String?): String {
        val raw = storedRelative?.takeIf { it.isNotBlank() }
            ?: dataPath?.substringBeforeLast('/')
            ?: return ""
        val stripped = raw
            .removePrefix("/storage/emulated/0/")
            .removePrefix("/storage/emulated/")
            .trimStart('/')
        return if (stripped.endsWith("/")) stripped else "$stripped/"
    }

    /**
     * 探测音频参数，MediaStore 不提供采样率与比特率
     *
     * @param context - 应用上下文
     * @param uri - 音频 uri
     * @return 采样率、声道数与比特率，失败时全为 0
     */
    private fun probeAudio(context: Context, uri: Uri): AudioProbe {
        val extractor = MediaExtractor()
        return try {
            extractor.setDataSource(context, uri, null)
            if (extractor.trackCount == 0) {
                AudioProbe()
            } else {
                val format = extractor.getTrackFormat(0)
                AudioProbe(
                    sampleRate = if (format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                        format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    } else {
                        0
                    },
                    channels = if (format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                        format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    } else {
                        0
                    },
                    bitrate = if (format.containsKey(MediaFormat.KEY_BIT_RATE)) {
                        format.getInteger(MediaFormat.KEY_BIT_RATE)
                    } else {
                        0
                    },
                )
            }
        } catch (error: Exception) {
            AudioProbe()
        } finally {
            extractor.release()
        }
    }

    /**
     * 写出专辑封面 JPEG
     *
     * @param context - 应用上下文
     * @param albumId - MediaStore 专辑 id
     * @param target - 目标文件
     * @return 是否写出成功
     */
    private fun writeAlbumCover(context: Context, albumId: Long, target: File): Boolean {
        val bitmap = loadAlbumBitmap(context.contentResolver, albumId) ?: return false
        target.outputStream().use { output ->
            bitmap.compress(Bitmap.CompressFormat.JPEG, 90, output)
        }
        return target.length() > 0L
    }

    /**
     * 读取专辑封面位图
     *
     * @param resolver - 内容解析器
     * @param albumId - 专辑 id
     * @return 位图，取不到为 null
     */
    private fun loadAlbumBitmap(resolver: ContentResolver, albumId: Long): Bitmap? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                val albumUri = ContentUris.withAppendedId(
                    MediaStore.Audio.Albums.EXTERNAL_CONTENT_URI,
                    albumId,
                )
                resolver.loadThumbnail(albumUri, Size(512, 512), null)?.let { return it }
            } catch (error: Exception) {
                // 部分设备不支持专辑缩略图，继续走旧通道
            }
        }
        return try {
            @Suppress("DEPRECATION")
            val legacy = ContentUris.withAppendedId(
                Uri.parse("content://media/external/audio/albumart"),
                albumId,
            )
            resolver.openInputStream(legacy)?.use { BitmapFactory.decodeStream(it) }
        } catch (error: Exception) {
            null
        }
    }

    /**
     * 读取歌词文本，优先 UTF-8，失败回退 GB18030
     *
     * @param bytes - 文件字节
     * @return 解码后的文本
     */
    private fun decodeText(bytes: ByteArray): String {
        val stripped = if (bytes.size >= 3 &&
            bytes[0] == 0xEF.toByte() && bytes[1] == 0xBB.toByte() && bytes[2] == 0xBF.toByte()
        ) {
            bytes.copyOfRange(3, bytes.size)
        } else {
            bytes
        }
        val utf8 = StandardCharsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
        return try {
            utf8.decode(java.nio.ByteBuffer.wrap(stripped)).toString()
        } catch (error: Exception) {
            String(stripped, charset("GB18030"))
        }
    }

    /**
     * 查询文件显示名
     *
     * @param resolver - 内容解析器
     * @param uri - 文件 uri
     * @return 显示名，取不到时用最后一段路径
     */
    private fun displayNameOf(resolver: ContentResolver, uri: Uri): String {
        return try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) cursor.getString(0) else null
            } ?: uri.lastPathSegment ?: "lyric.lrc"
        } catch (error: Exception) {
            uri.lastPathSegment ?: "lyric.lrc"
        }
    }

    /**
     * 由 MIME 推断扩展名
     *
     * @param resolver - 内容解析器
     * @param uri - 媒体 uri
     * @return 带点的扩展名，未知时为空串
     */
    private fun extensionOf(resolver: ContentResolver, uri: Uri): String {
        val mime = try {
            resolver.getType(uri)
        } catch (error: Exception) {
            null
        } ?: return ""
        return when {
            mime.contains("mpeg") -> ".mp3"
            mime.contains("flac") -> ".flac"
            mime.contains("mp4") || mime.contains("aac") -> ".m4a"
            mime.contains("ogg") -> ".ogg"
            mime.contains("wav") -> ".wav"
            mime.contains("webm") -> ".webm"
            else -> ""
        }
    }

    /**
     * 清洗令牌，避免拼出越界路径
     *
     * @param token - 调用方传入的令牌
     * @return 仅含字母数字与下划线的令牌
     */
    private fun sanitizeToken(token: String): String =
        token.replace(Regex("[^A-Za-z0-9_-]"), "_").take(64).ifEmpty { "current" }

    /** MediaStore 查询结果行 */
    private data class AudioRow(
        val uri: Uri,
        val title: String,
        val artist: String,
        val album: String,
        val albumId: Long,
        val duration: Long,
        val size: Long,
        val dateModified: Long,
        val displayName: String,
        val isMusic: Boolean,
        val relativePath: String,
    ) {
        /**
         * 序列化为渲染层契约结构
         *
         * @param audio - 探测到的音频参数
         * @return JSON 对象
         */
        fun toJson(audio: AudioProbe): JSONObject = JSONObject().apply {
            put("uri", uri.toString())
            put("title", title)
            put("artist", artist)
            put("album", album)
            put("albumId", albumId.toString())
            put("duration", duration)
            put("size", size)
            put("dateModified", dateModified)
            put("sampleRate", audio.sampleRate)
            put("channels", audio.channels)
            put("bitrate", audio.bitrate)
            put("relativePath", relativePath)
            put("displayName", displayName)
            put("isMusic", isMusic)
        }
    }

    /** 单个文件的音频参数 */
    private data class AudioProbe(
        val sampleRate: Int = 0,
        val channels: Int = 0,
        val bitrate: Int = 0,
    )

    private companion object {
        /** 超过该数量时跳过滤波探测，避免扫描耗时过长 */
        const val MAX_PROBE_TRACKS = 5000

        /** 进度事件的最小间隔条数 */
        const val PROGRESS_STEP = 50

        /** 单个歌词文件的读取上限，超出部分丢弃 */
        const val MAX_LYRIC_BYTES = 512 * 1024

        /** 歌词文件的读取缓冲大小 */
        const val LYRIC_BUFFER_SIZE = 8 * 1024

        /** 视为歌词的扩展名，`txt` 按纯文本歌词处理 */
        val LYRIC_EXTENSIONS =
            setOf("lrc", "txt", "ttml", "lys", "qrc", "krc", "yrc", "ass", "srt")
    }
}
