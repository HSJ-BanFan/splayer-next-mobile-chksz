package com.splayer.next.plugins

import android.content.Context
import android.net.Uri
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.File
import java.io.FileInputStream
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.Locale
import kotlin.math.min

/**
 * 内嵌歌词提取
 *
 * 只读取标签所在区域，按偏移定位字节，不把整个音频文件载入内存；
 * 任何解析异常都降级为空串，不影响调用方的其余元数据
 */
internal object EmbeddedLyrics {

    /** 单个歌词字段允许的字节上限，超出视为异常文件 */
    private const val MAX_TEXT_BYTES = 1 shl 20

    /** 歌词文本字符上限，避免异常标签撑爆内存 */
    private const val MAX_TEXT_CHARS = 500_000

    /** 去同步时需要整体载入的 ID3 标签体上限 */
    private const val MAX_TAG_BYTES = 4 shl 20

    /** Vorbis comment 块读取上限 */
    private const val MAX_COMMENT_BYTES = 1 shl 20

    /** OGG 头部最多检查的页数 */
    private const val MAX_OGG_PAGES = 8

    /** Vorbis comment 中的歌词字段，按优先级排列 */
    private val LYRIC_KEYS = listOf(
        "LYRICS",
        "UNSYNCEDLYRICS",
        "UNSYNCED LYRICS",
        "UNSYNCED_LYRICS",
        "LYRIC",
    )

    /**
     * 提取内嵌歌词
     * @param context - 用于打开内容 URI
     * @param uri - 音源地址，支持 file://、裸路径与 content://
     * @returns 歌词文本，缺失或解析失败时为空串
     */
    fun extract(context: Context, uri: Uri): String = runCatching {
        when (uri.scheme?.lowercase()) {
            "content" -> openContent(context, uri)?.use { store -> fromStore(store) } ?: ""
            "file" -> uri.path?.let { path -> extract(File(path)) } ?: ""
            null -> uri.path?.let { path -> extract(File(path)) } ?: ""
            else -> ""
        }
    }.getOrDefault("")

    /**
     * 从本地文件提取内嵌歌词
     * @param file - 音频文件
     * @returns 歌词文本，缺失或解析失败时为空串
     */
    fun extract(file: File): String = runCatching {
        if (!file.isFile) return ""
        FileInputStream(file).use { stream ->
            val channel = stream.channel
            fromStore(StreamStore(channel, channel.size(), listOf(stream)))
        }
    }.getOrDefault("")

    /**
     * 打开内容 URI 的随机读取字节源
     * @param context - 上下文
     * @param uri - 内容 URI
     * @returns 字节源，无法打开时为 null
     */
    private fun openContent(context: Context, uri: Uri): ByteStore? {
        val descriptor = runCatching {
            context.contentResolver.openFileDescriptor(uri, "r")
        }.getOrNull() ?: return null
        val store = runCatching {
            val stream = FileInputStream(descriptor.fileDescriptor)
            val channel = stream.channel
            StreamStore(channel, channel.size(), listOf(stream, descriptor))
        }.getOrNull()
        if (store == null) runCatching { descriptor.close() }
        return store
    }

    /**
     * 按文件头识别容器并提取歌词
     * @param store - 字节源
     * @returns 歌词文本
     */
    private fun fromStore(store: ByteStore): String {
        val head = store.read(0, 16)
        if (head.startsWithAscii("ID3")) {
            val tagEnd = id3End(store)
            val lyric = extractId3(store)
            if (lyric.isNotBlank()) return lyric
            if (tagEnd > 0 && store.read(tagEnd, 4).startsWithAscii("fLaC")) {
                return extractFlac(store, tagEnd + 4)
            }
            return ""
        }
        if (head.startsWithAscii("fLaC")) return extractFlac(store, 4)
        if (head.startsWithAscii("OggS")) return extractOgg(store)
        if (head.size >= 12 && looksLikeMp4(head)) return extractMp4(store)
        return ""
    }

    /**
     * 判断文件头是否属于 MP4 家族
     * @param head - 文件起始字节
     * @returns 像 MP4 时为 true
     */
    private fun looksLikeMp4(head: ByteArray): Boolean =
        listOf("ftyp", "moov", "free", "skip", "mdat", "wide", "pdin").any { type ->
            head.startsWithAscii(type, 4)
        }

