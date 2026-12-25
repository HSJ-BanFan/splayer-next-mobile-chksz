package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 原生追加曲目 delta 存储的单调版本、容量淘汰、幂等确认与清空测试
 */
class NativeQueueDeltaStoreTest {
    private fun delta(trackId: String, mediaId: String = "occ:nh-1:$trackId"): NativeAppendedTrackDelta =
        NativeAppendedTrackDelta(
            mediaId = mediaId,
            itemKey = "netease||0|||$trackId",
            trackId = trackId,
            queueIndex = 10,
            track = NativeHeartTrack(
                id = trackId,
                title = "Track $trackId",
                artists = listOf(NativeHeartArtist(id = "1", name = "Artist")),
                album = NativeHeartAlbum(id = "2", name = "Album", coverUrl = null),
                durationMs = 200_000L,
                coverUrl = null,
                moreRcmd = true,
                algorithm = "Alg_$trackId",
            ),
            moreRcmd = true,
            algorithm = "Alg_$trackId",
        )

    @Test
    fun assignsMonotonicRevisionsAndAcksIdempotently() {
        val store = NativeQueueDeltaStore(maxEntries = 8)
        assertEquals(0L, store.revision())
        assertEquals(0, store.pendingCount())

        val assigned = store.appendAll(listOf(delta("2001"), delta("2002"), delta("2003")))
        assertEquals(listOf(1L, 2L, 3L), assigned.map { it.revision })
        assertEquals(3L, store.revision())
        assertEquals(3, store.snapshot().tracks.size)
        assertEquals(listOf("2001", "2002", "2003"), store.snapshot().tracks.map { it.trackId })

        // 部分确认：移除 revision <= 2，保留第 3 条
        assertEquals(2, store.ack(revision = 2L))
        assertEquals(listOf("2003"), store.snapshot().tracks.map { it.trackId })
        assertEquals(3L, store.revision())

        // 重复确认幂等
        assertEquals(0, store.ack(revision = 2L))
        assertEquals(1, store.ack(revision = 3L))
        assertEquals(0, store.ack(revision = 3L))
        assertTrue(store.snapshot().tracks.isEmpty())
        assertEquals(3L, store.revision())

        // 新追加继续单调递增
        val next = store.appendAll(listOf(delta("2004")))
        assertEquals(4L, next.single().revision)
        assertEquals(4L, store.snapshot().revision)
    }

    @Test
    fun supportsMediaIdAckAndBoundedEvictionWithoutRevisionRollback() {
        val store = NativeQueueDeltaStore(maxEntries = 3)
        store.appendAll((1..5).map { delta("${2000 + it}") })
        assertEquals(5L, store.revision())
        assertEquals(listOf("2003", "2004", "2005"), store.snapshot().tracks.map { it.trackId })

        assertEquals(1, store.ack(revision = 0L, mediaIds = listOf("occ:nh-1:2004")))
        assertEquals(listOf("2003", "2005"), store.snapshot().tracks.map { it.trackId })
        assertEquals(0, store.ack(revision = -1L))

        store.clear()
        assertEquals(0, store.pendingCount())
        assertEquals(5L, store.revision())
        val afterClear = store.appendAll(listOf(delta("2006")))
        assertEquals(6L, afterClear.single().revision)
    }

    @Test
    fun serializesBridgeJsonWithIdentityAndTrackMetadata() {
        val store = NativeQueueDeltaStore()
        val stored = store.appendAll(listOf(delta("2001", mediaId = "occ:nh-abc-1:3"))).single()
        val json = stored.toBridgeJson()
        assertEquals(1L, json.getLong("revision"))
        assertEquals("occ:nh-abc-1:3", json.getString("mediaId"))
        assertEquals("netease||0|||2001", json.getString("itemKey"))
        assertEquals("2001", json.getString("trackId"))
        assertEquals(10, json.getInt("queueIndex"))
        assertEquals(true, json.getBoolean("moreRcmd"))
        assertEquals("Alg_2001", json.getString("algorithm"))
        val track = json.getJSONObject("track")
        assertEquals("2001", track.getString("id"))
        assertEquals("netease", track.getString("source"))
        assertEquals(true, track.getBoolean("moreRcmd"))
        assertEquals("Alg_2001", track.getString("algorithm"))
        assertEquals("Artist", track.getJSONArray("artists").getJSONObject(0).getString("name"))
    }
}
