package com.splayer.next.plugins

import java.net.URLDecoder
import java.net.URLEncoder

/**
 * 一次待渲染层执行的收藏意图
 *
 * requestId 用于确认与去重，liked 是用户期望的终态而不是「翻转一次」
 */
internal data class FavoriteChange(
    val requestId: String,
    val trackId: String,
    val source: String,
    val liked: Boolean,
)

/**
 * 通知栏收藏的原生快照
 *
 * 权威数据仍在渲染层；这里只在后台保存用户最后一次点击的终态，等渲染层醒来幂等重放
 */
internal data class FavoriteSnapshot(
    val trackId: String = "",
    val source: String = "",
    val liked: Boolean = false,
    val revision: Long = 0L,
    val pending: List<FavoriteChange> = emptyList(),
)

/**
 * 拼出曲目的身份键
 * @param trackId - 曲目 id
 * @param source - 曲目来源
 * @returns 用于匹配待处理意图的键
 */
private fun favoriteKey(trackId: String, source: String): String = "$source\u0000$trackId"

/**
 * 取某首曲目最后一条待处理意图
 * @param snapshot - 当前快照
 * @param trackId - 曲目 id
 * @param source - 曲目来源
 * @returns 没有待处理意图时为 null
 */
private fun latestPending(snapshot: FavoriteSnapshot, trackId: String, source: String): FavoriteChange? =
    snapshot.pending.lastOrNull { favoriteKey(it.trackId, it.source) == favoriteKey(trackId, source) }

/**
 * 渲染层推送收藏状态时合并到原生快照
 *
 * 同曲有未确认意图时保留用户点击的乐观值，较低版本号的迟到回写一律丢弃
 * @param snapshot - 当前快照
 * @param trackId - 曲目 id
 * @param source - 曲目来源
 * @param liked - 渲染层状态
 * @param revision - 渲染层单调递增版本号
 * @returns 合并后的快照
 */
internal fun syncFavoriteSnapshot(
    snapshot: FavoriteSnapshot,
    trackId: String,
    source: String,
    liked: Boolean,
    revision: Long,
): FavoriteSnapshot {
    val sameTrack = snapshot.trackId == trackId && snapshot.source == source
    val pending = latestPending(snapshot, trackId, source)
    if (sameTrack && revision < snapshot.revision) return snapshot
    val next = FavoriteSnapshot(
        trackId = trackId,
        source = source,
        liked = pending?.liked ?: liked,
        revision = if (sameTrack) maxOf(snapshot.revision, revision) else revision,
        pending = snapshot.pending,
    )
    return next
}

/**
 * 记录一次通知栏点击
 *
 * 同曲的旧意图被新终态覆盖，保证连续点击不会在重放时重复翻转
 * @param snapshot - 当前快照
 * @param trackId - 曲目 id
 * @param source - 曲目来源
 * @param fallbackLiked - 原生还没同步过该曲时的显示值
 * @param requestId - 新意图的幂等标识
 * @returns 新快照与实际新增的意图；曲目身份缺失时为 null
 */
internal fun toggleFavoriteSnapshot(
    snapshot: FavoriteSnapshot,
    trackId: String,
    source: String,
    fallbackLiked: Boolean,
    requestId: String,
): Pair<FavoriteSnapshot, FavoriteChange>? {
    if (trackId.isEmpty()) return null
    val sameTrack = snapshot.trackId == trackId && snapshot.source == source
    val base = if (sameTrack) snapshot.liked else latestPending(snapshot, trackId, source)?.liked ?: fallbackLiked
    val change = FavoriteChange(requestId, trackId, source, !base)
    val pending = snapshot.pending.filterNot { favoriteKey(it.trackId, it.source) == favoriteKey(trackId, source) } + change
    val next = FavoriteSnapshot(
        trackId = trackId,
        source = source,
        liked = change.liked,
        revision = snapshot.revision,
        pending = pending,
    )
    return next to change
}

