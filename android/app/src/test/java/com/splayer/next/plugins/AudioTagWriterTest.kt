package com.splayer.next.plugins

import java.io.ByteArrayOutputStream
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * 标签写入器的容器级单测
 *
 * 用最小可解析的容器样本驱动真实文件写入，再按各容器规范回读校验，覆盖覆盖写入、
 * 幂等、封面、未知容器跳过与失败不破坏原文件
 */
class AudioTagWriterTest {
    @get:Rule
    val folder = TemporaryFolder()

    /** 1x1 的 JPEG 头部样本，足够通过图片类型嗅探 */
    private val jpegCover: ByteArray = byteArrayOf(
        0xFF.toByte(),
        0xD8.toByte(),
        0xFF.toByte(),
        0xE0.toByte(),
        0x00,
        0x10,
        'J'.code.toByte(),
        'F'.code.toByte(),
        'I'.code.toByte(),
        'F'.code.toByte(),
        0x00,
        0x01,
        0x01,
        0x00,
        0x00,
        0x01,
        0x00,
        0x01,
        0x00,
        0x00,
        0xFF.toByte(),
        0xD9.toByte(),
    )

    /** MP3 音频数据样本，以合法 MPEG 帧头开头，写入后应逐字节保留 */
    private val audioPayload: ByteArray =
        byteArrayOf(0xFF.toByte(), 0xFB.toByte(), 0x90.toByte(), 0x64.toByte()) +
            ByteArray(508) { (it % 251).toByte() }

    /**
     * 无标签的 MP3 写入文本与封面后可按 ID3v2.3 回读
     */
    @Test
    fun writesId3v23TextAndCover() {
        val file = folder.newFile("plain.mp3")
        file.writeBytes(audioPayload)

        val result = AudioTagWriter.write(file, fields())

        assertTrue(result.message, result.ok)
        assertEquals("mp3", result.container)
        val tag = parseId3(file.readBytes())
        assertEquals(3, tag.version)
        assertEquals("标题", textOf(tag, "TIT2"))
        assertEquals("歌手", textOf(tag, "TPE1"))
        assertEquals("专辑", textOf(tag, "TALB"))
        assertEquals("专辑歌手", textOf(tag, "TPE2"))
        assertEquals("2024", textOf(tag, "TYER"))
        assertEquals("流行", textOf(tag, "TCON"))
        assertEquals("3", textOf(tag, "TRCK"))
        assertEquals("1", textOf(tag, "TPOS"))
        assertEquals("歌词文本", usltOf(tag))
        val apic = tag.frames.first { it.id == "APIC" }.payload
        assertTrue(String(apic, 1, 10, Charsets.ISO_8859_1) == "image/jpeg")
        assertArrayEquals(jpegCover, apic.copyOfRange(apic.size - jpegCover.size, apic.size))
        assertArrayEquals(audioPayload, file.readBytes().copyOfRange(tag.audioStart, tag.audioStart + audioPayload.size))
    }

    /**
     * UTF-16 歌词的空描述符与正文各自带 BOM，供标准标签解析器识别
     */
    @Test
    fun writesUtf16BomForEmptyLyricsDescriptor() {
        val file = folder.newFile("lyrics.mp3")
        file.writeBytes(audioPayload)

        val result = AudioTagWriter.write(file, TagFields(lyrics = "[00:00.00]歌词"))

        assertTrue(result.message, result.ok)
        val payload = parseId3(file.readBytes()).frames.first { it.id == "USLT" }.payload
        val expectedHead = byteArrayOf(
            1,
            'u'.code.toByte(),
            'n'.code.toByte(),
            'd'.code.toByte(),
            0xFF.toByte(),
            0xFE.toByte(),
            0,
            0,
            0xFF.toByte(),
            0xFE.toByte(),
        )
        assertArrayEquals(expectedHead, payload.copyOfRange(0, expectedHead.size))
        assertEquals("[00:00.00]歌词", usltOf(parseId3(file.readBytes())))
    }