    /**
     * 计算 ID3v2 标签结束位置
     * @param store - 字节源
     * @returns 标签之后的偏移，非 ID3v2 时为 0
     */
    private fun id3End(store: ByteStore): Long {
        val header = store.read(0, 10)
        if (header.size < 10 || !header.startsWithAscii("ID3")) return 0
        val version = header[3].toInt() and 0xFF
        val size = syncSafe(header, 6).toLong()
        // 只有 v2.4 的 footer 标志会追加 10 字节
        val footer = if (version == 4 && (header[5].toInt() and 0x10) != 0) 10 else 0
        return 10 + size + footer
    }

    /**
     * 解析 ID3v2 的 USLT / SYLT 帧
     * @param store - 字节源
     * @returns 歌词文本，USLT 优先，只有 SYLT 时用时间戳拼成 LRC
     */
    private fun extractId3(store: ByteStore): String {
        val header = store.read(0, 10)
        if (header.size < 10) return ""
        val version = header[3].toInt() and 0xFF
        if (version < 2 || version > 4) return ""
        val flags = header[5].toInt() and 0xFF
        if (version == 2 && (flags and 0x40) != 0) return ""
        val tagSize = syncSafe(header, 6).toLong()
        if (tagSize <= 0) return ""
        val bodyStart = 10L
        val bodyEnd = min(store.size, bodyStart + tagSize)
        if (bodyStart >= bodyEnd) return ""
        val extended = version >= 3 && (flags and 0x40) != 0
        if ((flags and 0x80) != 0) {
            val raw = store.read(bodyStart, min(tagSize, MAX_TAG_BYTES.toLong()).toInt())
            val body = ArrayStore(deUnsynchronise(raw))
            val contentStart = extendedHeaderEnd(body, 0, version, extended)
            if (contentStart < 0) return ""
            return scanFrames(body, contentStart, body.size, version, true)
        }
        val contentStart = extendedHeaderEnd(store, bodyStart, version, extended)
        if (contentStart < 0) return ""
        return scanFrames(store, contentStart, bodyEnd, version, false)
    }

    /**
     * 跳过扩展头，定位第一帧
     * @param store - 标签体所在的字节源
     * @param start - 标签体起点
     * @param version - ID3v2 次版本
     * @param extended - 是否带扩展头
     * @returns 第一帧偏移，扩展头非法时为 -1
     */
    private fun extendedHeaderEnd(store: ByteStore, start: Long, version: Int, extended: Boolean): Long {
        if (!extended) return start
        val header = store.read(start, 4)
        if (header.size < 4) return -1
        // v2.3 的长度不含自身 4 字节，v2.4 含自身
        val length = if (version == 4) syncSafe(header, 0).toLong() else beUInt32(header, 0)
        val next = if (version == 4) start + length else start + 4 + length
        if (length <= 0 || next > store.size) return -1
        return next
    }

    /**
     * 遍历帧，命中歌词帧即返回
     * @param store - 帧区域字节源
     * @param start - 第一帧偏移
     * @param end - 帧区域结束偏移
     * @param version - ID3v2 次版本
     * @param unsynchronised - 标签体是否已整体去同步
     * @returns 歌词文本
     */
    private fun scanFrames(
        store: ByteStore,
        start: Long,
        end: Long,
        version: Int,
        unsynchronised: Boolean,
    ): String {
        val headerSize = if (version == 2) 6 else 10
        val idLength = if (version == 2) 3 else 4
        var position = start
        var syncLyric = ""
        while (position + headerSize <= end) {
            val header = store.read(position, headerSize)
            if (header.size < headerSize) break
            val id = String(header, 0, idLength, Charsets.ISO_8859_1)
            if (!id.all { it in 'A'..'Z' || it in '0'..'9' }) break
            val size = when {
                version == 2 -> be24(header, 3)
                version == 4 -> syncSafe(header, 4)
                else -> beUInt32(header, 4).toInt()
            }
            if (size <= 0) break
            val payloadStart = position + headerSize
            if (payloadStart + size > end) break
            val flagBytes = if (version == 2) {
                0
            } else {
                ((header[8].toInt() and 0xFF) shl 8) or (header[9].toInt() and 0xFF)
            }
            if (id == "USLT" || id == "ULT" || id == "SYLT" || id == "SLT") {
                val payload = readFramePayload(store, payloadStart, size, version, flagBytes, unsynchronised)
                if (payload != null) {
                    if (id == "USLT" || id == "ULT") {
                        val text = unsynchronisedLyricText(payload)
                        if (text.isNotBlank()) return text
                    } else if (syncLyric.isBlank()) {
                        syncLyric = syncLyricText(payload)
                    }
                }
            }
            position = payloadStart + size
        }
        return syncLyric
    }

