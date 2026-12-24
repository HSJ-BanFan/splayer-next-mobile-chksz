package com.splayer.next.plugins

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * 待写入音频文件的标签字段
 *
 * 字段为 null 表示不修改该项，空串表示写入空值
 * @property title - 标题
 * @property artist - 歌手，多个歌手以分隔符连接后的文本
 * @property album - 专辑名
 * @property albumArtist - 专辑歌手
 * @property year - 年份
 * @property genre - 流派
 * @property trackNumber - 曲目编号
 * @property discNumber - 碟号
 * @property lyrics - 歌词文本
 * @property cover - 封面图片原始字节，仅支持 JPEG 与 PNG
 */
internal data class TagFields(
    val title: String? = null,
    val artist: String? = null,
    val album: String? = null,
    val albumArtist: String? = null,
    val year: Int? = null,
    val genre: String? = null,
    val trackNumber: Int? = null,
    val discNumber: Int? = null,
    val lyrics: String? = null,
    val cover: ByteArray? = null,
) {
    /**
     * 判断是否没有任何字段需要写入
     * @returns 全部字段为 null 时为 true
     */
    fun isEmpty(): Boolean =
        title == null &&
            artist == null &&
            album == null &&
            albumArtist == null &&
            year == null &&
            genre == null &&
            trackNumber == null &&
            discNumber == null &&
            lyrics == null &&
            cover == null
}

/**
 * 标签写入结果
 * @property ok - 是否成功写入
 * @property container - 识别到的容器名，未识别时为 unknown
 * @property skipped - 是否因为容器不支持或没有字段而主动跳过
 * @property message - 失败或跳过原因，成功时为 null
 */
internal data class TagWriteResult(
    val ok: Boolean,
    val container: String,
    val skipped: Boolean = false,
    val message: String? = null,
)

/**
 * 最小实现的音频标签写入器
 *
 * 只覆盖下载链路会遇到的 MP3、FLAC、MP4/M4A 容器；写入时先在同目录生成临时文件，
 * 成功后整体替换原文件，因此中途失败不会破坏原始音频
 */
internal object AudioTagWriter {
    /** 临时文件后缀，与源文件同目录以保证替换落在同一文件系统 */
    private const val TEMP_SUFFIX = ".tagtmp"

    /** 流式拷贝使用的缓冲区大小 */
    private const val COPY_BUFFER = 64 * 1024

    /** FLAC 末尾预留的填充字节数，便于后续原地更新标签 */
    private const val FLAC_PADDING_BYTES = 4096

    /** ID3v2.3 中由本写入器接管的帧，重建标签时丢弃旧值 */
    private val OWNED_ID3_FRAMES = setOf(
        "TIT2",
        "TPE1",
        "TALB",
        "TPE2",
        "TYER",
        "TDRC",
        "TCON",
        "TRCK",
        "TPOS",
        "USLT",
        "APIC",
    )

    /** Vorbis comment 中由本写入器接管的键，重建时丢弃旧值 */
    private val OWNED_VORBIS_KEYS = setOf(
        "TITLE",
        "ARTIST",
        "ALBUM",
        "ALBUMARTIST",
        "ALBUM ARTIST",
        "DATE",
        "YEAR",
        "GENRE",
        "TRACKNUMBER",
        "DISCNUMBER",
        "LYRICS",
        "UNSYNCEDLYRICS",
    )

    /** ilst 中由本写入器接管的条目类型，重建时丢弃旧值 */
    private val OWNED_MP4_ITEMS = setOf(
        "\u00A9nam",
        "\u00A9ART",
        "\u00A9alb",
        "aART",
        "\u00A9day",
        "\u00A9gen",
        "trkn",
        "disk",
        "\u00A9lyr",
        "covr",
    )

