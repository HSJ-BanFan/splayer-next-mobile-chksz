package com.splayer.next.plugins

import android.content.Context
import java.io.File

/**
 * 原生侧可读取文件范围策略
 *
 * 渲染层可传入本地路径读取歌词或播放缓存，这里把范围限制在应用私有目录内，
 * 防止借 `file://` 路径读取任意文件
 */
object AppFilePolicy {
    /**
     * 允许访问的应用私有目录
     * @param context - 应用上下文
     * @returns 文件目录、缓存目录及其外部目录
     */
    fun roots(context: Context): List<File> =
        listOfNotNull(
            context.filesDir,
            context.cacheDir,
            context.getExternalFilesDir(null),
            context.externalCacheDir,
        )

    /**
     * 解析路径并校验其位于允许目录内
     * @param raw - 原始文件路径
     * @param roots - 允许访问的根目录列表
     * @returns 规范化后的文件，越界或非法时为 null
     */
    fun resolveInside(raw: String?, roots: List<File>): File? {
        if (raw.isNullOrBlank()) return null
        val candidate = try {
            File(raw).canonicalFile
        } catch (error: Exception) {
            return null
        }
        val allowed = roots.any { root ->
            val base = try {
                root.canonicalFile
            } catch (error: Exception) {
                return@any false
            }
            candidate.path == base.path || candidate.path.startsWith(base.path + File.separator)
        }
        return candidate.takeIf { allowed }
    }
}
