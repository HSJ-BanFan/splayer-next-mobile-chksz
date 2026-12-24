package com.splayer.next.plugins

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** JSON 元数据字段的安全读取测试 */
class PlaybackMetadataTest {
    @Test
    fun treatsJsonNullAsMissing() {
        val source = JSONObject().put("coverPath", JSONObject.NULL)

        assertNull(source.optNonEmptyString("coverPath"))
    }

    @Test
    fun treatsMissingAndEmptyAsMissing() {
        val source = JSONObject().put("title", "")

        assertNull(source.optNonEmptyString("coverPath"))
        assertNull(source.optNonEmptyString("title"))
    }

    @Test
    fun returnsNonEmptyString() {
        val source = JSONObject().put("coverPath", "/cache/covers/track.jpg")

        assertEquals("/cache/covers/track.jpg", source.optNonEmptyString("coverPath"))
    }
}