    /**
     * 把标签写入音频文件
     *
     * 先写临时文件再整体替换，任何异常都会清理临时文件并保留原始音频
     * @param file - 目标音频文件
     * @param fields - 需要写入的字段
     * @returns 写入结果，容器不支持时 skipped 为 true
     */
    fun write(file: File, fields: TagFields): TagWriteResult {
        if (!file.isFile) {
            return TagWriteResult(false, "unknown", false, "文件不存在：${file.name}")
        }
        if (fields.isEmpty()) {
            return TagWriteResult(true, detectContainer(file) ?: "unknown", true, "没有需要写入的字段")
        }
        val container = detectContainer(file)
            ?: return TagWriteResult(false, "unknown", true, "暂不支持的容器：${file.name}")
        val temp = File(file.parentFile, file.name + TEMP_SUFFIX)
        return try {
            when (container) {
                "mp3" -> writeMp3(file, temp, fields)
                "flac" -> writeFlac(file, temp, fields)
                "mp4" -> writeMp4(file, temp, fields)
            }
            Files.move(temp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
            TagWriteResult(true, container)
        } catch (error: Exception) {
            temp.delete()
            TagWriteResult(false, container, false, error.message ?: error.javaClass.simpleName)
        }
    }

    /**
     * 依据文件头识别容器
     * @param file - 目标文件
     * @returns mp3、flac、mp4 之一，无法识别时为 null
     */
    private fun detectContainer(file: File): String? {
        val head = readHead(file, 12)
        if (isId3(head)) {
            val version = head[3].toInt() and 0xFF
            if (version < 3 || version > 4) {
                return null
            }
            val size = syncSafe(head, 6)
            val footer = if (version == 4 && (head[5].toInt() and 0x10) != 0) 10 else 0
            val inner = readHead(file, 4, 10L + size + footer)
            val magic = String(inner, Charsets.ISO_8859_1)
            return when {
                magic == "fLaC" -> "flac"
                magic == "RIFF" || magic == "OggS" -> null
                else -> "mp3"
            }
        }
        val magic = String(head, Charsets.ISO_8859_1)
        if (magic.startsWith("fLaC")) {
            return "flac"
        }
        if (magic.startsWith("RIFF") || magic.startsWith("OggS") || magic.startsWith("MAC ")) {
            return null
        }
        if (head.size >= 8) {
            val type = String(head, 4, 4, Charsets.ISO_8859_1)
            if (type in MP4_TOP_LEVEL_TYPES) {
                return "mp4"
            }
        }
        // 没有 ID3 标签的 MP3 只能靠帧同步位识别，识别不到时按未知容器跳过，避免改坏别的格式
        if (head.size >= 2 && (head[0].toInt() and 0xFF) == 0xFF && (head[1].toInt() and 0xE0) == 0xE0) {
            return "mp3"
        }
        return null
    }

    /** MP4 顶层 box 类型，用于识别容器 */
    private val MP4_TOP_LEVEL_TYPES = setOf("ftyp", "moov", "mdat", "free", "skip", "wide")

    /**
     * 重写 MP3 的 ID3v2.3 标签
     *
     * 旧的 ID3v2.3 中非本写入器接管的帧会被保留，其余帧统一以新值重建，避免叠加
     * @param file - 源文件
     * @param temp - 临时文件
     * @param fields - 待写入字段
     */
    private fun writeMp3(file: File, temp: File, fields: TagFields) {
        val head = readHead(file, 10)
        var audioStart = 0L
        val preserved = mutableListOf<ByteArray>()
        if (isId3(head)) {
            val version = head[3].toInt() and 0xFF
            val flags = head[5].toInt() and 0xFF
            val size = syncSafe(head, 6)
            val footer = if (version == 4 && (flags and 0x10) != 0) 10 else 0
            audioStart = 10L + size + footer
            if (version == 3) {
                preserved += readId3v23Frames(file, 10L, 10L + size)
            }
        }
        val body = ByteArrayOutputStream()
        preserved.forEach { body.write(it) }
        appendTextFrame(body, "TIT2", fields.title)
        appendTextFrame(body, "TPE1", fields.artist)
        appendTextFrame(body, "TALB", fields.album)
        appendTextFrame(body, "TPE2", fields.albumArtist)
        appendPlainFrame(body, "TYER", fields.year?.toString())
        appendTextFrame(body, "TCON", fields.genre)
        appendPlainFrame(body, "TRCK", fields.trackNumber?.toString())
        appendPlainFrame(body, "TPOS", fields.discNumber?.toString())
        fields.lyrics?.let { body.write(buildFrame("USLT", usltPayload(it))) }
        fields.cover?.let { body.write(buildFrame("APIC", apicPayload(it))) }
        val payload = body.toByteArray()
        FileOutputStream(temp).use { out ->
            out.write(id3Header(payload.size))
            out.write(payload)
            copyRange(file, audioStart, file.length(), out)
        }
    }

    /**
     * 读取旧 ID3v2.3 标签中需要保留的完整帧
     * @param file - 源文件
     * @param start - 标签体起始偏移
     * @param end - 标签体结束偏移
     * @returns 保留帧的原始字节列表
     */
    private fun readId3v23Frames(file: File, start: Long, end: Long): List<ByteArray> {
        val frames = mutableListOf<ByteArray>()
        RandomAccessFile(file, "r").use { raf ->
            var pos = start
            while (pos + 10 <= end) {
                raf.seek(pos)
                val header = ByteArray(10)
                if (raf.read(header) != 10) {
                    break
                }
                val id = String(header, 0, 4, Charsets.ISO_8859_1)
                if (!id.all { it in 'A'..'Z' || it in '0'..'9' }) {
                    break
                }
                val size = be32(header, 4)
                if (size <= 0 || pos + 10 + size > end) {
                    break
                }
                if (id !in OWNED_ID3_FRAMES) {
                    val frame = ByteArray(10 + size)
                    header.copyInto(frame)
                    raf.readFully(frame, 10, size)
                    frames += frame
                }
                pos += 10 + size
            }
        }
        return frames
    }

    /**
     * 追加一个 UTF-16 文本帧
     * @param out - 标签体输出流
     * @param id - 帧 id
     * @param value - 文本内容，null 时跳过
     */
    private fun appendTextFrame(out: ByteArrayOutputStream, id: String, value: String?) {
        if (value == null) {
            return
        }
        val payload = ByteArrayOutputStream()
        payload.write(1)
        payload.write(byteArrayOf(0xFF.toByte(), 0xFE.toByte()))
        payload.write(value.toByteArray(Charsets.UTF_16LE))
        out.write(buildFrame(id, payload.toByteArray()))
    }

    /**
     * 追加一个 Latin-1 编码帧，用于纯数字的年份与序号
     * @param out - 标签体输出流
     * @param id - 帧 id
     * @param value - 文本内容，null 时跳过
     */
    private fun appendPlainFrame(out: ByteArrayOutputStream, id: String, value: String?) {
        if (value == null) {
            return
        }
        val payload = byteArrayOf(0) + value.toByteArray(Charsets.ISO_8859_1)
        out.write(buildFrame(id, payload))
    }

    /**
     * 构造 ID3v2.3 帧
     * @param id - 帧 id
     * @param payload - 帧内容
     * @returns 帧字节
     */
    private fun buildFrame(id: String, payload: ByteArray): ByteArray {
        val out = ByteArrayOutputStream(payload.size + 10)
        out.write(id.toByteArray(Charsets.ISO_8859_1))
        out.write(be32(payload.size))
        out.write(0)
        out.write(0)
        out.write(payload)
        return out.toByteArray()
    }

    /**
     * 构造 ID3v2.3 标签头
     * @param size - 标签体字节数
     * @returns 10 字节标签头
     */
    private fun id3Header(size: Int): ByteArray {
        require(size < 0x0FFFFFFF) { "ID3v2 标签过大" }
        return byteArrayOf(
            'I'.code.toByte(),
            'D'.code.toByte(),
            '3'.code.toByte(),
            3,
            0,
            0,
            syncSafeByte(size, 21),
            syncSafeByte(size, 14),
            syncSafeByte(size, 7),
            syncSafeByte(size, 0),
        )
    }

    /**
     * 构造 USLT 歌词帧内容
     * @param text - 歌词文本
     * @returns 帧内容
     */
    private fun usltPayload(text: String): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(1)
        out.write("und".toByteArray(Charsets.ISO_8859_1))
        out.write(byteArrayOf(0xFF.toByte(), 0xFE.toByte()))
        out.write(byteArrayOf(0, 0))
        out.write(byteArrayOf(0xFF.toByte(), 0xFE.toByte()))
        out.write(text.toByteArray(Charsets.UTF_16LE))
        return out.toByteArray()
    }