    /**
     * 读取帧负载，按帧标志处理分组、压缩与帧级去同步
     * @param store - 字节源
     * @param start - 负载起点
     * @param size - 负载长度
     * @param version - ID3v2 次版本
     * @param flagBytes - 两字节帧标志
     * @param tagUnsynchronised - 标签体是否已整体去同步
     * @returns 负载字节，帧被压缩或加密时为 null
     */
    private fun readFramePayload(
        store: ByteStore,
        start: Long,
        size: Int,
        version: Int,
        flagBytes: Int,
        tagUnsynchronised: Boolean,
    ): ByteArray? {
        val second = flagBytes and 0xFF
        if (version == 3 && (second and 0xC0) != 0) return null
        if (version == 4 && (second and 0x0C) != 0) return null
        var offset = start
        var length = size
        if (version == 3 && (second and 0x20) != 0) {
            offset += 1
            length -= 1
        }
        if (version == 4) {
            if ((second and 0x40) != 0) {
                offset += 1
                length -= 1
            }
            if ((second and 0x01) != 0) {
                offset += 4
                length -= 4
            }
        }
        if (length <= 0) return null
        val payload = store.read(offset, min(length, MAX_TEXT_BYTES))
        if (version == 4 && !tagUnsynchronised && (second and 0x02) != 0) {
            return deUnsynchronise(payload)
        }
        return payload
    }

    /**
     * 解析 USLT / ULT 帧内容
     * @param payload - 帧负载
     * @returns 歌词正文
     */
    private fun unsynchronisedLyricText(payload: ByteArray): String {
        if (payload.size < 4) return ""
        val encoding = payload[0].toInt() and 0xFF
        // 描述符和正文各自带 BOM，按终止符切出正文后再解码，避免空描述符的终止符被误当成正文
        val descriptorEnd = findTerminated(payload, 4, encoding)
        if (descriptorEnd < 0) return ""
        val textStart = descriptorEnd + terminatorLength(encoding)
        if (textStart >= payload.size) return ""
        return cleanLyric(decodeText(payload.copyOfRange(textStart, payload.size), encoding))
    }

    /**
     * 解析 SYLT / SLT 帧，按毫秒时间戳拼成 LRC
     * @param payload - 帧负载
     * @returns LRC 文本，时间戳格式不支持时退化为纯文本行
     */
    private fun syncLyricText(payload: ByteArray): String {
        if (payload.size < 7) return ""
        val encoding = payload[0].toInt() and 0xFF
        val stampFormat = payload[4].toInt() and 0xFF
        var position = skipTerminated(payload, 6, encoding)
        if (position < 0) return ""
        val builder = StringBuilder()
        while (position < payload.size) {
            val terminator = findTerminated(payload, position, encoding)
            if (terminator < 0) break
            val line = decodeText(payload.copyOfRange(position, terminator), encoding)
            position = terminator + terminatorLength(encoding)
            if (position + 4 > payload.size) break
            val stamp = beUInt32(payload, position)
            position += 4
            if (line.isBlank()) continue
            if (stampFormat == 2) builder.append(lrcTimestamp(stamp))
            builder.append(line).append('\n')
        }
        return cleanLyric(builder.toString())
    }

    /**
     * 毫秒时间戳转 LRC 标签
     * @param millis - 毫秒
     * @returns 形如 [01:23.45] 的标签
     */
    private fun lrcTimestamp(millis: Long): String {
        val safe = millis.coerceAtLeast(0)
        val minutes = safe / 60_000
        val seconds = (safe / 1_000) % 60
        val centis = (safe % 1_000) / 10
        return String.format(Locale.US, "[%02d:%02d.%02d]", minutes, seconds, centis)
    }

