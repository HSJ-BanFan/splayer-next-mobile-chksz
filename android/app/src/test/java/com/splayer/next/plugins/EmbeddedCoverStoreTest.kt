package com.splayer.next.plugins

import java.io.File
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** 内嵌封面磁盘缓存的批量写入与闲置淘汰 */
class EmbeddedCoverStoreTest {
    @get:Rule
    val folder = TemporaryFolder()

    /**
     * 大批量写入时不得删除本批已返回的封面
     */
    @Test
    fun keepsEveryFreshCoverBeyondSoftLimit() {
        var now = 1_700_000_000_000L
        val store = EmbeddedCoverStore(folder.root, clock = { now })
        val paths = mutableListOf<String>()
        for (index in 0 until 600) {
            now += 1L
            val path = store.write("song-$index.flac", byteArrayOf(index.toByte(), 1, 2))
            assertNotNull(path)
            paths += path!!
        }
        paths.forEachIndexed { index, path ->
            val file = File(path)
            assertTrue("fresh cover $index should remain", file.isFile)
            assertArrayEquals(byteArrayOf(index.toByte(), 1, 2), file.readBytes())
        }
    }

    /**
     * 超上限且存在闲置文件时只淘汰超过保留期的旧文件
     */
    @Test
    fun evictsOnlyIdleCoversAboveSoftLimit() {
        var now = 1_700_000_000_000L
        val store = EmbeddedCoverStore(folder.root, clock = { now })
        val idle = (0 until 500).map {
            now += 1_000L
            store.write("idle-$it.flac", byteArrayOf(1))!!
        }
        now += 31L * 24 * 60 * 60 * 1000
        val fresh = (0 until 10).map {
            now += 1_000L
            store.write("fresh-$it.flac", byteArrayOf(2))!!
        }
        val remaining = File(folder.root, "covers").listFiles()!!.map { it.absolutePath }.toSet()
        assertEquals(400, remaining.size)
        fresh.forEach { assertTrue(it in remaining) }
        assertEquals(110, idle.count { it !in remaining })
        assertFalse(File(idle.first()).exists())
    }

    /**
     * 再次读取同一首歌曲会续期封面，使其不被当作闲置缓存删除
     */
    @Test
    fun touchRenewsExistingCover() {
        var now = 1_700_000_000_000L
        val store = EmbeddedCoverStore(folder.root, clock = { now })
        val first = store.write("song.flac", byteArrayOf(7))!!
        now += 40L * 24 * 60 * 60 * 1000
        assertEquals(first, store.write("song.flac", byteArrayOf(9)))
        for (index in 0 until 500) {
            now += 1L
            store.write("other-$index.flac", byteArrayOf(3))
        }
        assertTrue(File(first).isFile)
        assertArrayEquals(byteArrayOf(7), File(first).readBytes())
    }

    /**
     * 没有内嵌图片时返回空且不创建封面文件
     */
    @Test
    fun ignoresMissingPicture() {
        val store = EmbeddedCoverStore(folder.root)
        assertNull(store.write("empty.flac", null))
        assertNull(store.write("empty.flac", ByteArray(0)))
        assertFalse(File(folder.root, "covers").exists())
    }

    /**
     * 同目录的专辑封面与其他文件不参与内嵌封面淘汰
     */
    @Test
    fun keepsAlbumCoversAndForeignFiles() {
        var now = 1_700_000_000_000L
        val dir = File(folder.root, "covers").apply { mkdirs() }
        val albumCover = File(dir, "album-42.jpg").apply {
            writeBytes(byteArrayOf(9))
            setLastModified(now - 90L * 24 * 60 * 60 * 1000)
        }
        val foreign = File(dir, "custom-cover.jpg").apply { writeBytes(byteArrayOf(8)) }
        val store = EmbeddedCoverStore(folder.root, clock = { now })
        repeat(500) { index ->
            now += 1L
            assertNotNull(store.write("idle-$index.flac", byteArrayOf(1)))
        }
        now += 31L * 24 * 60 * 60 * 1000
        val fresh = store.write("fresh.flac", byteArrayOf(2))!!

        assertTrue(albumCover.isFile)
        assertTrue(foreign.isFile)
        assertTrue(File(fresh).isFile)
        assertEquals(
            400,
            dir.listFiles()!!.count { it.isFile && isOwnedCoverName(it.name) },
        )
    }

    /**
     * 判断测试目录中的摘要命名封面
     * @param name - 文件名
     * @returns 32 位小写十六进制摘要 JPEG 时为 true
     */
    private fun isOwnedCoverName(name: String): Boolean =
        name.length == 36 &&
            name.endsWith(".jpg") &&
            name.dropLast(4).all { it in '0'..'9' || it in 'a'..'f' }
}