    /**
     * 重复写入不会叠加帧，旧值被新值替换
     */
    @Test
    fun rewritesTagsIdempotently() {
        val file = folder.newFile("twice.mp3")
        file.writeBytes(audioPayload)

        AudioTagWriter.write(file, fields())
        AudioTagWriter.write(file, fields().copy(title = "新标题"))

        val tag = parseId3(file.readBytes())
        assertEquals(1, tag.frames.count { it.id == "TIT2" })
        assertEquals("新标题", textOf(tag, "TIT2"))
        assertEquals(1, tag.frames.count { it.id == "APIC" })
    }

    /**
     * 旧标签里非接管的帧保留，接管的帧被替换
     */
    @Test
    fun keepsForeignFrames() {
        val file = folder.newFile("legacy.mp3")
        file.writeBytes(legacyId3File())

        AudioTagWriter.write(file, TagFields(title = "新标题"))

        val tag = parseId3(file.readBytes())
        assertEquals("新标题", textOf(tag, "TIT2"))
        assertNotNull(tag.frames.firstOrNull { it.id == "TSSE" })
        assertEquals(1, tag.frames.count { it.id == "TIT2" })
        assertArrayEquals(audioPayload, file.readBytes().copyOfRange(tag.audioStart, tag.audioStart + audioPayload.size))
    }

    /**
     * FLAC 写入 Vorbis comment 与 PICTURE，并保留音频数据
     */
    @Test
    fun writesFlacCommentsAndPicture() {
        val file = folder.newFile("sample.flac")
        file.writeBytes(flacFile())

        val result = AudioTagWriter.write(file, fields())

        assertTrue(result.message, result.ok)
        assertEquals("flac", result.container)
        val parsed = parseFlac(file.readBytes())
        val comment = parsed.blocks.first { it.type == 4 }
        val entries = parseVorbis(comment.data)
        assertEquals("标题", entries["TITLE"])
        assertEquals("歌手", entries["ARTIST"])
        assertEquals("专辑", entries["ALBUM"])
        assertEquals("专辑歌手", entries["ALBUMARTIST"])
        assertEquals("2024", entries["DATE"])
        assertEquals("3", entries["TRACKNUMBER"])
        assertEquals("歌词文本", entries["LYRICS"])
        assertEquals("旧注释", entries["COMMENT"])
        val picture = parsed.blocks.first { it.type == 6 }
        assertEquals(3, be32(picture.data, 0))
        assertArrayEquals(jpegCover, picture.data.copyOfRange(picture.data.size - jpegCover.size, picture.data.size))
        assertEquals(1, parsed.blocks.count { it.type == 6 })
        assertEquals(1, parsed.blocks.count { it.type == 4 })
        assertArrayEquals(audioPayload, file.readBytes().copyOfRange(parsed.audioStart, parsed.audioStart + audioPayload.size))
    }

    /**
     * FLAC 重复写入后仍只有一份注释块与一张封面
     */
    @Test
    fun rewritesFlacIdempotently() {
        val file = folder.newFile("twice.flac")
        file.writeBytes(flacFile())

        AudioTagWriter.write(file, fields())
        AudioTagWriter.write(file, fields().copy(title = "新标题"))

        val parsed = parseFlac(file.readBytes())
        assertEquals(1, parsed.blocks.count { it.type == 4 })
        assertEquals(1, parsed.blocks.count { it.type == 6 })
        assertEquals("新标题", parseVorbis(parsed.blocks.first { it.type == 4 }.data)["TITLE"])
    }

    /**
     * MP4 写入 ilst 后样本偏移仍指向原始音频数据
     */
    @Test
    fun writesMp4AndFixesChunkOffsets() {
        val file = folder.newFile("sample.m4a")
        file.writeBytes(mp4File())

        val result = AudioTagWriter.write(file, fields())

        assertTrue(result.message, result.ok)
        assertEquals("mp4", result.container)
        val bytes = file.readBytes()
        val items = mp4Items(bytes)
        assertEquals("标题", items["\u00A9nam"])
        assertEquals("歌手", items["\u00A9ART"])
        assertEquals("专辑", items["\u00A9alb"])
        assertEquals("专辑歌手", items["aART"])
        assertEquals("2024", items["\u00A9day"])
        assertEquals("歌词文本", items["\u00A9lyr"])
        assertNotNull(items["\u00A9too"])
        val offset = firstChunkOffset(bytes)
        assertArrayEquals(audioPayload, bytes.copyOfRange(offset, offset + audioPayload.size))
    }