    /**
     * 按 ID3 编码字节解码文本
     * @param bytes - 编码数据
     * @param encoding - 0 ISO-8859-1 / 1 UTF-16 带 BOM / 2 UTF-16BE / 3 UTF-8
     * @returns 解码后的文本
     */
    private fun decodeText(bytes: ByteArray, encoding: Int): String {
        val charset = when (encoding) {
            0 -> Charsets.ISO_8859_1
            1 -> Charsets.UTF_16
            2 -> Charsets.UTF_16BE
            3 -> Charsets.UTF_8
            else -> return ""
        }
        return String(bytes, charset)
    }

    /**
     * 清理歌词文本并限制长度
     * @param text - 原始文本
     * @returns 统一换行、去掉空字符与首尾空白的歌词
     */
    private fun cleanLyric(text: String): String {
        val normalised = text
            .replace("\uFEFF", "")
            .replace("\u0000", "")
            .replace("\r\n", "\n")
            .replace('\r', '\n')
            .trim()
        if (normalised.length <= MAX_TEXT_CHARS) return normalised
        return normalised.substring(0, MAX_TEXT_CHARS)
    }

    /**
     * 解析 FLAC 元数据块中的 Vorbis comment
     * @param store - 字节源
     * @param start - fLaC 标识之后的偏移
     * @returns 歌词正文
     */
    private fun extractFlac(store: ByteStore, start: Long): String {
        var position = start
        while (position + 4 <= store.size) {
            val header = store.read(position, 4)
            if (header.size < 4) return ""
            val last = (header[0].toInt() and 0x80) != 0
            val type = header[0].toInt() and 0x7F
            val length = be24(header, 1)
            if (length <= 0) return ""
            val bodyStart = position + 4
            val bodyEnd = bodyStart + length
            if (bodyEnd > store.size) return ""
            if (type == 4) {
                val lyric = vorbisLyric(store.read(bodyStart, min(length, MAX_COMMENT_BYTES)))
                if (lyric.isNotBlank()) return lyric
            }
            if (last) return ""
            position = bodyEnd
        }
        return ""
    }

    /**
     * 解析 OGG / Opus 的注释头包
     * @param store - 字节源
     * @returns 歌词正文
     */
    private fun extractOgg(store: ByteStore): String {
        for (packet in oggHeaderPackets(store)) {
            val lyric = when {
                packet.startsWithAscii("\u0003vorbis") -> vorbisLyric(packet.copyOfRange(7, packet.size))
                packet.startsWithAscii("OpusTags") -> vorbisLyric(packet.copyOfRange(8, packet.size))
                else -> ""
            }
            if (lyric.isNotBlank()) return lyric
        }
        return ""
    }

    /**
     * 收集 OGG 的前两个头包，注释包通常位于第二包
     * @param store - 字节源
     * @returns 头包字节列表
     */
    private fun oggHeaderPackets(store: ByteStore): List<ByteArray> {
        val packets = ArrayList<ByteArray>(2)
        var position = 0L
        var pages = 0
        var current = ByteArrayOutputStream()
        while (position + 27 <= store.size && pages < MAX_OGG_PAGES && packets.size < 2) {
            val header = store.read(position, 27)
            if (header.size < 27 || !header.startsWithAscii("OggS")) break
            val segments = header[26].toInt() and 0xFF
            val table = store.read(position + 27, segments)
            if (table.size < segments) break
            var dataLength = 0
            for (index in 0 until segments) dataLength += table[index].toInt() and 0xFF
            val data = store.read(position + 27 + segments, dataLength)
            if (data.size < dataLength) break
            var consumed = 0
            for (index in 0 until segments) {
                val size = table[index].toInt() and 0xFF
                current.write(data, consumed, size)
                consumed += size
                if (size < 255) {
                    packets.add(current.toByteArray())
                    current = ByteArrayOutputStream()
                    if (packets.size >= 2) break
                }
            }
            position += 27L + segments + dataLength
            pages += 1
        }
        return packets
    }

