package com.splayer.next.plugins

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** 心动模式「更多推荐」主接口路径 */
internal const val HEART_MORE_RCMD_URI = "/api/homepage/more/rcmd/song"

/** 心动模式智能播放列表回退接口路径 */
internal const val HEART_INTELLIGENCE_URI = "/api/playmode/intelligence/list"

/** 心动模式「更多推荐」固定来源参数 */
internal const val HEART_MORE_RCMD_SOURCE = "curlist_more_rcmd"

/** 心动模式推荐曲目的歌手 */
internal data class NativeHeartArtist(
    val id: String,
    val name: String,
)

/** 心动模式推荐曲目的专辑 */
internal data class NativeHeartAlbum(
    val id: String,
    val name: String,
    val coverUrl: String?,
)

/**
 * 原生后台解析出的心动模式推荐曲目
 * @param id - 网易云曲目 ID
 * @param title - 曲目标题
 * @param artists - 歌手列表
 * @param album - 专辑信息
 * @param durationMs - 曲目时长（毫秒）
 * @param coverUrl - 300px 缩略封面地址
 * @param fee - 付费标记，未知为 null
 * @param recommended - 是否 AI 推荐（智能播放列表回退接口语义）
 * @param algorithm - 推荐算法标记
 * @param moreRcmd - 是否为「更多推荐」续推曲目
 */
internal data class NativeHeartTrack(
    val id: String,
    val title: String,
    val artists: List<NativeHeartArtist>,
    val album: NativeHeartAlbum?,
    val durationMs: Long,
    val coverUrl: String?,
    val fee: Int? = null,
    val recommended: Boolean? = null,
    val algorithm: String? = null,
    val moreRcmd: Boolean = false,
) {
    /**
     * 生成与渲染层 `trackIdentity` 一致的曲目身份键
     * @returns 规范曲目身份键
     */
    fun itemKey(): String = "netease||0|||$id"

    /**
     * 建立用于后台 eapi 解析与原生队列追加的元数据存根
     * @param mediaId - 本次原生追加分配的唯一播放身份
     * @param queueIndex - 追加后的队列下标
     * @returns 原生曲目存根
     */
    fun toStub(mediaId: String, queueIndex: Int): NativeTrackStub = NativeTrackStub(
        mediaId = mediaId,
        itemKey = itemKey(),
        trackId = id,
        platform = "netease",
        title = title,
        artist = artists.joinToString(" / ") { it.name },
        album = album?.name.orEmpty(),
        durationMs = durationMs,
        coverUrl = coverUrl,
        localUrl = null,
        queueIndex = queueIndex,
        source = "netease",
    )

    /**
     * 转换为渲染层可直接落进 Pinia 队列的轻量 Track JSON
     * @returns Track 字段对象
     */
    fun toTrackJson(): JSONObject {
        val json = JSONObject()
        json.put("id", id)
        json.put("source", "netease")
        json.put("title", title)
        val artistArray = JSONArray()
        for (artist in artists) {
            val item = JSONObject()
            if (artist.id.isNotBlank()) item.put("id", artist.id)
            item.put("name", artist.name)
            artistArray.put(item)
        }
        json.put("artists", artistArray)
        val currentAlbum = album
        if (currentAlbum != null) {
            val albumJson = JSONObject()
            if (currentAlbum.id.isNotBlank()) albumJson.put("id", currentAlbum.id)
            albumJson.put("name", currentAlbum.name)
            currentAlbum.coverUrl?.let { albumJson.put("cover", it) }
            json.put("album", albumJson)
        } else if (coverUrl != null) {
            json.put("cover", coverUrl)
        }
        json.put("duration", durationMs)
        fee?.let { json.put("fee", it) }
        if (moreRcmd) json.put("moreRcmd", true)
        recommended?.let { json.put("recommended", it) }
        algorithm?.takeIf { it.isNotBlank() }?.let { json.put("algorithm", it) }
        return json
    }

    companion object {
        /**
         * 从网易云 song 对象解析推荐曲目，非数字 ID 或缺少标题时返回 null
         * @param raw - 网易云歌曲 JSON 对象
         * @returns 推荐曲目，字段不合法时为 null
         */
        fun fromNeteaseJson(raw: JSONObject?): NativeHeartTrack? {
            if (raw == null) return null
            val id = raw.opt("id")?.toString()?.trim().orEmpty()
            if (id.isEmpty() || !id.all { it.isDigit() }) return null
            val title = raw.optString("name", "").trim().ifEmpty { raw.optString("title", "").trim() }
            if (title.isEmpty()) return null
            val artistArray = raw.optJSONArray("ar") ?: raw.optJSONArray("artists")
            val artists = ArrayList<NativeHeartArtist>()
            if (artistArray != null) {
                for (index in 0 until artistArray.length()) {
                    val item = artistArray.optJSONObject(index) ?: continue
                    val name = item.optString("name", "").trim()
                    if (name.isEmpty()) continue
                    val artistId = item.opt("id")?.toString()?.trim().orEmpty()
                    artists.add(NativeHeartArtist(id = artistId, name = name))
                }
            }
            val albumJson = raw.optJSONObject("al") ?: raw.optJSONObject("album")
            val rawCover = albumJson?.optString("picUrl", "").orEmpty().trim()
            val coverUrl = withPicSize300(rawCover)
            val album = albumJson?.let {
                NativeHeartAlbum(
                    id = it.opt("id")?.toString()?.trim().orEmpty(),
                    name = it.optString("name", "").trim(),
                    coverUrl = coverUrl,
                )
            }
            val durationMs = when {
                raw.has("dt") && !raw.isNull("dt") -> raw.optLong("dt", 0L)
                raw.has("duration") && !raw.isNull("duration") -> raw.optLong("duration", 0L)
                else -> 0L
            }.coerceAtLeast(0L)
            val fee = if (raw.has("fee") && !raw.isNull("fee")) raw.optInt("fee") else null
            return NativeHeartTrack(
                id = id,
                title = title,
                artists = artists,
                album = album,
                durationMs = durationMs,
                coverUrl = coverUrl,
                fee = fee,
            )
        }

        private fun withPicSize300(url: String): String? {
            if (url.isEmpty()) return null
            if (url.contains("?param=")) return url
            return "$url?param=300y300"
        }
    }
}

