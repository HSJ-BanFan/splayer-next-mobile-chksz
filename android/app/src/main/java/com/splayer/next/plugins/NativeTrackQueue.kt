package com.splayer.next.plugins

import org.json.JSONArray
import org.json.JSONObject

/** 原生元数据队列快照的最大曲目数，防止大歌单占满桥接与服务内存 */
internal const val MAX_NATIVE_QUEUE_STUBS = 200

/**
 * 原生元数据队列中的单曲存根
 *
 * 只保存曲目身份、展示元数据与可选的本机稳定 URI，不保存会过期的在线音频直链
 * @param mediaId - 与渲染层 `playbackOccurrence` 一致的唯一媒体项标识
 * @param itemKey - 歌词归属键（规范曲目身份或根曲目 token）
 * @param trackId - 曲目业务 ID
 * @param platform - 所属在线或本地平台（netease / qqmusic / kugou / kuwo / migu / local / streaming / plugin）
 * @param title - 曲目标题
 * @param artist - 艺术家展示串
 * @param album - 专辑名
 * @param durationMs - 曲目时长（毫秒）
 * @param coverUrl - 原生可读封面地址，缺省为 null
 * @param localUrl - 已知的本机稳定 URI（仅接受 file://、content:// 或本机 Capacitor 代理地址），无本机文件为 null
 * @param queueIndex - 在渲染层主队列中的准确下标
 * @param source - 曲目来源标识，与通知栏元数据 EXTRA_SOURCE 一致
 */
internal data class NativeTrackStub(
    val mediaId: String,
    val itemKey: String,
    val trackId: String,
    val platform: String,
    val title: String,
    val artist: String,
    val album: String,
    val durationMs: Long,
    val coverUrl: String?,
    val localUrl: String?,
    val queueIndex: Int,
    val source: String,
) {
    companion object {
        /**
         * 从桥接 JSON 对象解析曲目存根
         *
         * 强制校检 `localUrl`：仅当其满足 [isLocalMediaUri] 时才保留，防止带时效的公网直链混入本机直通路径
         * @param raw - 渲染层传入的存根对象
         * @returns 合法存根，缺少 `mediaId` 时返回 null
         */
        fun fromJson(raw: JSONObject?): NativeTrackStub? {
            if (raw == null) return null
            val mediaId = raw.optString("mediaId", "").trim()
            if (mediaId.isEmpty()) return null
            val trackId = raw.optString("trackId", "").trim()
            val itemKey = raw.optString("itemKey", "").trim().ifEmpty { mediaId }
            val source = raw.optString("source", "").trim()
            val platform = raw.optString("platform", "").trim().ifEmpty { source }
            val rawLocal = raw.optString("localUrl", "").trim().takeIf { it.isNotEmpty() }
            val safeLocalUrl = rawLocal?.takeIf { isLocalMediaUri(it) }
            val rawCover = raw.optString("coverUrl", "").trim().takeIf {
                it.isNotEmpty() && !it.equals("null", ignoreCase = true)
            }
            val durationMs = raw.optDouble("duration", 0.0).let { value ->
                if (value.isFinite() && value > 0.0) value.toLong() else 0L
            }
            return NativeTrackStub(
                mediaId = mediaId,
                itemKey = itemKey,
                trackId = trackId,
                platform = platform,
                title = raw.optString("title", ""),
                artist = raw.optString("artist", ""),
                album = raw.optString("album", ""),
                durationMs = durationMs,
                coverUrl = rawCover,
                localUrl = safeLocalUrl,
                queueIndex = raw.optInt("queueIndex", -1),
                source = source.ifEmpty { platform },
            )
        }
    }
}

/**
 * 渲染层推送到原生的队列元数据快照（按实际播放顺序排列）
 * @param stubs - 从当前曲目起步按播放顺序排列的存根列表，最多 [MAX_NATIVE_QUEUE_STUBS] 条
 * @param currentMediaId - 推送时当前曲目的 mediaId
 * @param currentIndex - 推送时当前曲目在渲染层队列中的下标
 * @param playMode - 当前播放模式标识（list / one / off / shuffle / heart / fm）
 * @param loopWindow - 存根列表是否覆盖完整一轮队列并允许绕回队首
 * @param generation - 渲染层单调递增的快照代次
 */
