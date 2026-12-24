package com.splayer.next.plugins

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** HTTP 落盘内容类型策略测试 */
class HttpSavePolicyTest {
    @Test
    fun rejectsTextAndStructuredErrorPayloads() {
        assertTrue(shouldRejectSaveContentType("text/plain; charset=utf-8"))
        assertTrue(shouldRejectSaveContentType("text/html"))
        assertTrue(shouldRejectSaveContentType("application/json; charset=utf-8"))
        assertTrue(shouldRejectSaveContentType("application/problem+json"))
        assertTrue(shouldRejectSaveContentType("application/xml"))
        assertTrue(shouldRejectSaveContentType("application/xhtml+xml"))
    }

    @Test
    fun allowsAudioImageAndMissingContentTypes() {
        assertFalse(shouldRejectSaveContentType("audio/mpeg"))
        assertFalse(shouldRejectSaveContentType("audio/flac"))
        assertFalse(shouldRejectSaveContentType("image/jpeg"))
        assertFalse(shouldRejectSaveContentType(null))
        assertFalse(shouldRejectSaveContentType(""))
    }
}