    /**
     * MP4 重复写入不会产生重复条目
     */
    @Test
    fun rewritesMp4Idempotently() {
        val file = folder.newFile("twice.m4a")
        file.writeBytes(mp4File())

        AudioTagWriter.write(file, fields())
        AudioTagWriter.write(file, fields().copy(title = "新标题"))

        val items = mp4Items(file.readBytes())
        assertEquals("新标题", items["\u00A9nam"])
        assertEquals(1, countMp4Item(file.readBytes(), "\u00A9nam"))
    }

    /**
     * 未知容器跳过且文件逐字节不变
     */
    @Test
    fun skipsUnknownContainer() {
        val file = folder.newFile("sample.ogg")
        val original = "OggS".toByteArray(Charsets.ISO_8859_1) + ByteArray(256) { 7 }
        file.writeBytes(original)

        val result = AudioTagWriter.write(file, fields())

        assertFalse(result.ok)
        assertTrue(result.skipped)
        assertEquals("unknown", result.container)
        assertArrayEquals(original, file.readBytes())
    }

    /**
     * 没有字段时不改动文件
     */
    @Test
    fun skipsEmptyFields() {
        val file = folder.newFile("empty.mp3")
        file.writeBytes(audioPayload)

        val result = AudioTagWriter.write(file, TagFields())

        assertTrue(result.message, result.ok)
        assertTrue(result.skipped)
        assertArrayEquals(audioPayload, file.readBytes())
    }

    /**
     * 结构损坏的 MP4 写入失败时保留原始文件
     */
    @Test
    fun keepsOriginalOnFailure() {
        val file = folder.newFile("broken.m4a")
        val original = box("ftyp", "M4A ".toByteArray(Charsets.ISO_8859_1)) +
            be32(4096) + "moov".toByteArray(Charsets.ISO_8859_1)
        file.writeBytes(original)

        val result = AudioTagWriter.write(file, fields())

        assertFalse(result.ok)
        assertFalse(result.skipped)
        assertArrayEquals(original, file.readBytes())
        assertEquals(0, folder.root.listFiles()!!.count { it.name.endsWith(".tagtmp") })
    }

    /**
     * 构造一份完整的待写入字段
     * @returns 覆盖全部字段的标签
     */
    private fun fields(): TagFields {
        return TagFields(
            title = "标题",
            artist = "歌手",
            album = "专辑",
            albumArtist = "专辑歌手",
            year = 2024,
            genre = "流行",
            trackNumber = 3,
            discNumber = 1,
            lyrics = "歌词文本",
            cover = jpegCover,
        )
    }

    /**
     * 构造带旧 ID3v2.3 标签的 MP3 样本
     * @returns 文件字节，含旧标题帧与一个非接管帧
     */
    private fun legacyId3File(): ByteArray {
        val oldTitle = textFrame("TIT2", "旧标题")
        val encoder = textFrame("TSSE", "SPlayer 旧编码器")
        val body = oldTitle + encoder + ByteArray(32)
        val out = ByteArrayOutputStream()
        out.write(byteArrayOf('I'.code.toByte(), 'D'.code.toByte(), '3'.code.toByte(), 3, 0, 0))
        out.write(syncSafe(body.size))
        out.write(body)
        out.write(audioPayload)
        return out.toByteArray()
    }

    /**
     * 构造带 STREAMINFO、旧注释与填充块的 FLAC 样本
     * @returns 文件字节
     */
    private fun flacFile(): ByteArray {
        val out = ByteArrayOutputStream()
        out.write("fLaC".toByteArray(Charsets.ISO_8859_1))
        val streamInfo = ByteArray(34)
        out.write(flacBlockHeader(0, streamInfo.size, false))
        out.write(streamInfo)
        val comment = vorbisBlock(listOf("COMMENT" to "旧注释"))
        out.write(flacBlockHeader(4, comment.size, false))
        out.write(comment)
        out.write(flacBlockHeader(1, 64, true))
        out.write(ByteArray(64))
        out.write(audioPayload)
        return out.toByteArray()
    }

