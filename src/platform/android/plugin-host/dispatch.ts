/**
 * 宿主调用分发
 *
 * 沙箱 worker 里脚本对 `splayer` 的每次调用都回到这里：先按权限表校验，再转成原生桥 / 播放核心 / 曲库调用，
 * 最后把结果或错误码回传给 worker。语义对齐 `electron/main/plugins/host.ts` 的 dispatchHostCall
 */

import { PluginErrorCodes } from "@shared/defaults/plugin-api";
import type { HostCallMethod, HostRequestOptions, PluginGrant } from "@shared/types/plugin";
import type { Track } from "@shared/types/player";
import { toast } from "@/composables/useToast";
import type { AppApi } from "../types";
import { pluginError, toErrorPayload } from "./errors";
import { hostRequest } from "./net";
import { playerBridge } from "./player";
import { sendHostResult } from "./sandbox";
import { storageGet, storageKeys, storageRemove, storageSet } from "./storage";

/** 宿主调用依赖 */
export interface PluginHostDeps {
  /** 曲库 api，用于 music.searchLibrary */
  library: AppApi["library"];
}

/**
 * 求方法所需的权限
 * @param method - 宿主方法名
 * @returns 所需权限，无权限要求时为 null
 */
const requiredGrant = (method: HostCallMethod): PluginGrant | null => {
  if (method.startsWith("storage.")) return null;
  if (method === "request" || method === "music.searchOnline") return "network";
  if (method === "music.searchLibrary") return "library";
  if (method === "player.getQueue") return "library";
  if (method === "api.call") return "api";
  if (method === "notify") return "ui";
  if (method.startsWith("player.")) return "control";
  return null;
};

/**
 * 校验曲目参数
 * @param value - 脚本传入的曲目
 * @returns 合法的曲目
 */
const assertTrack = (value: unknown): Track => {
  const track = value as Track | undefined;
  if (!track || typeof track.id !== "string" || typeof track.source !== "string") {
    throw pluginError(PluginErrorCodes.UNKNOWN, "invalid track");
  }
  return track;
};

/**
 * 执行具体的宿主方法
 * @param deps - 宿主依赖
 * @param pluginId - 插件 id
 * @param method - 宿主方法名
 * @param args - 方法参数
 * @returns 方法返回值
 */
const runMethod = async (
  deps: PluginHostDeps,
  pluginId: string,
  method: HostCallMethod,
  args: unknown[],
): Promise<unknown> => {
  switch (method) {
    case "request":
      return hostRequest(String(args[0]), (args[1] ?? {}) as HostRequestOptions);

    case "storage.get":
      return storageGet(pluginId, args[0]);
    case "storage.set":
      await storageSet(pluginId, args[0], args[1]);
      return null;
    case "storage.remove":
      await storageRemove(pluginId, args[0]);
      return null;
    case "storage.keys":
      return storageKeys(pluginId);

    case "player.play":
      await playerBridge.play();
      return null;
    case "player.pause":
      await playerBridge.pause();
      return null;
    case "player.next":
      await playerBridge.next();
      return null;
    case "player.prev":
      await playerBridge.prev();
      return null;
    case "player.seek": {
      const position = Number(args[0]);
      if (!Number.isFinite(position) || position < 0) {
        throw pluginError(PluginErrorCodes.UNKNOWN, "invalid seek position");
      }
      await playerBridge.seek(position);
      return null;
    }
    case "player.setVolume":
      await playerBridge.setVolume(Number(args[0]));
      return null;
    case "player.getPosition":
      return playerBridge.getPosition();
    case "player.stop":
      await playerBridge.stop();
      return null;
    case "player.playTrack":
      return playerBridge.playTrack(assertTrack(args[0]));
    case "player.addToQueue": {
      const list = Array.isArray(args[0]) ? (args[0] as unknown[]).map(assertTrack) : [];
      if (!list.length) throw pluginError(PluginErrorCodes.UNKNOWN, "invalid track list");
      const position = args[1] === "end" ? "end" : "next";
      return playerBridge.addToQueue(list, position);
    }
    case "player.setPlayMode": {
      const mode = (args[0] ?? {}) as { repeat?: "list" | "one"; shuffle?: "on" | "off" };
      if (!mode.repeat && !mode.shuffle) {
        throw pluginError(PluginErrorCodes.UNKNOWN, "play mode requires repeat or shuffle");
      }
      await playerBridge.setPlayMode(mode);
      return null;
    }
    case "player.getQueue":
      return playerBridge.getQueue();
    case "player.getStatus":
      return playerBridge.getStatus();
    case "player.getNowPlaying":
      return playerBridge.getNowPlaying();

    case "music.searchLibrary": {
      const query = String(args[0] ?? "").trim();
      if (!query) throw pluginError(PluginErrorCodes.UNKNOWN, "invalid search keyword");
      const limit = Number.isFinite(Number(args[1]))
        ? Math.min(Math.max(Number(args[1]), 1), 50)
        : 20;
      const response = await deps.library.searchTracks(query);
      if (response.error) {
        throw pluginError(PluginErrorCodes.UNKNOWN, response.error);
      }
      return (response.data ?? []).slice(0, limit);
    }

    case "music.searchOnline":
      throw pluginError(
        PluginErrorCodes.UNKNOWN,
        "online platform search is not available on Android",
      );
    case "api.call":
      throw pluginError(PluginErrorCodes.UNKNOWN, "platform api is not available on Android");

    case "notify": {
      const message = String(args[0] ?? "").trim();
      if (!message) throw pluginError(PluginErrorCodes.UNKNOWN, "invalid notification message");
      toast.info(message.slice(0, 1000));
      return null;
    }

    default:
      throw pluginError(PluginErrorCodes.UNKNOWN, `unknown host method: ${String(method)}`);
  }
};

/**
 * 分发一次宿主调用并回传结果
 * @param deps - 宿主依赖
 * @param pluginId - 插件 id
 * @param getGrants - 读取插件已授予权限
 * @param callId - 调用标识
 * @param method - 宿主方法名
 * @param args - 方法参数
 * @param isActive - 调用是否仍然有效（插件未卸载、宿主未失联）
 * @param sessionId - 发起调用的 Worker 会话，旧会话结果不得回传给新 Worker
 */
export const dispatchHostCall = async (
  deps: PluginHostDeps,
  pluginId: string,
  getGrants: () => PluginGrant[],
  callId: string,
  method: HostCallMethod,
  args: unknown[],
  isActive: () => boolean,
  sessionId?: number,
): Promise<void> => {
  if (!isActive()) {
    // 不回包会让脚本里等待的 Promise 永久挂起，这里必须给出失败结果
    sendHostResult(
      pluginId,
      callId,
      false,
      undefined,
      {
        code: PluginErrorCodes.NOT_READY,
        message: `plugin "${pluginId}" is not ready`,
      },
      sessionId,
    );
    return;
  }

  const grant = requiredGrant(method);
  if (grant && !getGrants().includes(grant)) {
    sendHostResult(
      pluginId,
      callId,
      false,
      undefined,
      {
        code: PluginErrorCodes.PERMISSION_DENIED,
        message: `plugin "${pluginId}" lacks "${grant}" grant`,
      },
      sessionId,
    );
    return;
  }

  try {
    const data = await runMethod(deps, pluginId, method, args);
    if (!isActive()) return;
    sendHostResult(pluginId, callId, true, data, undefined, sessionId);
  } catch (error) {
    if (!isActive()) return;
    const payload = toErrorPayload(error);
    sendHostResult(pluginId, callId, false, undefined, payload, sessionId);
  }
};