    /**
     * 解析 Vorbis comment 中的歌词字段
     * @param bytes - 从 vendor 长度开始的注释数据
     * @returns 歌词正文
     */
    private fun vorbisLyric(bytes: ByteArray): String {
        if (bytes.size < 8) return ""
        var position = 4L + leUInt32(bytes, 0)
        if (position + 4 > bytes.size) return ""
        val count = leUInt32(bytes, position.toInt())
        position += 4
        val entries = HashMap<String, String>()
        var index = 0L
        while (index < count) {
            if (position + 4 > bytes.size) break
            val length = leUInt32(bytes, position.toInt())
            position += 4
            if (length <= 0 || position + length > bytes.size) break
            val entry = String(bytes, position.toInt(), length.toInt(), Charsets.UTF_8)
            position += length
            index += 1
            val separator = entry.indexOf('=')
            if (separator <= 0) continue
            entries[entry.substring(0, separator).trim().uppercase()] = entry.substring(separator + 1)
        }
        for (key in LYRIC_KEYS) {
            val value = entries[key]
            if (!value.isNullOrBlank()) return cleanLyric(value)
        }
        return ""
    }

    /**
     * 解析 MP4 的 ©lyr 或 freeform 歌词 atom
     * @param store - 字节源
     * @returns 歌词正文
     */
    private fun extractMp4(store: ByteStore): String {
        val moov = topLevelAtom(store, "moov") ?: return ""
        // meta 通常挂在 udta 下，QuickTime 也允许直接挂在 moov 下
        val meta = childAtom(store, moov, "udta")?.let { udta -> childAtom(store, udta, "meta") }
            ?: childAtom(store, moov, "meta") ?: return ""
        // meta 是 full box，跳过 4 字节版本与标志位
        val ilst = childAtom(store, meta.shift(4), "ilst") ?: return ""
        val lyric = childAtom(store, ilst, "\u00A9lyr")
        if (lyric != null) {
            val text = childAtom(store, lyric, "data")?.let { data -> dataText(store, data) } ?: ""
            if (text.isNotBlank()) return text
        }
        return freeformLyric(store, ilst)
    }

    /**
     * 查找 freeform（----）atom 中以歌词命名的文本
     * @param store - 字节源
     * @param ilst - ilst 容器
     * @returns 歌词正文，未找到时为空串
     */
    private fun freeformLyric(store: ByteStore, ilst: Atom): String {
        var position = ilst.bodyStart
        val end = ilst.start + ilst.size
        while (position + 8 <= end) {
            val atom = atomHeader(store, position, end) ?: return ""
            if (atom.type == "----") {
                val name = childAtom(store, atom, "name")
                val data = childAtom(store, atom, "data")
                if (name != null && data != null) {
                    val label = readShortText(store, name)
                    if (label.uppercase().contains("LYRIC")) {
                        val text = dataText(store, data)
                        if (text.isNotBlank()) return text
                    }
                }
            }
            position = atom.start + atom.size
        }
        return ""
    }

    /**
     * 读取 data atom 的文本
     * @param store - 字节源
     * @param atom - data atom
     * @returns UTF-8 或 UTF-16 文本
     */
    private fun dataText(store: ByteStore, atom: Atom): String {
        val bodyLength = atom.size - (atom.bodyStart - atom.start)
        if (bodyLength <= 8) return ""
        val payload = store.read(atom.bodyStart, min(bodyLength, MAX_TEXT_BYTES.toLong()).toInt())
        if (payload.size <= 8) return ""
        // 前 4 字节是类型标志，后 4 字节是语言
        val kind = (beUInt32(payload, 0) and 0xFFFFFF).toInt()
        val body = payload.copyOfRange(8, payload.size)
        val text = if (kind == 2) String(body, Charsets.UTF_16) else String(body, Charsets.UTF_8)
        return cleanLyric(text)
    }

    /**
     * 读取 name / mean 这类短文本 atom
     * @param store - 字节源
     * @param atom - 文本 atom
     * @returns 文本内容
     */
    private fun readShortText(store: ByteStore, atom: Atom): String {
        val length = (atom.size - (atom.bodyStart - atom.start) - 4).coerceIn(0L, 64L).toInt()
        if (length <= 0) return ""
        return String(store.read(atom.bodyStart + 4, length), Charsets.UTF_8)
    }