    /**
     * 构造带 stco 与旧 ilst 的 MP4 样本
     * @returns 文件字节
     */
    private fun mp4File(): ByteArray {
        val ftyp = box("ftyp", "M4A ".toByteArray(Charsets.ISO_8859_1) + be32(0) +
            "M4A ".toByteArray(Charsets.ISO_8859_1))
        val mdatHeaderSize = 8
        fun moov(chunkOffset: Int): ByteArray {
            val stco = box(
                "stco",
                be32(0) + be32(1) + be32(chunkOffset),
            )
            val stbl = box("stbl", stco)
            val minf = box("minf", stbl)
            val mdia = box("mdia", minf)
            val trak = box("trak", mdia)
            val handler = box(
                "hdlr",
                be32(0) + be32(0) + "mdir".toByteArray(Charsets.ISO_8859_1) + ByteArray(12) + byteArrayOf(0),
            )
            val ilst = box(
                "ilst",
                textItem("\u00A9too", "SPlayer") + textItem("\u00A9nam", "旧标题"),
            )
            val meta = box("meta", be32(0) + handler + ilst)
            val udta = box("udta", meta)
            return box("moov", trak + udta)
        }
        val placeholder = moov(0)
        val chunkOffset = ftyp.size + placeholder.size + mdatHeaderSize
        val realMoov = moov(chunkOffset)
        check(realMoov.size == placeholder.size) { "moov 尺寸不应随偏移量变化" }
        val mdat = box("mdat", audioPayload)
        return ftyp + realMoov + mdat
    }

    /**
     * 构造文本帧
     * @param id - 帧 id
     * @param text - 文本
     * @returns 帧字节
     */
    private fun textFrame(id: String, text: String): ByteArray {
        val payload = byteArrayOf(1, 0xFF.toByte(), 0xFE.toByte()) + text.toByteArray(Charsets.UTF_16LE)
        return id.toByteArray(Charsets.ISO_8859_1) + be32(payload.size) + byteArrayOf(0, 0) + payload
    }

    /**
     * 构造 ilst 文本条目
     * @param type - 条目类型
     * @param text - 文本
     * @returns 条目字节
     */
    private fun textItem(type: String, text: String): ByteArray {
        val data = be32(1) + be32(0) + text.toByteArray(Charsets.UTF_8)
        return box(type, box("data", data))
    }