    /**
     * 构造 APIC 封面帧内容
     * @param cover - 图片字节
     * @returns 帧内容
     */
    private fun apicPayload(cover: ByteArray): ByteArray {
        val mime = if (isPng(cover)) "image/png" else "image/jpeg"
        val out = ByteArrayOutputStream()
        out.write(1)
        out.write(mime.toByteArray(Charsets.ISO_8859_1))
        out.write(0)
        out.write(3)
        out.write(byteArrayOf(0, 0))
        out.write(cover)
        return out.toByteArray()
    }

    /**
     * 重写 FLAC 的 Vorbis comment 与 PICTURE 块
     *
     * 保留 STREAMINFO 与其他未知块，丢弃旧 PADDING 并在末尾补一块新的填充
     * @param file - 源文件
     * @param temp - 临时文件
     * @param fields - 待写入字段
     */
    private fun writeFlac(file: File, temp: File, fields: TagFields) {
        val start = flacStart(file)
        val (blocks, audioStart) = readFlacBlocks(file, start)
        val streamInfo = blocks.firstOrNull { it.type == BLOCK_STREAMINFO }
            ?: throw IllegalStateException("FLAC 缺少 STREAMINFO")
        val comments = blocks.filter { it.type == BLOCK_VORBIS_COMMENT }
            .flatMap { parseVorbisComments(it.data) }
            .filter { (key, _) -> key.uppercase() !in OWNED_VORBIS_KEYS }
        val keptPictures = blocks.filter { it.type == BLOCK_PICTURE }
            .filter { pictureType(it.data) != PICTURE_FRONT_COVER }
        val rebuilt = mutableListOf<FlacBlock>()
        rebuilt += streamInfo
        rebuilt += blocks.filter { it.type !in REBUILT_BLOCKS }
        rebuilt += FlacBlock(
            BLOCK_VORBIS_COMMENT,
            buildVorbisComment(comments + vorbisEntries(fields)),
        )
        rebuilt += keptPictures
        fields.cover?.let { rebuilt += FlacBlock(BLOCK_PICTURE, buildPictureBlock(it)) }
        rebuilt += FlacBlock(BLOCK_PADDING, ByteArray(FLAC_PADDING_BYTES))
        FileOutputStream(temp).use { out ->
            out.write("fLaC".toByteArray(Charsets.ISO_8859_1))
            rebuilt.forEachIndexed { index, block ->
                writeFlacBlock(out, block, index == rebuilt.lastIndex)
            }
            copyRange(file, audioStart, file.length(), out)
        }
    }

    /** 重建时统一丢弃的块类型 */
    private val REBUILT_BLOCKS = setOf(
        BLOCK_STREAMINFO,
        BLOCK_PADDING,
        BLOCK_VORBIS_COMMENT,
        BLOCK_PICTURE,
    )

    /**
     * 计算 FLAC 数据起始偏移，带 ID3 前缀的文件按标签长度跳过
     * @param file - 源文件
     * @returns FLAC 数据起始偏移
     */
    private fun flacStart(file: File): Long {
        val head = readHead(file, 10)
        if (!isId3(head)) {
            return 0L
        }
        val version = head[3].toInt() and 0xFF
        val size = syncSafe(head, 6)
        val footer = if (version == 4 && (head[5].toInt() and 0x10) != 0) 10 else 0
        return 10L + size + footer
    }

