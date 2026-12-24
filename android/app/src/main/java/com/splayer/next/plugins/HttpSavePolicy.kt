package com.splayer.next.plugins

/**
 * 判断响应类型是否属于不应落盘为媒体文件的文本或结构化错误页
 * @param contentType - 原始 Content-Type
 * @returns 应拒绝落盘时为 true
 */
internal fun shouldRejectSaveContentType(contentType: String?): Boolean {
    val normalized = contentType?.substringBefore(';')?.trim()?.lowercase() ?: return false
    return normalized.startsWith("text/") ||
        normalized.contains("json") ||
        normalized.contains("xml") ||
        normalized.contains("html")
}