    /**
     * 构造 Vorbis comment 块内容
     * @param entries - 键值对
     * @returns 块内容
     */
    private fun vorbisBlock(entries: List<Pair<String, String>>): ByteArray {
        val vendor = "legacy".toByteArray(Charsets.UTF_8)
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
     * 构造 FLAC 元数据块头
     * @param type - 块类型
     * @param length - 内容长度
     * @param isLast - 是否为最后一块
     * @returns 块头字节
     */
    private fun flacBlockHeader(type: Int, length: Int, isLast: Boolean): ByteArray {
        val flag = if (isLast) type or 0x80 else type
        return byteArrayOf(
            flag.toByte(),
            (length ushr 16).toByte(),
            (length ushr 8).toByte(),
            length.toByte(),
        )
    }

    /**
     * 构造 MP4 box
     * @param type - box 类型
     * @param body - 内容
     * @returns box 字节
     */
    private fun box(type: String, body: ByteArray): ByteArray {
        return be32(body.size + 8) + type.toByteArray(Charsets.ISO_8859_1) + body
    }

    /**
     * 解析 ID3v2 标签
     * @param bytes - 文件字节
     * @returns 版本、帧列表与音频起始偏移
     */
    private fun parseId3(bytes: ByteArray): Id3Tag {
        require(String(bytes, 0, 3, Charsets.ISO_8859_1) == "ID3") { "缺少 ID3 标签" }
        val version = bytes[3].toInt() and 0xFF
        val size = ((bytes[6].toInt() and 0x7F) shl 21) or
            ((bytes[7].toInt() and 0x7F) shl 14) or
            ((bytes[8].toInt() and 0x7F) shl 7) or
            (bytes[9].toInt() and 0x7F)
        val frames = mutableListOf<Id3Frame>()
        var pos = 10
        while (pos + 10 <= 10 + size) {
            val id = String(bytes, pos, 4, Charsets.ISO_8859_1)
            if (!id.all { it in 'A'..'Z' || it in '0'..'9' }) {
                break
            }
            val length = be32(bytes, pos + 4)
            val payload = bytes.copyOfRange(pos + 10, pos + 10 + length)
            frames += Id3Frame(id, payload)
            pos += 10 + length
        }
        return Id3Tag(version, frames, 10 + size)
    }

    /**
     * 读取文本帧内容
     * @param tag - 解析结果
     * @param id - 帧 id
     * @returns 文本内容
     */
    private fun textOf(tag: Id3Tag, id: String): String? {
        val payload = tag.frames.firstOrNull { it.id == id }?.payload ?: return null
        return decodeId3Text(payload)
    }

    /**
     * 读取 USLT 歌词帧内容
     * @param tag - 解析结果
     * @returns 歌词文本
     */
    private fun usltOf(tag: Id3Tag): String? {
        val payload = tag.frames.firstOrNull { it.id == "USLT" }?.payload ?: return null
        if (payload.size < 8) return null
        var end = 4
        while (end + 1 < payload.size && (payload[end].toInt() != 0 || payload[end + 1].toInt() != 0)) {
            end += 2
        }
        if (end + 1 >= payload.size) return null
        val start = end + 2
        return String(payload, start, payload.size - start, Charsets.UTF_16)
    }

    /**
     * 解码 ID3 文本帧内容
     * @param payload - 帧内容
     * @returns 文本
     */
    private fun decodeId3Text(payload: ByteArray): String {
        val encoding = payload[0].toInt() and 0xFF
        return when (encoding) {
            1 -> String(payload, 3, payload.size - 3, Charsets.UTF_16LE)
            2 -> String(payload, 1, payload.size - 1, Charsets.UTF_16BE)
            else -> String(payload, 1, payload.size - 1, Charsets.ISO_8859_1)
        }
    }

    /**
     * 解析 FLAC 元数据块
     * @param bytes - 文件字节
     * @returns 块列表与音频起始偏移
     */
    private fun parseFlac(bytes: ByteArray): FlacFile {
        require(String(bytes, 0, 4, Charsets.ISO_8859_1) == "fLaC") { "缺少 FLAC 标记" }
        val blocks = mutableListOf<TestBlock>()
        var pos = 4
        while (true) {
            val type = bytes[pos].toInt() and 0x7F
            val isLast = (bytes[pos].toInt() and 0x80) != 0
            val length = ((bytes[pos + 1].toInt() and 0xFF) shl 16) or
                ((bytes[pos + 2].toInt() and 0xFF) shl 8) or
                (bytes[pos + 3].toInt() and 0xFF)
            blocks += TestBlock(type, bytes.copyOfRange(pos + 4, pos + 4 + length))
            pos += 4 + length
            if (isLast) break
        }
        return FlacFile(blocks, pos)
    }

    /**
     * 解析 Vorbis comment 块
     * @param data - 块内容
     * @returns 键值映射
     */
    private fun parseVorbis(data: ByteArray): Map<String, String> {
        val vendorLength = le32(data, 0)
        var pos = 4 + vendorLength
        val count = le32(data, pos)
        pos += 4
        val entries = mutableMapOf<String, String>()
        repeat(count) {
            val length = le32(data, pos)
            pos += 4
            val text = String(data, pos, length, Charsets.UTF_8)
            pos += length
            val separator = text.indexOf('=')
            entries[text.substring(0, separator)] = text.substring(separator + 1)
        }
        return entries
    }

    /**
     * 提取 MP4 ilst 中的文本条目
     * @param bytes - 文件字节
     * @returns 条目类型与文本的映射
     */
    private fun mp4Items(bytes: ByteArray): Map<String, String> {
        val ilst = findBox(bytes, "ilst") ?: return emptyMap()
        val items = mutableMapOf<String, String>()
        var pos = ilst.second + 8
        while (pos + 8 <= ilst.third) {
            val size = be32(bytes, pos)
            val type = String(bytes, pos + 4, 4, Charsets.ISO_8859_1)
            val dataStart = pos + 24
            val dataSize = be32(bytes, pos + 8) - 16
            if (type != "covr" && dataSize > 0) {
                items[type] = String(bytes, dataStart, dataSize, Charsets.UTF_8)
            } else if (type == "covr") {
                items[type] = "cover"
            }
            pos += size
        }
        return items
    }

    /**
     * 统计 MP4 ilst 中某个条目出现的次数
     * @param bytes - 文件字节
     * @param type - 条目类型
     * @returns 出现次数
     */
    private fun countMp4Item(bytes: ByteArray, type: String): Int {
        val ilst = findBox(bytes, "ilst") ?: return 0
        var pos = ilst.second + 8
        var count = 0
        while (pos + 8 <= ilst.third) {
            val size = be32(bytes, pos)
            if (String(bytes, pos + 4, 4, Charsets.ISO_8859_1) == type) {
                count += 1
            }
            pos += size
        }
        return count
    }

    /**
     * 读取第一个样本偏移
     * @param bytes - 文件字节
     * @returns stco 中的第一个偏移量
     */
    private fun firstChunkOffset(bytes: ByteArray): Int {
        val stco = findBox(bytes, "stco") ?: error("缺少 stco")
        return be32(bytes, stco.second + 16)
    }

    /**
     * 在文件字节中递归查找指定类型的 box
     * @param bytes - 文件字节
     * @param type - box 类型
     * @returns 类型、内容起始偏移与结束偏移
     */
    private fun findBox(bytes: ByteArray, type: String): Triple<String, Int, Int>? {
        val containers = setOf("moov", "trak", "mdia", "minf", "stbl", "udta", "meta", "ilst")
        fun walk(start: Int, end: Int): Triple<String, Int, Int>? {
            var pos = start
            while (pos + 8 <= end) {
                val size = be32(bytes, pos)
                val current = String(bytes, pos + 4, 4, Charsets.ISO_8859_1)
                if (size < 8 || pos + size > end) {
                    return null
                }
                if (current == type) {
                    return Triple(current, pos, pos + size)
                }
                if (current in containers) {
                    val childStart = if (current == "meta") pos + 12 else pos + 8
                    val found = walk(childStart, pos + size)
                    if (found != null) {
                        return found
                    }
                }
                pos += size
            }
            return null
        }
        return walk(0, bytes.size)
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
     * 读取大端 32 位整数
     * @param bytes - 字节数组
     * @param offset - 偏移
     * @returns 整数值
     */
    private fun be32(bytes: ByteArray, offset: Int): Int {
        return ((bytes[offset].toInt() and 0xFF) shl 24) or
            ((bytes[offset + 1].toInt() and 0xFF) shl 16) or
            ((bytes[offset + 2].toInt() and 0xFF) shl 8) or
            (bytes[offset + 3].toInt() and 0xFF)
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
     * 读取小端 32 位整数
     * @param bytes - 字节数组
     * @param offset - 偏移
     * @returns 整数值
     */
    private fun le32(bytes: ByteArray, offset: Int): Int {
        return ((bytes[offset + 3].toInt() and 0xFF) shl 24) or
            ((bytes[offset + 2].toInt() and 0xFF) shl 16) or
            ((bytes[offset + 1].toInt() and 0xFF) shl 8) or
            (bytes[offset].toInt() and 0xFF)
    }

    /**
     * 构造同步安全整数
     * @param value - 整数值
     * @returns 4 字节数组
     */
    private fun syncSafe(value: Int): ByteArray {
        return byteArrayOf(
            ((value shr 21) and 0x7F).toByte(),
            ((value shr 14) and 0x7F).toByte(),
            ((value shr 7) and 0x7F).toByte(),
            (value and 0x7F).toByte(),
        )
    }

    /** 解析后的 ID3 标签 */
    private class Id3Tag(val version: Int, val frames: List<Id3Frame>, val audioStart: Int)

    /** 解析后的 ID3 帧 */
    private class Id3Frame(val id: String, val payload: ByteArray)

    /** 解析后的 FLAC 文件 */
    private class FlacFile(val blocks: List<TestBlock>, val audioStart: Int)

    /** 测试用的元数据块 */
    private class TestBlock(val type: Int, val data: ByteArray)
}