    /**
     * 读取 FLAC 元数据块
     * @param file - 源文件
     * @param start - FLAC 数据起始偏移
     * @returns 元数据块列表与音频数据起始偏移
     */
    private fun readFlacBlocks(file: File, start: Long): Pair<List<FlacBlock>, Long> {
        val blocks = mutableListOf<FlacBlock>()
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(start)
            val magic = ByteArray(4)
            raf.readFully(magic)
            require(String(magic, Charsets.ISO_8859_1) == "fLaC") { "缺少 FLAC 标记" }
            var pos = start + 4
            while (true) {
                raf.seek(pos)
                val header = ByteArray(4)
                raf.readFully(header)
                val type = header[0].toInt() and 0x7F
                val isLast = (header[0].toInt() and 0x80) != 0
                val length = be24(header, 1)
                val data = ByteArray(length)
                raf.readFully(data)
                blocks += FlacBlock(type, data)
                pos += 4 + length
                if (isLast) {
                    break
                }
                require(blocks.size < 128) { "FLAC 元数据块过多" }
            }
            return blocks to pos
        }
    }

    /**
     * 写出一个 FLAC 元数据块
     * @param out - 输出流
     * @param block - 元数据块
     * @param isLast - 是否为最后一块
     */
    private fun writeFlacBlock(out: OutputStream, block: FlacBlock, isLast: Boolean) {
        require(block.data.size < 0x1000000) { "FLAC 元数据块过大" }
        val type = if (isLast) block.type or 0x80 else block.type
        out.write(type)
        out.write(be24(block.data.size))
        out.write(block.data)
    }

    /**
     * 解析 Vorbis comment 块
     * @param data - 块内容
     * @returns 键值对列表，格式异常时返回已解析部分
     */
    private fun parseVorbisComments(data: ByteArray): List<Pair<String, String>> {
        val entries = mutableListOf<Pair<String, String>>()
        var pos = 0
        if (data.size < 8) {
            return entries
        }
        val vendorLength = le32(data, 0)
        pos = 4 + vendorLength
        if (pos + 4 > data.size) {
            return entries
        }
        val count = le32(data, pos)
        pos += 4
        repeat(count) {
            if (pos + 4 > data.size) {
                return entries
            }
            val length = le32(data, pos)
            pos += 4
            if (length < 0 || pos + length > data.size) {
                return entries
            }
            val text = String(data, pos, length, Charsets.UTF_8)
            pos += length
            val separator = text.indexOf('=')
            if (separator > 0) {
                entries += text.substring(0, separator) to text.substring(separator + 1)
            }
        }
        return entries
    }

    /**
     * 构造 Vorbis comment 块内容
     * @param entries - 键值对列表
     * @returns 块内容
     */
    private fun buildVorbisComment(entries: List<Pair<String, String>>): ByteArray {
        val vendor = "SPlayer-Next".toByteArray(Charsets.UTF_8)
        val out = ByteArrayOutputStream()
        out.write(le32(vendor.size))
        out.write(vendor)
        out.write(le32(entries.size))
        entries.forEach { (key, value) ->
            val line = "$key=$value".toByteArray(Charsets.UTF_8)
            out.write(le32(line.size))
            out.write(line)
        }
        return out.toByteArray()
    }

    /**
     * 生成待写入的 Vorbis comment 条目
     * @param fields - 待写入字段
     * @returns 键值对列表
     */
    private fun vorbisEntries(fields: TagFields): List<Pair<String, String>> {
        val entries = mutableListOf<Pair<String, String>>()
        fields.title?.let { entries += "TITLE" to it }
        fields.artist?.let { entries += "ARTIST" to it }
        fields.album?.let { entries += "ALBUM" to it }
        fields.albumArtist?.let { entries += "ALBUMARTIST" to it }
        fields.year?.let { entries += "DATE" to it.toString() }
        fields.genre?.let { entries += "GENRE" to it }
        fields.trackNumber?.let { entries += "TRACKNUMBER" to it.toString() }
        fields.discNumber?.let { entries += "DISCNUMBER" to it.toString() }
        fields.lyrics?.let { entries += "LYRICS" to it }
        return entries
    }

    /**
     * 读取 PICTURE 块的图片类型
     * @param data - 块内容
     * @returns 图片类型，内容异常时为 0
     */
    private fun pictureType(data: ByteArray): Int {
        return if (data.size >= 4) be32(data, 0) else 0
    }

    /**
     * 构造 PICTURE 块内容
     * @param cover - 图片字节
     * @returns 块内容
     */
    private fun buildPictureBlock(cover: ByteArray): ByteArray {
        val mime = (if (isPng(cover)) "image/png" else "image/jpeg").toByteArray(Charsets.ISO_8859_1)
        val size = imageSize(cover)
        val out = ByteArrayOutputStream()
        out.write(be32(PICTURE_FRONT_COVER))
        out.write(be32(mime.size))
        out.write(mime)
        out.write(be32(0))
        out.write(be32(size.first))
        out.write(be32(size.second))
        out.write(be32(if (isPng(cover)) 32 else 24))
        out.write(be32(0))
        out.write(be32(cover.size))
        out.write(cover)
        return out.toByteArray()
    }

    /**
     * 重写 MP4/M4A 的 ilst 元数据
     *
     * 只重建 moov.udta.meta.ilst，未接管的条目原样保留；moov 尺寸变化后按顶层 box 位移
     * 修正 stco/co64 中的样本偏移，保证音频数据仍可寻址
     * @param file - 源文件
     * @param temp - 临时文件
     * @param fields - 待写入字段
     */
    private fun writeMp4(file: File, temp: File, fields: TagFields) {
        val boxes = readTopLevelBoxes(file)
        val moov = boxes.firstOrNull { it.type == "moov" }
            ?: throw IllegalStateException("MP4 缺少 moov")
        val moovBytes = readBytes(file, moov.start, moov.size.toInt())
        val newMoov = rebuildMoov(moovBytes, fields)
        var offset = 0L
        for (box in boxes) {
            val newStart = offset
            offset += if (box.type == "moov") newMoov.size.toLong() else box.size
            val delta = newStart - box.start
            if (box.type != "moov" && delta != 0L) {
                patchChunkOffsets(newMoov, box.start, box.end, delta)
            }
        }
        FileOutputStream(temp).use { out ->
            for (box in boxes) {
                if (box.type == "moov") {
                    out.write(newMoov)
                } else {
                    copyRange(file, box.start, box.end, out)
                }
            }
        }
    }

    /**
     * 重建 moov box
     * @param moov - 原 moov 字节（含 box 头）
     * @param fields - 待写入字段
     * @returns 新的 moov 字节
     */
    private fun rebuildMoov(moov: ByteArray, fields: TagFields): ByteArray {
        val children = parseBoxes(moov, moovHeaderSize(moov), moov.size)
        val udta = children.firstOrNull { it.type == "udta" }
        val items = udta?.let { readIlstItems(moov, it) } ?: emptyList()
        val metaChildren = mutableListOf<ByteArray>()
        if (udta != null) {
            val udtaChildren = parseBoxes(moov, udta.start + udta.headerSize, udta.end)
            val meta = udtaChildren.firstOrNull { it.type == "meta" }
            if (meta != null) {
                val childStart = metaChildrenStart(moov, meta)
                parseBoxes(moov, childStart, meta.end).forEach { child ->
                    if (child.type != "ilst") {
                        metaChildren += moov.copyOfRange(child.start, child.end)
                    }
                }
            }
        }
        if (metaChildren.none { it.isHandlerBox() }) {
            metaChildren.add(0, buildMetaHandler())
        }
        metaChildren += buildIlst(items, fields)
        val meta = buildBox("meta", byteArrayOf(0, 0, 0, 0) + metaChildren.concat())
        val newUdta = buildBox(
            "udta",
            if (udta == null) {
                meta
            } else {
                val kept = parseBoxes(moov, udta.start + udta.headerSize, udta.end)
                    .filter { it.type != "meta" }
                    .map { moov.copyOfRange(it.start, it.end) }
                kept.concat() + meta
            },
        )
        val keptChildren = children.filter { it.type != "udta" }.map { moov.copyOfRange(it.start, it.end) }
        // 重建 box 头，原 moov 长度已不适用于新的子 box 组合
        return buildBox("moov", keptChildren.concat() + newUdta)
    }

    /**
     * 读取 moov 内已存在的 ilst 条目
     * @param moov - moov 字节
     * @param udta - udta box 描述
     * @returns 条目类型与原始字节的列表
     */
    private fun readIlstItems(moov: ByteArray, udta: BoxSpan): List<Pair<String, ByteArray>> {
        val udtaChildren = parseBoxes(moov, udta.start + udta.headerSize, udta.end)
        val meta = udtaChildren.firstOrNull { it.type == "meta" } ?: return emptyList()
        val metaChildren = parseBoxes(moov, metaChildrenStart(moov, meta), meta.end)
        val ilst = metaChildren.firstOrNull { it.type == "ilst" } ?: return emptyList()
        return parseBoxes(moov, ilst.start + ilst.headerSize, ilst.end)
            .map { it.type to moov.copyOfRange(it.start, it.end) }
    }

    /**
     * 构造 ilst box，接管字段以新值写入，其余条目原样保留
     * @param items - 原条目
     * @param fields - 待写入字段
     * @returns ilst 字节
     */
    private fun buildIlst(items: List<Pair<String, ByteArray>>, fields: TagFields): ByteArray {
        val out = ByteArrayOutputStream()
        items.filter { it.first !in OWNED_MP4_ITEMS }.forEach { out.write(it.second) }
        fields.title?.let { out.write(textItem("\u00A9nam", it)) }
        fields.artist?.let { out.write(textItem("\u00A9ART", it)) }
        fields.album?.let { out.write(textItem("\u00A9alb", it)) }
        fields.albumArtist?.let { out.write(textItem("aART", it)) }
        fields.year?.let { out.write(textItem("\u00A9day", it.toString())) }
        fields.genre?.let { out.write(textItem("\u00A9gen", it)) }
        fields.trackNumber?.let { out.write(numberItem("trkn", it, 8)) }
        fields.discNumber?.let { out.write(numberItem("disk", it, 6)) }
        fields.lyrics?.let { out.write(textItem("\u00A9lyr", it)) }
        fields.cover?.let { out.write(coverItem(it)) }
        return buildBox("ilst", out.toByteArray())
    }

    /**
     * 构造文本条目
     * @param type - 条目类型
     * @param text - 文本内容
     * @returns 条目字节
     */
    private fun textItem(type: String, text: String): ByteArray {
        return buildBox(type, dataAtom(DATA_TYPE_UTF8, text.toByteArray(Charsets.UTF_8)))
    }

    /**
     * 构造序号条目
     * @param type - 条目类型
     * @param value - 序号
     * @param length - 载荷长度，trkn 为 8 字节，disk 为 6 字节
     * @returns 条目字节
     */
    private fun numberItem(type: String, value: Int, length: Int): ByteArray {
        val payload = ByteArray(length)
        payload[2] = ((value shr 8) and 0xFF).toByte()
        payload[3] = (value and 0xFF).toByte()
        return buildBox(type, dataAtom(DATA_TYPE_INT, payload))
    }

    /**
     * 构造封面条目
     * @param cover - 图片字节
     * @returns 条目字节
     */
    private fun coverItem(cover: ByteArray): ByteArray {
        val type = if (isPng(cover)) DATA_TYPE_PNG else DATA_TYPE_JPEG
        return buildBox("covr", dataAtom(type, cover))
    }

    /**
     * 构造 ilst 的 data 子 box
     * @param typeCode - 数据类型编码
     * @param payload - 数据内容
     * @returns data box 字节
     */
    private fun dataAtom(typeCode: Int, payload: ByteArray): ByteArray {
        return buildBox("data", be32(typeCode) + byteArrayOf(0, 0, 0, 0) + payload)
    }

    /**
     * 构造 meta 的 hdlr box
     * @returns hdlr box 字节
     */
    private fun buildMetaHandler(): ByteArray {
        val body = ByteArrayOutputStream()
        body.write(byteArrayOf(0, 0, 0, 0))
        body.write(byteArrayOf(0, 0, 0, 0))
        body.write("mdir".toByteArray(Charsets.ISO_8859_1))
        body.write(ByteArray(12))
        body.write(0)
        return buildBox("hdlr", body.toByteArray())
    }

    /**
     * 判断 meta 子 box 是否为 hdlr
     * @returns 是 hdlr 时为 true
     */
    private fun ByteArray.isHandlerBox(): Boolean {
        return size >= 8 && String(this, 4, 4, Charsets.ISO_8859_1) == "hdlr"
    }

    /**
     * 计算 moov 内子 box 的起始偏移
     * @param moov - moov 字节
     * @returns 子 box 起始偏移
     */
    private fun moovHeaderSize(moov: ByteArray): Int {
        val size = be32(moov, 0).toLong()
        return if (size == 1L) 16 else 8
    }

    /**
     * 计算 meta 内子 box 的起始偏移
     *
     * meta 按标准是完整 box（多 4 字节版本与标志），少数文件省略了这 4 字节，用紧随 box 头
     * 的字节是否像子 box 来判断布局
     * @param bytes - 包含 meta 的字节
     * @param meta - meta box 描述
     * @returns 子 box 起始偏移
     */
    private fun metaChildrenStart(bytes: ByteArray, meta: BoxSpan): Int {
        val plainStart = meta.start + meta.headerSize
        if (plainStart + 8 <= meta.end) {
            val type = String(bytes, plainStart + 4, 4, Charsets.ISO_8859_1)
            if (type in setOf("hdlr", "ilst", "keys", "free")) {
                return plainStart
            }
        }
        return plainStart + 4
    }

    /**
     * 修正 stco/co64 中落在指定区间的样本偏移
     * @param moov - 新的 moov 字节，原地修改
     * @param rangeStart - 顶层 box 原起始偏移
     * @param rangeEnd - 顶层 box 原结束偏移
     * @param delta - 该 box 的位移量
     */
    private fun patchChunkOffsets(moov: ByteArray, rangeStart: Long, rangeEnd: Long, delta: Long) {
        val containers = setOf("moov", "trak", "mdia", "minf", "stbl", "edts", "dinf")
        fun walk(start: Int, end: Int) {
            parseBoxes(moov, start, end).forEach { box ->
                when {
                    box.type == "stco" -> patchStco(moov, box, rangeStart, rangeEnd, delta)
                    box.type == "co64" -> patchCo64(moov, box, rangeStart, rangeEnd, delta)
                    box.type in containers -> walk(box.start + box.headerSize, box.end)
                }
            }
        }
        walk(moovHeaderSize(moov), moov.size)
    }

    /**
     * 修正 32 位样本偏移表
     * @param bytes - moov 字节
     * @param box - stco box 描述
     * @param rangeStart - 顶层 box 原起始偏移
     * @param rangeEnd - 顶层 box 原结束偏移
     * @param delta - 位移量
     */
    private fun patchStco(
        bytes: ByteArray,
        box: BoxSpan,
        rangeStart: Long,
        rangeEnd: Long,
        delta: Long,
    ) {
        val count = be32(bytes, box.start + box.headerSize + 4)
        var pos = box.start + box.headerSize + 8
        repeat(count) {
            if (pos + 4 > box.end) {
                return
            }
            val value = be32(bytes, pos).toLong()
            if (value in rangeStart until rangeEnd) {
                val patched = value + delta
                require(patched in 0..0xFFFFFFFFL) { "MP4 样本偏移溢出" }
                writeBe32(bytes, pos, patched.toInt())
            }
            pos += 4
        }
    }

    /**
     * 修正 64 位样本偏移表
     * @param bytes - moov 字节
     * @param box - co64 box 描述
     * @param rangeStart - 顶层 box 原起始偏移
     * @param rangeEnd - 顶层 box 原结束偏移
     * @param delta - 位移量
     */
    private fun patchCo64(
        bytes: ByteArray,
        box: BoxSpan,
        rangeStart: Long,
        rangeEnd: Long,
        delta: Long,
    ) {
        val count = be32(bytes, box.start + box.headerSize + 4)
        var pos = box.start + box.headerSize + 8
        repeat(count) {
            if (pos + 8 > box.end) {
                return
            }
            val value = be64(bytes, pos)
            if (value in rangeStart until rangeEnd) {
                writeBe64(bytes, pos, value + delta)
            }
            pos += 8
        }
    }

    /**
     * 解析一段字节中的连续 box
     * @param bytes - 字节数组
     * @param start - 起始偏移
     * @param end - 结束偏移
     * @returns box 描述列表，结构异常时提前结束
     */
    private fun parseBoxes(bytes: ByteArray, start: Int, end: Int): List<BoxSpan> {
        val boxes = mutableListOf<BoxSpan>()
        var pos = start
        while (pos + 8 <= end) {
            var size = be32(bytes, pos).toLong()
            val type = String(bytes, pos + 4, 4, Charsets.ISO_8859_1)
            var headerSize = 8
            if (size == 1L) {
                if (pos + 16 > end) {
                    break
                }
                size = be64(bytes, pos + 8)
                headerSize = 16
            } else if (size == 0L) {
                size = (end - pos).toLong()
            }
            if (size < headerSize || pos + size > end) {
                break
            }
            boxes += BoxSpan(type, pos, headerSize, size.toInt())
            pos += size.toInt()
        }
        return boxes
    }

    /**
     * 读取顶层 box
     * @param file - 源文件
     * @returns 顶层 box 描述列表
     */
    private fun readTopLevelBoxes(file: File): List<FileBox> {
        val boxes = mutableListOf<FileBox>()
        val total = file.length()
        RandomAccessFile(file, "r").use { raf ->
            var pos = 0L
            while (pos + 8 <= total) {
                raf.seek(pos)
                val head = ByteArray(8)
                raf.readFully(head)
                var size = be32(head, 0).toLong()
                val type = String(head, 4, 4, Charsets.ISO_8859_1)
                var headerSize = 8
                if (size == 1L) {
                    val large = ByteArray(8)
                    raf.readFully(large)
                    size = be64(large, 0)
                    headerSize = 16
                } else if (size == 0L) {
                    size = total - pos
                }
                require(size >= headerSize && pos + size <= total) { "MP4 box 结构异常：$type" }
                boxes += FileBox(type, pos, headerSize, size)
                pos += size
            }
        }
        return boxes
    }

    /**
     * 构造 MP4 box
     * @param type - box 类型
     * @param body - box 内容
     * @returns box 字节
     */
    private fun buildBox(type: String, body: ByteArray): ByteArray {
        val out = ByteArrayOutputStream(body.size + 8)
        out.write(be32(body.size + 8))
        out.write(type.toByteArray(Charsets.ISO_8859_1))
        out.write(body)
        return out.toByteArray()
    }

    /**
     * 读取文件指定范围
     * @param file - 源文件
     * @param start - 起始偏移
     * @param length - 字节数
     * @returns 读到的字节
     */
    private fun readBytes(file: File, start: Long, length: Int): ByteArray {
        val bytes = ByteArray(length)
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(start)
            raf.readFully(bytes)
        }
        return bytes
    }

    /**
     * 读取文件头部若干字节
     * @param file - 源文件
     * @param length - 字节数
     * @param offset - 起始偏移
     * @returns 读到的字节，文件不足时为实际长度
     */
    private fun readHead(file: File, length: Int, offset: Long = 0L): ByteArray {
        val size = (file.length() - offset).coerceAtMost(length.toLong()).toInt()
        if (size <= 0) {
            return ByteArray(0)
        }
        return readBytes(file, offset, size)
    }

    /**
     * 把源文件的指定区间拷贝到输出流
     * @param source - 源文件
     * @param start - 起始偏移
     * @param end - 结束偏移
     * @param out - 输出流
     */
    private fun copyRange(source: File, start: Long, end: Long, out: OutputStream) {
        if (start >= end) {
            return
        }
        RandomAccessFile(source, "r").use { raf ->
            raf.seek(start)
            val buffer = ByteArray(COPY_BUFFER)
            var remaining = end - start
            while (remaining > 0) {
                val read = raf.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
                if (read <= 0) {
                    break
                }
                out.write(buffer, 0, read)
                remaining -= read
            }
        }
    }

    /**
     * 判断是否为 ID3v2 标签
     * @param head - 文件头字节
     * @returns 是 ID3v2 时为 true
     */
    private fun isId3(head: ByteArray): Boolean {
        return head.size >= 10 && head[0] == 'I'.code.toByte() && head[1] == 'D'.code.toByte() &&
            head[2] == '3'.code.toByte()
    }

    /**
     * 判断是否为 PNG
     * @param bytes - 图片字节
     * @returns 是 PNG 时为 true
     */
    private fun isPng(bytes: ByteArray): Boolean {
        return bytes.size >= 8 &&
            bytes[0] == 0x89.toByte() &&
            bytes[1] == 'P'.code.toByte() &&
            bytes[2] == 'N'.code.toByte() &&
            bytes[3] == 'G'.code.toByte()
    }

    /**
     * 读取图片宽高
     * @param bytes - 图片字节
     * @returns 宽高，无法解析时为 0
     */
    private fun imageSize(bytes: ByteArray): Pair<Int, Int> {
        if (isPng(bytes) && bytes.size >= 24) {
            return be32(bytes, 16) to be32(bytes, 20)
        }
        if (bytes.size >= 4 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte()) {
            var pos = 2
            while (pos + 4 < bytes.size) {
                if (bytes[pos] != 0xFF.toByte()) {
                    pos += 1
                    continue
                }
                val marker = bytes[pos + 1].toInt() and 0xFF
                if (marker in 0xC0..0xCF && marker != 0xC4 && marker != 0xC8 && marker != 0xCC) {
                    if (pos + 9 > bytes.size) {
                        return 0 to 0
                    }
                    val height = ((bytes[pos + 5].toInt() and 0xFF) shl 8) or
                        (bytes[pos + 6].toInt() and 0xFF)
                    val width = ((bytes[pos + 7].toInt() and 0xFF) shl 8) or
                        (bytes[pos + 8].toInt() and 0xFF)
                    return width to height
                }
                val length = ((bytes[pos + 2].toInt() and 0xFF) shl 8) or
                    (bytes[pos + 3].toInt() and 0xFF)
                if (length < 2) {
                    return 0 to 0
                }
                pos += 2 + length
            }
        }
        return 0 to 0
    }

    /**
     * 读取大端 32 位无符号整数
     * @param bytes - 字节数组
     * @param offset - 偏移
     * @returns 无符号整数值
     */
    private fun be32(bytes: ByteArray, offset: Int): Int {
        return ((bytes[offset].toInt() and 0xFF) shl 24) or
            ((bytes[offset + 1].toInt() and 0xFF) shl 16) or
            ((bytes[offset + 2].toInt() and 0xFF) shl 8) or
            (bytes[offset + 3].toInt() and 0xFF)
    }

    /**
     * 读取大端 64 位整数
     * @param bytes - 字节数组
     * @param offset - 偏移
     * @returns 整数值
     */
    private fun be64(bytes: ByteArray, offset: Int): Long {
        return (be32(bytes, offset).toLong() shl 32) or (be32(bytes, offset + 4).toLong() and 0xFFFFFFFFL)
    }

    /**
     * 写入大端 32 位整数
     * @param bytes - 目标字节数组
     * @param offset - 偏移
     * @param value - 整数值
     */
    private fun writeBe32(bytes: ByteArray, offset: Int, value: Int) {
        bytes[offset] = (value ushr 24).toByte()
        bytes[offset + 1] = (value ushr 16).toByte()
        bytes[offset + 2] = (value ushr 8).toByte()
        bytes[offset + 3] = value.toByte()
    }

    /**
     * 写入大端 64 位整数
     * @param bytes - 目标字节数组
     * @param offset - 偏移
     * @param value - 整数值
     */
    private fun writeBe64(bytes: ByteArray, offset: Int, value: Long) {
        writeBe32(bytes, offset, (value ushr 32).toInt())
        writeBe32(bytes, offset + 4, value.toInt())
    }

    /**
     * 读取小端 32 位无符号整数
     * @param bytes - 字节数组
     * @param offset - 偏移
     * @returns 无符号整数值
     */
    private fun le32(bytes: ByteArray, offset: Int): Int {
        return ((bytes[offset + 3].toInt() and 0xFF) shl 24) or
            ((bytes[offset + 2].toInt() and 0xFF) shl 16) or
            ((bytes[offset + 1].toInt() and 0xFF) shl 8) or
            (bytes[offset].toInt() and 0xFF)
    }

    /**
     * 构造大端 32 位整数
     * @param value - 整数值
     * @returns 4 字节数组
     */
    private fun be32(value: Int): ByteArray {
        return byteArrayOf(
            (value ushr 24).toByte(),
            (value ushr 16).toByte(),
            (value ushr 8).toByte(),
            value.toByte(),
        )
    }

    /**
     * 构造大端 24 位整数
     * @param value - 整数值
     * @returns 3 字节数组
     */
    private fun be24(value: Int): ByteArray {
        return byteArrayOf((value ushr 16).toByte(), (value ushr 8).toByte(), value.toByte())
    }

    /**
     * 读取大端 24 位无符号整数
     * @param bytes - 字节数组
     * @param offset - 偏移
     * @returns 无符号整数值
     */
    private fun be24(bytes: ByteArray, offset: Int): Int {
        return ((bytes[offset].toInt() and 0xFF) shl 16) or
            ((bytes[offset + 1].toInt() and 0xFF) shl 8) or
            (bytes[offset + 2].toInt() and 0xFF)
    }

    /**
     * 构造小端 32 位整数
     * @param value - 整数值
     * @returns 4 字节数组
     */
    private fun le32(value: Int): ByteArray {
        return byteArrayOf(
            value.toByte(),
            (value ushr 8).toByte(),
            (value ushr 16).toByte(),
            (value ushr 24).toByte(),
        )
    }

    /**
     * 读取 ID3v2 同步安全整数
     * @param bytes - 字节数组
     * @param offset - 偏移
     * @returns 整数值
     */
    private fun syncSafe(bytes: ByteArray, offset: Int): Int {
        return ((bytes[offset].toInt() and 0x7F) shl 21) or
            ((bytes[offset + 1].toInt() and 0x7F) shl 14) or
            ((bytes[offset + 2].toInt() and 0x7F) shl 7) or
            (bytes[offset + 3].toInt() and 0x7F)
    }

    /**
     * 构造同步安全字节
     * @param value - 整数值
     * @param shift - 位移位数
     * @returns 单个字节
     */
    private fun syncSafeByte(value: Int, shift: Int): Byte {
        return ((value shr shift) and 0x7F).toByte()
    }

    /**
     * 拼接多个字节数组
     * @returns 拼接结果
     */
    private fun List<ByteArray>.concat(): ByteArray {
        val out = ByteArrayOutputStream()
        forEach { out.write(it) }
        return out.toByteArray()
    }

    /** FLAC 元数据块类型：STREAMINFO */
    private const val BLOCK_STREAMINFO = 0

    /** FLAC 元数据块类型：PADDING */
    private const val BLOCK_PADDING = 1

    /** FLAC 元数据块类型：VORBIS_COMMENT */
    private const val BLOCK_VORBIS_COMMENT = 4

    /** FLAC 元数据块类型：PICTURE */
    private const val BLOCK_PICTURE = 6

    /** FLAC 图片类型：封面（正面） */
    private const val PICTURE_FRONT_COVER = 3

    /** MP4 data box 类型：UTF-8 文本 */
    private const val DATA_TYPE_UTF8 = 1

    /** MP4 data box 类型：有符号整数 */
    private const val DATA_TYPE_INT = 21

    /** MP4 data box 类型：JPEG 图片 */
    private const val DATA_TYPE_JPEG = 13

    /** MP4 data box 类型：PNG 图片 */
    private const val DATA_TYPE_PNG = 14

    /**
     * FLAC 元数据块
     * @property type - 块类型
     * @property data - 块内容
     */
    private class FlacBlock(val type: Int, val data: ByteArray)

    /**
     * 字节数组内的 box 偏移描述
     * @property type - box 类型
     * @property start - 起始偏移
     * @property headerSize - box 头长度
     * @property size - box 总长度
     */
    private class BoxSpan(
        val type: String,
        val start: Int,
        val headerSize: Int,
        val size: Int,
    ) {
        /** box 结束偏移 */
        val end: Int get() = start + size
    }

    /**
     * 顶层 box 的文件偏移描述
     * @property type - box 类型
     * @property start - 起始偏移
     * @property headerSize - box 头长度
     * @property size - box 总长度
     */
    private class FileBox(
        val type: String,
        val start: Long,
        val headerSize: Int,
        val size: Long,
    ) {
        /** box 结束偏移 */
        val end: Long get() = start + size
    }
}