    /**
     * 读取 atom 头
     * @param store - 字节源
     * @param position - atom 起点
     * @param end - 允许的最大偏移
     * @returns atom 信息，长度非法时为 null
     */
    private fun atomHeader(store: ByteStore, position: Long, end: Long): Atom? {
        if (position + 8 > end) return null
        val header = store.read(position, 16)
        if (header.size < 8) return null
        var size = beUInt32(header, 0)
        var headerSize = 8
        if (size == 1L) {
            if (position + 16 > end || header.size < 16) return null
            size = beUInt64(header, 8)
            headerSize = 16
        } else if (size == 0L) {
            size = end - position
        }
        if (size < headerSize || position + size > end) return null
        val type = String(header, 4, 4, Charsets.ISO_8859_1)
        return Atom(type, position, position + headerSize, size)
    }

    /**
     * 在顶层 atom 中查找指定类型
     * @param store - 字节源
     * @param type - atom 类型
     * @returns 命中的 atom，未找到时为 null
     */
    private fun topLevelAtom(store: ByteStore, type: String): Atom? {
        var position = 0L
        while (position + 8 <= store.size) {
            val atom = atomHeader(store, position, store.size) ?: return null
            if (atom.type == type) return atom
            position = atom.start + atom.size
        }
        return null
    }

    /**
     * 在容器 atom 的直接子节点中查找指定类型
     * @param store - 字节源
     * @param parent - 容器 atom
     * @param type - atom 类型
     * @returns 命中的 atom，未找到时为 null
     */
    private fun childAtom(store: ByteStore, parent: Atom, type: String): Atom? {
        var position = parent.bodyStart
        val end = parent.start + parent.size
        while (position + 8 <= end) {
            val atom = atomHeader(store, position, end) ?: return null
            if (atom.type == type) return atom
            position = atom.start + atom.size
        }
        return null
    }

    /**
     * 去掉 ID3 去同步插入的 0x00
     * @param bytes - 原始字节
     * @returns 还原后的字节
     */
    private fun deUnsynchronise(bytes: ByteArray): ByteArray {
        val output = ByteArray(bytes.size)
        var written = 0
        var index = 0
        while (index < bytes.size) {
            output[written] = bytes[index]
            written += 1
            if (bytes[index] == 0xFF.toByte() && index + 1 < bytes.size && bytes[index + 1] == 0.toByte()) {
                index += 2
            } else {
                index += 1
            }
        }
        return if (written == bytes.size) output else output.copyOf(written)
    }

    /**
     * 判断编码是否为双字节
     * @param encoding - ID3 编码字节
     * @returns UTF-16 系编码时为 true
     */
    private fun isWideEncoding(encoding: Int): Boolean = encoding == 1 || encoding == 2

    /**
     * 结束符长度
     * @param encoding - ID3 编码字节
     * @returns 单字节编码为 1，UTF-16 系为 2
     */
    private fun terminatorLength(encoding: Int): Int = if (isWideEncoding(encoding)) 2 else 1

    /**
     * 查找字符串结束符
     * @param bytes - 数据
     * @param from - 起始偏移
     * @param encoding - ID3 编码字节
     * @returns 结束符偏移，未找到时为 -1
     */
    private fun findTerminated(bytes: ByteArray, from: Int, encoding: Int): Int {
        if (isWideEncoding(encoding)) {
            var index = from
            while (index + 1 < bytes.size) {
                if (bytes[index] == 0.toByte() && bytes[index + 1] == 0.toByte()) return index
                index += 2
            }
        } else {
            var index = from
            while (index < bytes.size) {
                if (bytes[index] == 0.toByte()) return index
                index += 1
            }
        }
        return -1
    }

    /**
     * 跳过以结束符收尾的字符串
     * @param bytes - 数据
     * @param from - 起始偏移
     * @param encoding - ID3 编码字节
     * @returns 结束符之后的偏移，未找到时为 -1
     */
    private fun skipTerminated(bytes: ByteArray, from: Int, encoding: Int): Int {
        val end = findTerminated(bytes, from, encoding)
        if (end < 0) return -1
        return end + terminatorLength(encoding)
    }

    /**
     * 判断字节序列是否以指定 ASCII 文本开头
     * @param text - 期望的前缀
     * @param offset - 起始偏移
     * @returns 匹配时为 true
     */
    private fun ByteArray.startsWithAscii(text: String, offset: Int = 0): Boolean {
        if (size < offset + text.length) return false
        for (index in text.indices) {
            if (this[offset + index].toInt() != text[index].code) return false
        }
        return true
    }