internal data class NativeQueueSnapshot(
    val stubs: List<NativeTrackStub> = emptyList(),
    val currentMediaId: String = "",
    val currentIndex: Int = -1,
    val playMode: String = "",
    val loopWindow: Boolean = false,
    val generation: Long = 0L,
) {
    companion object {
        /** 空快照常量 */
        val EMPTY = NativeQueueSnapshot()

        /**
         * 从桥接 JSON 参数解析队列快照，自动截断到 [MAX_NATIVE_QUEUE_STUBS] 条
         * @param raw - 渲染层传入的快照对象
         * @returns 解析后的不可变快照
         */
        fun fromJson(raw: JSONObject?): NativeQueueSnapshot {
            if (raw == null) return EMPTY
            val array = raw.optJSONArray("stubs") ?: JSONArray()
            val limit = minOf(array.length(), MAX_NATIVE_QUEUE_STUBS)
            val stubs = ArrayList<NativeTrackStub>(limit)
            for (index in 0 until limit) {
                val stub = NativeTrackStub.fromJson(array.optJSONObject(index)) ?: continue
                stubs.add(stub)
            }
            return NativeQueueSnapshot(
                stubs = stubs,
                currentMediaId = raw.optString("currentMediaId", "").trim(),
                currentIndex = raw.optInt("currentIndex", -1),
                playMode = raw.optString("playMode", "").trim(),
                loopWindow = raw.optBoolean("loopWindow", false),
                generation = raw.optLong("generation", 0L).coerceAtLeast(0L),
            )
        }
    }
}

/**
 * 线程安全的原生元数据队列持有者
 *
 * 维护最新一份不可变 [NativeQueueSnapshot] 与单调递增的内部代次（供后台 JIT 异步回写丢弃过期结果）
 */
internal class NativeTrackQueue {
    private val lock = Any()

    @Volatile
    private var currentSnapshot: NativeQueueSnapshot = NativeQueueSnapshot.EMPTY

    @Volatile
    private var internalGeneration: Long = 0L

    /** 读取当前快照 */
    fun snapshot(): NativeQueueSnapshot = currentSnapshot

    /** 读取单调递增的内部代次，每次更新或清空都会递增 */
    fun generation(): Long = internalGeneration

    /**
     * 更新队列快照；渲染层下发的过期代次会被忽略
     * @param next - 新快照
     * @returns 是否采纳了新快照
     */
    fun update(next: NativeQueueSnapshot): Boolean = synchronized(lock) {
        if (next.generation > 0L && next.generation < currentSnapshot.generation) {
            return@synchronized false
        }
        val capped = if (next.stubs.size > MAX_NATIVE_QUEUE_STUBS) {
            next.copy(stubs = next.stubs.take(MAX_NATIVE_QUEUE_STUBS))
        } else {
            next
        }
        currentSnapshot = capped
        internalGeneration += 1L
        true
    }

    /** 清空队列快照并推进内部代次，使在途异步解析立即失效 */
    fun clear() {
        synchronized(lock) {
            currentSnapshot = NativeQueueSnapshot.EMPTY.copy(generation = currentSnapshot.generation)
            internalGeneration += 1L
        }
    }

    /**
     * 在给定快照中查找当前曲目之后待补齐的下一批存根
     *
     * 若播放器尾部已预置若干项，则从最后一个已预置项在快照中的位置之后继续往后挑，
     * 避免把此前因不可播被跳过的曲目重新插回尾部；开启 `loopWindow` 时允许按完整环绕回队首
     * @param currentMediaId - ExoPlayer 当前正在播放的 mediaId
     * @param armedMediaIds - 当前曲目之后已装进 ExoPlayer 尾部的 mediaId 列表
     * @param maxCount - 最多返回的候选数量
     * @param skipMediaIds - 本轮或近期已判定不可播、应跳过的 mediaId 集合
     * @param snapshot - 指定用于计算的快照，默认读取最新快照
     * @returns 按播放顺序排列的待解析存根列表
     */
    fun nextCandidates(
        currentMediaId: String,
        armedMediaIds: Collection<String>,
        maxCount: Int,
        skipMediaIds: Set<String> = emptySet(),
        snapshot: NativeQueueSnapshot = currentSnapshot,
    ): List<NativeTrackStub> {
        if (currentMediaId.isEmpty() || maxCount <= 0 || snapshot.stubs.isEmpty()) {
            return emptyList()
        }
        val stubs = snapshot.stubs
        val anchorIdx = stubs.indexOfFirst { it.mediaId == currentMediaId }
        if (anchorIdx < 0) return emptyList()

        val armedSet = armedMediaIds.toSet()
        // 找到已预置尾部在当前曲目之后的相对最大偏移，从其后一格开始扫描
        var startOffset = 1
        if (armedSet.isNotEmpty()) {
            val size = stubs.size
            for (offset in 1 until size) {
                val idx = anchorIdx + offset
                if (!snapshot.loopWindow && idx >= size) break
                val wrappedIdx = idx % size
                if (stubs[wrappedIdx].mediaId in armedSet) {
                    startOffset = offset + 1
                }
            }
        }

        val result = ArrayList<NativeTrackStub>(maxCount)
        val size = stubs.size
        for (offset in startOffset until size) {
            if (result.size >= maxCount) break
            val rawIdx = anchorIdx + offset
            if (!snapshot.loopWindow && rawIdx >= size) break
            val stub = stubs[rawIdx % size]
            if (stub.mediaId == currentMediaId) break
            if (stub.mediaId in armedSet || stub.mediaId in skipMediaIds) continue
            result.add(stub)
        }
        return result
    }
}
