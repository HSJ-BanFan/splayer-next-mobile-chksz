/**
 * 插件取址实现
 *
 * 渲染层的 song_url 映射到插件 musicUrl 动作；插件拿不到直链时返回 null，
 * 由上层转成与网易云一致的失败响应，让播放器按 URL_RESOLVE_FAILED 回退
 */

import type { PluginQuality } from "@shared/types/plugin";
import { isQualityLevel } from "@/utils/quality";
import { safeErrorSummary } from "../safeLog";
import { normalizePluginMediaUrl } from "../urlPolicy";
import { recallCandidate } from "./search";
import { PLUGIN_SOURCE_KEYS, type PluginPlatform } from "./types";

/** LX 音源脚本按 info.type 识别音质，320k 是通用档位 */
const PREFERRED_QUALITY = "320k";

/** 未指定或无法识别音质档位时的兜底，与桌面插件取址默认 hq 一致 */
const FALLBACK_QUALITY: PluginQuality = "hq";

/**
 * 把渲染层传入的 level 转成插件音质档位
 * @param params - 渲染层传入的 song_url 参数
 * @returns 宿主音质档位，缺失或非法时为 hq
 */
export const resolvePluginQuality = (params: Record<string, unknown>): PluginQuality =>
  isQualityLevel(params.level) ? params.level : FALLBACK_QUALITY;

/**
 * 读取请求里的歌曲标识
 *
 * QQ 传 mid，酷狗传 hash，插件侧字段名统一后两处都能取到
 * @param params - 渲染层传入的 song_url 参数
 * @returns 歌曲标识，缺失时为空串
 */
const pickMusicId = (params: Record<string, unknown>): string =>
  String(params.mid ?? params.hash ?? params.id ?? params.songmid ?? params.musicId ?? "");

/**
 * 把毫秒时长转成插件习惯的 mm:ss
 * @param duration - 毫秒时长
 * @returns mm:ss 文本，时长不可用时为 null
 */
const toInterval = (duration: unknown): string | null => {
  const seconds = Math.round(Number(duration) / 1000);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const minute = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minute.toString().padStart(2, "0")}:${rest.toString().padStart(2, "0")}`;
};

/**
 * 组装插件 musicUrl 需要的 musicInfo
 *
 * 各家音源读的字段名不同，这里一次给全，并把搜索阶段缓存的自定义字段一并带上
 * @param platform - 在线平台
 * @param params - 渲染层传入的 song_url 参数
 * @returns 插件 musicInfo
 */
export const buildMusicInfo = (
  platform: PluginPlatform,
  params: Record<string, unknown>,
): { songmid: string; [key: string]: unknown } => {
  const id = pickMusicId(params);
  const cached = recallCandidate(platform, id);
  const extra = cached?.extra ?? {};
  const hash = String(params.hash ?? extra.hash ?? id);
  const albumId = params.albumId ?? extra.albumId ?? "";
  const albumName = params.albumName ?? extra.albumName ?? cached?.album ?? "";
  return {
    ...extra,
    songmid: id,
    id,
    songId: id,
    musicId: id,
    hash,
    name: params.name ?? cached?.name ?? "",
    singer: params.singer ?? params.artist ?? cached?.singer ?? "",
    albumId,
    albumName,
    interval: toInterval(params.duration ?? cached?.durationMs),
    img: params.img ?? cached?.cover ?? null,
    source: platform === "qqmusic" ? "qq" : "kugou",
    type: PREFERRED_QUALITY,
    meta: {
      songId: id,
      hash,
      albumId,
      albumName,
      picUrl: params.img ?? cached?.cover ?? null,
    },
  };
};

/**
 * 通过已启用的音源插件取播放地址
 * @param platform - 在线平台
 * @param params - 渲染层传入的 song_url 参数
 * @returns 播放地址，插件不可用或全部插件都失败时为 null
 */
export const resolvePluginMusicUrl = async (
  platform: PluginPlatform,
  params: Record<string, unknown>,
): Promise<string | null> => {
  const musicInfo = buildMusicInfo(platform, params);
  if (!musicInfo.songmid) return null;
  const quality = resolvePluginQuality(params);
  try {
    const { listPlugins, resolvePluginUrl } = await import("../../plugin-host/registry");
    for (const plugin of listPlugins()) {
      if (!plugin.enabled || plugin.status.state !== "ready") continue;
      const pluginId: string = plugin.manifest.id;
      for (const source of PLUGIN_SOURCE_KEYS[platform]) {
        const capability = plugin.status.sources[source];
        if (!capability) continue;
        try {
          const result = await resolvePluginUrl({
            pluginId,
            source,
            quality,
            musicInfo,
          });
          if (result?.url) {
            const safeUrl = normalizePluginMediaUrl(result.url);
            if (safeUrl) return safeUrl;
            console.warn(
              `[plugin-platform] 插件 ${pluginId}/${source} 返回了不安全的播放地址（${quality}）`,
            );
          }
        } catch (error) {
          console.warn(
            `[plugin-platform] 插件 ${pluginId}/${source} 取址失败（${quality}）`,
            safeErrorSummary(error),
          );
        }
      }
    }
    return null;
  } catch (error) {
    console.warn("[plugin-platform] 插件取址失败", safeErrorSummary(error));
    return null;
  }
};

/**
 * 把插件直链包装成官方接口的响应形态
 * @param platform - 在线平台
 * @param url - 插件给出的播放地址
 * @param params - 原始请求参数
 * @returns song_url 响应体
 */
export const buildSongUrlBody = (
  platform: PluginPlatform,
  url: string,
  params: Record<string, unknown>,
): unknown =>
  platform === "qqmusic"
    ? {
        code: 200,
        data: [
          {
            id: pickMusicId(params),
            url,
            level: typeof params.level === "string" ? params.level : PREFERRED_QUALITY,
            format: "mp3",
            isFallback: false,
          },
        ],
      }
    : { code: 200, data: { url } };
