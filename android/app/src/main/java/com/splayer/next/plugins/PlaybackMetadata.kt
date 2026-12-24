package com.splayer.next.plugins

import org.json.JSONObject

/**
 * 读取非空字符串，避免 JSONObject.NULL 被 optString 转成字面量 "null"
 * @param key - 字段名
 * @returns 缺失、JSON null 或空串时为 null，否则返回原值
 */
internal fun JSONObject.optNonEmptyString(key: String): String? {
    if (isNull(key)) return null
    return optString(key, "").takeIf { it.isNotEmpty() }
}
