package com.splayer.next.plugins

import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest

/**
 * 本地音频内嵌封面磁盘缓存
 *
 * 正在使用的封面通过访问时间续期，只有超过闲置保留期且总文件数高于软上限时才淘汰旧文件
 * @param cacheRoot - 应用缓存根目录
 * @param clock - 当前时间毫秒值，测试可注入时钟
 */
internal class EmbeddedCoverStore(
    private val cacheRoot: File,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    /**
     * 写入或续期一首歌曲的内嵌封面
     * @param source - 音源地址，用于生成稳定文件名
     * @param picture - 内嵌图片字节
     * @returns 可读取的封面文件绝对路径，无法写入时为 null
     */
    fun write(source: String, picture: ByteArray?): String? {
        if (picture == null || picture.isEmpty()) return null
        val dir = File(cacheRoot, COVER_DIR)
        if (!dir.exists() && !dir.mkdirs()) return null
        val target = File(dir, coverName(source))
        synchronized(this) {
            if (target.isFile && target.length() > 0L) {
                target.setLastModified(clock())
                return target.absolutePath
            }
            var temp: File? = null
            try {
                val created = File.createTempFile(target.nameWithoutExtension, ".tmp", dir)
                temp = created
                FileOutputStream(created).use { stream -> stream.write(picture) }
                if (!created.renameTo(target)) return null
                target.setLastModified(clock())
            } catch (_: Exception) {
                return null
            } finally {
                if (temp?.exists() == true) temp.delete()
            }
            trimStaleCovers(dir)
            return target.absolutePath
        }
    }

    /**
     * 只清理已闲置且超出软上限的旧封面，避免删掉当前批量提取刚返回的文件
     * @param dir - 封面目录
     */
    private fun trimStaleCovers(dir: File) {
        // 专辑封面也缓存在同一目录，只统计并清理本写入器命名的内嵌封面
        val files = dir.listFiles()?.filter { it.isFile && isOwnedCover(it.name) } ?: return
        if (files.size <= MAX_COVER_FILES) return
        val now = clock()
        files
            .filter { now - it.lastModified() >= IDLE_RETENTION_MS }
            .sortedBy { it.lastModified() }
            .take(files.size - MAX_COVER_FILES)
            .forEach { file -> runCatching { file.delete() } }
    }

    /**
     * 判断文件是否由内嵌封面缓存写入
     * @param name - 文件名
     * @returns 是摘要命名的 JPEG 时为 true
     */
    private fun isOwnedCover(name: String): Boolean {
        if (name.length != HASH_LENGTH + 4 || !name.endsWith(".jpg")) return false
        return (0 until HASH_LENGTH).all { index ->
            val code = name[index].code
            code in '0'.code..'9'.code || code in 'a'.code..'f'.code
        }
    }

    /**
     * 根据音源地址生成封面缓存名
     * @param source - 音源地址
     * @returns 固定长度的文件名
     */
    private fun coverName(source: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(source.toByteArray())
        return digest.joinToString("") { byte -> "%02x".format(byte) }.take(HASH_LENGTH) + ".jpg"
    }

    private companion object {
        const val COVER_DIR = "covers"
        const val HASH_LENGTH = 32
        const val MAX_COVER_FILES = 400
        const val IDLE_RETENTION_MS = 30L * 24 * 60 * 60 * 1000
    }
}
