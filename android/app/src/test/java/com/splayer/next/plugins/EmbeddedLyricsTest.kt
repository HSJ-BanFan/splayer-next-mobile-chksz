package com.splayer.next.plugins

import java.io.ByteArrayOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * 内嵌歌词回读单测
 *
 * 用真实写入产物与不同 ID3 编码的帧覆盖描述符终止符、BOM 与多行正文
 */
class EmbeddedLyricsTest {
    @get:Rule
    val folder = TemporaryFolder()

    /** 带中文、换行与emoji的多行歌词 */
    private val multilineLyrics = "[00:00.00]第一行\n[00:03.21]第二行 🎵"

    /**
     * 标签写入器写出的 MP3 歌词可以由播放侧原样回读
     */
    @Test
    fun readsLyricsWrittenByTagWriter() {
        val file = folder.newFile("written.mp3")
        file.writeBytes(audioPayload())

        val result = AudioTagWriter.write(file, TagFields(lyrics = multilineLyrics))

        assertTrue(result.message, result.ok)
        assertEquals(multilineLyrics, EmbeddedLyrics.extract(file))
    }

    /**
     * UTF-16 描述符后的正文按终止符边界解码，描述符自身的 BOM 不参与正文
     */
    @Test
    fun readsUtf16LyricsAfterDescriptor() {
        val payload = usltPayload(
            encoding = 1,
            descriptor = utf16WithBom("描述", littleEndian = true),
            text = utf16WithBom(multilineLyrics, littleEndian = false),
        )

        assertEquals(multilineLyrics, EmbeddedLyrics.extract(writeId3File(payload)))
    }

    /**
     * UTF-16 空描述符后的正文从自身 BOM 开始解码，不把终止符当作 UTF-16 字符
     */
    @Test
    fun readsUtf16LyricsWithEmptyDescriptor() {
        val payload = usltPayload(
            encoding = 1,
            descriptor = byteArrayOf(),
            text = utf16WithBom(multilineLyrics, littleEndian = true),
        )

        assertEquals(multilineLyrics, EmbeddedLyrics.extract(writeId3File(payload)))
    }

    /**
     * 大端 UTF-16 正文与描述符仍按各自字符串边界解码
     */
    @Test
    fun readsUtf16BeLyricsAfterDescriptor() {
        val payload = usltPayload(
            encoding = 2,
            descriptor = "desc".toByteArray(Charsets.UTF_16BE),
            text = multilineLyrics.toByteArray(Charsets.UTF_16BE),
        )

        assertEquals(multilineLyrics, EmbeddedLyrics.extract(writeId3File(payload)))
    }

    /**
     * ISO-8859-1 歌词保留描述符后的全部对话与换行
     */
    @Test
    fun readsLatin1LyricsAfterDescriptor() {
        val lyrics = "[00:00.00]café\n[00:03.21]déjà vu"
        val payload = usltPayload(
            encoding = 0,
            descriptor = "paroles".toByteArray(Charsets.ISO_8859_1),
            text = lyrics.toByteArray(Charsets.ISO_8859_1),
        )

        assertEquals(lyrics, EmbeddedLyrics.extract(writeId3File(payload)))
    }

    /**
     * UTF-8 歌词不被描述符或正文中的换行截断
     */
    @Test
    fun readsUtf8LyricsAfterDescriptor() {
        val payload = usltPayload(
            encoding = 3,
            descriptor = "歌词说明".toByteArray(Charsets.UTF_8),
            text = multilineLyrics.toByteArray(Charsets.UTF_8),
        )

        assertEquals(multilineLyrics, EmbeddedLyrics.extract(writeId3File(payload)))
    }

    /**
     * 构造 USLT 载荷
     * @param encoding - ID3 文本编码
     * @param descriptor - 内容描述符字节
     * @param text - 正文编码字节
     * @returns 帧载荷
     */
    private fun usltPayload(encoding: Int, descriptor: ByteArray, text: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(encoding)
        out.write("und".toByteArray(Charsets.ISO_8859_1))
        out.write(descriptor)
        out.write(if (encoding == 1 || encoding == 2) byteArrayOf(0, 0) else byteArrayOf(0))
        out.write(text)
        return out.toByteArray()
    }

    /**
     * 构造带 UTF-16 BOM 的字符串字节
     * @param text - 文本
     * @param littleEndian - 是否使用小端
     * @returns BOM 与编码字节
     */
    private fun utf16WithBom(text: String, littleEndian: Boolean): ByteArray {
        val bom = if (littleEndian) byteArrayOf(0xFF.toByte(), 0xFE.toByte()) else byteArrayOf(0xFE.toByte(), 0xFF.toByte())
        val charset = if (littleEndian) Charsets.UTF_16LE else Charsets.UTF_16BE
        return bom + text.toByteArray(charset)
    }

    /**
     * 构造仅含一个 USLT 帧的 ID3v2.3 MP3
     * @param payload - USLT 载荷
     * @returns 含该标签的临时 MP3 文件
     */
    private fun writeId3File(payload: ByteArray): java.io.File {
        val out = ByteArrayOutputStream()
        out.write("ID3".toByteArray(Charsets.ISO_8859_1))
        out.write(byteArrayOf(3, 0, 0))
        out.write(syncSafe(10 + payload.size))
        out.write("USLT".toByteArray(Charsets.ISO_8859_1))
        out.write(be32(payload.size))
        out.write(byteArrayOf(0, 0))
        out.write(payload)
        out.write(audioPayload())
        val file = folder.newFile()
        file.writeBytes(out.toByteArray())
        return file
    }

    /**
     * 构造最小 MP3 音频负载
     * @returns 带帧同步头的音频字节
     */
    private fun audioPayload(): ByteArray =
        byteArrayOf(0xFF.toByte(), 0xFB.toByte(), 0x90.toByte(), 0x64.toByte()) + ByteArray(128)

    /**
     * 构造大端 32 位整数
     * @param value - 整数值
     * @returns 四字节数组
     */
    private fun be32(value: Int): ByteArray =
        byteArrayOf((value ushr 24).toByte(), (value ushr 16).toByte(), (value ushr 8).toByte(), value.toByte())

    /**
     * 构造 ID3 同步安全整数
     * @param value - 整数值
     * @returns 四字节数组
     */
    private fun syncSafe(value: Int): ByteArray =
        byteArrayOf(((value shr 21) and 0x7F).toByte(), ((value shr 14) and 0x7F).toByte(), ((value shr 7) and 0x7F).toByte(), (value and 0x7F).toByte())
}