/**
 * 渲染层确认某些意图已执行
 * @param snapshot - 当前快照
 * @param requestIds - 已被渲染层接受执行的意图 id
 * @returns 移除这些意图后的快照
 */
internal fun acknowledgeFavoriteSnapshot(snapshot: FavoriteSnapshot, requestIds: Collection<String>): FavoriteSnapshot =
    snapshot.copy(pending = snapshot.pending.filterNot { it.requestId in requestIds })

/**
 * 渲染层拒绝执行某些意图并给出真实收藏状态
 * @param snapshot - 当前快照
 * @param requestIds - 被拒绝的意图 id
 * @param actualLiked - 渲染层权威收藏状态
 * @returns 新快照与当前曲目被回滚后的显示值；当前曲目未受影响时为 null
 */
internal fun rejectFavoriteSnapshot(
    snapshot: FavoriteSnapshot,
    requestIds: Collection<String>,
    actualLiked: Boolean,
): Pair<FavoriteSnapshot, Boolean?> {
    val removed = snapshot.pending.filter { it.requestId in requestIds }
    val pending = snapshot.pending.filterNot { it.requestId in requestIds }
    val affectsCurrent = removed.any { it.trackId == snapshot.trackId && it.source == snapshot.source }
    val next = snapshot.copy(liked = if (affectsCurrent) actualLiked else snapshot.liked, pending = pending)
    return next to if (affectsCurrent) actualLiked else null
}

/**
 * 编码文本字段，避免分隔符出现在曲目 id 或来源里
 * @param value - 原始文本
 * @returns URL 编码后的文本
 */
private fun encodeFavoriteField(value: String): String = URLEncoder.encode(value, "UTF-8")

/**
 * 解码文本字段
 * @param value - 编码后的文本
 * @returns 原始文本
 */
private fun decodeFavoriteField(value: String): String = URLDecoder.decode(value, "UTF-8")

/**
 * 把快照编码为单行文本供偏好存储落盘
 * @param snapshot - 收藏快照
 * @returns 可持久化的字符串
 */
internal fun encodeFavoriteSnapshot(snapshot: FavoriteSnapshot): String {
    val head = listOf(
        encodeFavoriteField(snapshot.trackId),
        encodeFavoriteField(snapshot.source),
        if (snapshot.liked) "1" else "0",
        snapshot.revision.toString(),
    ).joinToString("\t")
    val rows = snapshot.pending.joinToString("|") { change ->
        listOf(
            encodeFavoriteField(change.requestId),
            encodeFavoriteField(change.trackId),
            encodeFavoriteField(change.source),
            if (change.liked) "1" else "0",
        ).joinToString("\t")
    }
    return "$head\n$rows"
}

/**
 * 解码持久化文本，损坏的记录按空快照处理
 * @param raw - 持久化字符串，可为 null
 * @returns 解码后的快照
 */
internal fun decodeFavoriteSnapshot(raw: String?): FavoriteSnapshot {
    if (raw.isNullOrEmpty()) return FavoriteSnapshot()
    return try {
        val lines = raw.split("\n", limit = 2)
        val head = lines[0].split("\t")
        if (head.size != 4) return FavoriteSnapshot()
        val pending = lines.getOrNull(1).orEmpty().split("|").filter { it.isNotEmpty() }.mapNotNull { row ->
            val parts = row.split("\t")
            if (parts.size != 4) return@mapNotNull null
            FavoriteChange(
                requestId = decodeFavoriteField(parts[0]),
                trackId = decodeFavoriteField(parts[1]),
                source = decodeFavoriteField(parts[2]),
                liked = parts[3] == "1",
            )
        }
        FavoriteSnapshot(
            trackId = decodeFavoriteField(head[0]),
            source = decodeFavoriteField(head[1]),
            liked = head[2] == "1",
            revision = head[3].toLongOrNull() ?: 0L,
            pending = pending,
        )
    } catch (_: Exception) {
        FavoriteSnapshot()
    }
}