/** 心动模式推荐接口的严格解析结果 */
internal sealed interface HeartRcmdResult {
    /**
     * 拿到非空推荐曲目
     * @param tracks - 推荐曲目列表，保持接口返回顺序
     */
    data class Tracks(val tracks: List<NativeHeartTrack>) : HeartRcmdResult

    /** 接口成功但推荐结果为空 */
    data object Empty : HeartRcmdResult

    /**
     * 接口失败的分类结果
     * @param reason - 结构化原因标记
     * @param retryable - 是否属于可退避重试的瞬时错误
     * @param statusCode - HTTP 或业务状态码，未知时为 null
     */
    data class Failure(
        val reason: String,
        val retryable: Boolean,
        val statusCode: Int? = null,
    ) : HeartRcmdResult
}

/**
 * 网易云心动模式推荐接口客户端
 *
 * 主接口拉取「更多推荐」并携带 algMap 算法标记，失败或空结果时由调用方回退智能播放列表
 */
internal class NeteaseHeartModeApi(
    private val client: NeteaseWeapiClient,
) {
    /**
     * 调用「更多推荐」主接口
     * @param songIds - 当前队列中的网易云曲目 ID，保持队列顺序
     * @param currentSongId - 当前播放曲目 ID
     * @returns 严格解析后的推荐结果
     */
    fun fetchMoreRcmd(songIds: List<String>, currentSongId: String): HeartRcmdResult {
        val payload = JSONObject().apply {
            put("songIds", JSONArray(songIds))
            put("currentPlaySongId", currentSongId)
            put("source", HEART_MORE_RCMD_SOURCE)
        }
        return when (val result = client.postWeapi(HEART_MORE_RCMD_URI, payload)) {
            is NeteaseWeapiResult.Success -> parseMoreRcmd(result.body)
            else -> toFailure(result)
        }
    }

    /**
     * 调用智能播放列表回退接口
     * @param songId - 当前播放曲目 ID
     * @param type - 推荐类型（fromPlayOne / fromPlayAll）
     * @param playlistId - 渲染层同步的喜欢歌单 ID
     * @param startMusicId - 起始曲目 ID
     * @param count - 推荐批次数量
     * @returns 严格解析后的推荐结果
     */
    fun fetchIntelligenceList(
        songId: String,
        type: String,
        playlistId: String,
        startMusicId: String,
        count: Int,
    ): HeartRcmdResult {
        if (playlistId.isBlank()) return HeartRcmdResult.Empty
        val payload = JSONObject().apply {
            put("songId", songId)
            put("type", type.ifBlank { "fromPlayOne" })
            put("playlistId", playlistId)
            put("startMusicId", startMusicId.ifBlank { songId })
            put("count", count.coerceIn(1, 200))
        }
        return when (val result = client.postWeapi(HEART_INTELLIGENCE_URI, payload)) {
            is NeteaseWeapiResult.Success -> parseIntelligenceList(result.body)
            else -> toFailure(result)
        }
    }

    /**
     * 解析「更多推荐」响应，保留 moreRcmd 与 algMap / alg 算法语义
     * @param body - 成功业务响应 JSON
     * @returns 推荐曲目、空结果或结构错误
     */
    internal fun parseMoreRcmd(body: JSONObject): HeartRcmdResult {
        val data = body.optJSONObject("data") ?: return HeartRcmdResult.Empty
        val songList = data.optJSONArray("songList") ?: return HeartRcmdResult.Empty
        if (songList.length() == 0) return HeartRcmdResult.Empty
        val algMap = data.optJSONObject("algMap")
        val tracks = ArrayList<NativeHeartTrack>(songList.length())
        for (index in 0 until songList.length()) {
            val raw = songList.optJSONObject(index) ?: continue
            val track = NativeHeartTrack.fromNeteaseJson(raw) ?: continue
            val alg = algMap?.optString(track.id, "")?.takeIf { it.isNotBlank() }
                ?: raw.optString("alg", "").takeIf { it.isNotBlank() }
            tracks.add(track.copy(moreRcmd = true, algorithm = alg, recommended = null))
        }
        return if (tracks.isEmpty()) HeartRcmdResult.Empty else HeartRcmdResult.Tracks(tracks)
    }

    /**
     * 解析智能播放列表响应，保留 recommended 与 algorithm 语义
     * @param body - 成功业务响应 JSON
     * @returns 推荐曲目、空结果或结构错误
     */
    internal fun parseIntelligenceList(body: JSONObject): HeartRcmdResult {
        val items = body.optJSONArray("data") ?: return HeartRcmdResult.Empty
        if (items.length() == 0) return HeartRcmdResult.Empty
        val tracks = ArrayList<NativeHeartTrack>(items.length())
        for (index in 0 until items.length()) {
            val item = items.optJSONObject(index) ?: continue
            val songInfo = item.optJSONObject("songInfo") ?: continue
            val track = NativeHeartTrack.fromNeteaseJson(songInfo) ?: continue
            val recommended = item.optBoolean("recommended", false)
            val alg = item.optString("alg", "").takeIf { it.isNotBlank() }
            tracks.add(
                track.copy(
                    recommended = recommended,
                    algorithm = alg,
                    moreRcmd = false,
                ),
            )
        }
        return if (tracks.isEmpty()) HeartRcmdResult.Empty else HeartRcmdResult.Tracks(tracks)
    }

    private fun toFailure(result: NeteaseWeapiResult): HeartRcmdResult.Failure = when (result) {
        is NeteaseWeapiResult.Success -> HeartRcmdResult.Failure("unexpected_success", false)
        is NeteaseWeapiResult.NotLoggedIn ->
            HeartRcmdResult.Failure("not_logged_in_${result.code}", false, result.code)
        is NeteaseWeapiResult.RateLimited ->
            HeartRcmdResult.Failure("rate_limited_${result.code}", true, result.httpStatus ?: result.code)
        is NeteaseWeapiResult.TransientError ->
            HeartRcmdResult.Failure("transient:${result.message}", true, result.httpStatus)
        is NeteaseWeapiResult.InvalidResponse ->
            HeartRcmdResult.Failure("invalid:${result.reason}", false, result.httpStatus)
    }

    companion object {
        /**
         * 基于进程级共享 CookieJar 创建心动模式接口客户端
         * @param context - 任意 Android Context
         * @returns 心动模式接口客户端
         */
        fun forContext(context: Context): NeteaseHeartModeApi =
            NeteaseHeartModeApi(NeteaseWeapiClient.forContext(context))
    }
}