    /**
     * 读取 ID3 的 syncsafe 整数
     * @param bytes - 数据
     * @param offset - 起始偏移
     * @returns 数值
     */
    private fun syncSafe(bytes: ByteArray, offset: Int): Int =
        ((bytes[offset].toInt() and 0x7F) shl 21) or
            ((bytes[offset + 1].toInt() and 0x7F) shl 14) or
            ((bytes[offset + 2].toInt() and 0x7F) shl 7) or
            (bytes[offset + 3].toInt() and 0x7F)

    /**
     * 大端三字节无符号数
     * @param bytes - 数据
     * @param offset - 起始偏移
     * @returns 数值
     */
    private fun be24(bytes: ByteArray, offset: Int): Int =
        ((bytes[offset].toInt() and 0xFF) shl 16) or
            ((bytes[offset + 1].toInt() and 0xFF) shl 8) or
            (bytes[offset + 2].toInt() and 0xFF)

    /**
     * 大端四字节无符号数
     * @param bytes - 数据
     * @param offset - 起始偏移
     * @returns 数值
     */
    private fun beUInt32(bytes: ByteArray, offset: Int): Long =
        ((bytes[offset].toLong() and 0xFF) shl 24) or
            ((bytes[offset + 1].toLong() and 0xFF) shl 16) or
            ((bytes[offset + 2].toLong() and 0xFF) shl 8) or
            (bytes[offset + 3].toLong() and 0xFF)

    /**
     * 大端八字节无符号数
     * @param bytes - 数据
     * @param offset - 起始偏移
     * @returns 数值
     */
    private fun beUInt64(bytes: ByteArray, offset: Int): Long {
        var value = 0L
        for (index in 0 until 8) {
            value = (value shl 8) or (bytes[offset + index].toLong() and 0xFF)
        }
        return value
    }

    /**
     * 小端四字节无符号数
     * @param bytes - 数据
     * @param offset - 起始偏移
     * @returns 数值
     */
    private fun leUInt32(bytes: ByteArray, offset: Int): Long =
        (bytes[offset].toLong() and 0xFF) or
            ((bytes[offset + 1].toLong() and 0xFF) shl 8) or
            ((bytes[offset + 2].toLong() and 0xFF) shl 16) or
            ((bytes[offset + 3].toLong() and 0xFF) shl 24)

    /** 只读随机访问字节源 */
    private interface ByteStore : Closeable {
        /** 总字节数 */
        val size: Long

        /**
         * 读取指定区间
         * @param offset - 起始偏移
         * @param length - 期望长度，越界时返回可用部分
         * @returns 读到的字节
         */
        fun read(offset: Long, length: Int): ByteArray
    }

    /** 文件或文件描述符上的随机读取 */
    private class StreamStore(
        private val channel: FileChannel,
        override val size: Long,
        private val closers: List<Closeable>,
    ) : ByteStore {

        override fun read(offset: Long, length: Int): ByteArray {
            if (length <= 0 || offset < 0 || offset >= size) return ByteArray(0)
            val wanted = min(length.toLong(), size - offset).toInt()
            val buffer = ByteBuffer.allocate(wanted)
            var position = offset
            while (buffer.hasRemaining()) {
                val count = channel.read(buffer, position)
                if (count <= 0) break
                position += count
            }
            return buffer.array().copyOf(buffer.position())
        }

        override fun close() {
            closers.forEach { closer -> runCatching { closer.close() } }
        }
    }

    /** 内存字节，用于整体去同步之后的标签体 */
    private class ArrayStore(private val bytes: ByteArray) : ByteStore {

        override val size: Long = bytes.size.toLong()

        override fun read(offset: Long, length: Int): ByteArray {
            if (length <= 0 || offset < 0 || offset >= size) return ByteArray(0)
            val start = offset.toInt()
            val end = min(size, offset + length).toInt()
            return bytes.copyOfRange(start, end)
        }

        override fun close() = Unit
    }

    /** MP4 atom 的类型与区间 */
    private data class Atom(
        val type: String,
        val start: Long,
        val bodyStart: Long,
        val size: Long,
    ) {
        /**
         * 平移正文起点，用于跳过 full box 的版本号与标志位
         * @param count - 跳过的字节数
         * @returns 调整后的 atom
         */
        fun shift(count: Int): Atom = copy(bodyStart = bodyStart + count)
    }
}
