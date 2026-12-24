import { useLibraryStore } from "@/stores/library";
import { useMediaStore } from "@/stores/media";
import { queue as playbackQueue } from "@/stores/queue";
import { useStreamingStore } from "@/stores/streaming";
import { useUserStore } from "@/stores/user";
import type { NativeFavoriteChange, Track } from "@shared/types/player";
import { playerPlugin } from "../plugins/player";

type ReplayResult = { action: "ack" | "wait" } | { action: "reject"; actual: boolean };

const inFlight = new Set<string>();
let replayTask: Promise<void> | null = null;
let recovered = false;

/**
 * 查找流媒体曲目，优先当前曲，其次播放队列
 * @param trackId - 曲目 id
 * @returns 找到的曲目或 null
 */
const findTrack = (trackId: string): Track | null => {
  const current = useMediaStore().track;
  if (current?.id === trackId) return current;
  return playbackQueue.value.find((track) => track.id === trackId) ?? null;
};

/**
 * 把一个原生意图幂等地应用到权威存储
 * @param change - 原生排队的收藏终态
 * @returns 确认、等待并发操作或携带真实状态拒绝
 */
const applyChange = async (change: NativeFavoriteChange): Promise<ReplayResult> => {
  const { trackId, liked, source } = change;
  if (source === "local") {
    const library = useLibraryStore();
    library.setLiked(trackId, liked);
    const actual = library.isLiked(trackId);
    return actual === liked ? { action: "ack" } : { action: "reject", actual };
  }
  if (source === "netease") {
    const user = useUserStore();
    if (!user.isLoggedIn) return { action: "reject", actual: false };
    if (user.isLikePending(trackId)) return { action: "wait" };
    if (user.isLiked(trackId) !== liked) {
      const toggled = await user.toggleLike(trackId);
      if (!toggled) {
        if (!user.isLoggedIn) return { action: "reject", actual: false };
        if (user.isLiked(trackId) !== liked) return { action: "wait" };
      }
    }
    const actual = user.isLiked(trackId);
    return actual === liked ? { action: "ack" } : { action: "reject", actual };
  }
  if (source === "streaming") {
    const track = findTrack(trackId);
    if (!track || track.source !== "streaming") return { action: "reject", actual: !liked };
    const streaming = useStreamingStore();
    const server = streaming.servers.find((item) => item.id === track.serverId);
    if (!server || track.serverId === undefined || track.originalId === undefined) {
      return { action: "reject", actual: streaming.isFavorite(track) };
    }
    if ((server.mediaRevision ?? 0) !== (track.serverRevision ?? 0)) {
      return { action: "reject", actual: streaming.isFavorite(track) };
    }
    try {
      let actual = await streaming.refreshFavorite(track);
      if (actual !== liked) {
        const toggled = await streaming.toggleFavorite(track);
        if (toggled === null) return { action: "wait" };
        actual = await streaming.refreshFavorite(track);
      }
      return actual === liked ? { action: "ack" } : { action: "reject", actual };
    } catch (error: unknown) {
      console.warn("[android:player] 重放流媒体收藏失败", error);
      return { action: "wait" };
    }
  }
  return { action: "reject", actual: !liked };
};

/**
 * 重放原生持久化的收藏意图，直到所有可执行项都被确认或拒绝
 */
const replay = async (): Promise<void> => {
  for (let round = 0; round < 8; round += 1) {
    let changes: NativeFavoriteChange[] = [];
    try {
      const result = await playerPlugin.drainFavoriteChanges();
      changes = result?.changes ?? [];
    } catch (error: unknown) {
      console.warn("[android:player] 读取原生收藏队列失败", error);
      return;
    }
    let progressed = false;
    let deferred = false;
    for (const change of changes) {
      if (!change?.requestId || !change.trackId || inFlight.has(change.requestId)) continue;
      inFlight.add(change.requestId);
      try {
        const result = await applyChange(change);
        if (result.action === "ack") {
          await playerPlugin.ackFavoriteChanges({ requestIds: [change.requestId] });
          progressed = true;
        } else if (result.action === "reject") {
          await playerPlugin.rejectFavoriteChanges({
            requestIds: [change.requestId],
            liked: result.actual,
          });
          progressed = true;
        } else {
          deferred = true;
        }
      } catch (error: unknown) {
        deferred = true;
        console.warn("[android:player] 收藏重放未完成，保留意图待下次恢复", error);
      } finally {
        inFlight.delete(change.requestId);
      }
    }
    if (!progressed || deferred) return;
  }
};

/**
 * 在渲染层恢复时重放原生排队的收藏意图；同一时刻只跑一轮，重复调用复用进行中的任务
 * @returns 本轮重放完成的 Promise
 */
export const replayNativeFavoriteChanges = (): Promise<void> => {
  if (replayTask) return replayTask;
  replayTask = replay().finally(() => {
    replayTask = null;
  });
  return replayTask;
};

/**
 * 安装恢复触发器：原生事件、回到前台与重新联网都尝试重放，不依赖后台事件一定送达
 */
export const installNativeFavoriteRecovery = (): void => {
  if (recovered) return;
  recovered = true;
  const trigger = (): void => {
    void replayNativeFavoriteChanges();
  };
  window.addEventListener("focus", trigger);
  window.addEventListener("online", trigger);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") trigger();
  });
  setTimeout(trigger, 1200);
};
