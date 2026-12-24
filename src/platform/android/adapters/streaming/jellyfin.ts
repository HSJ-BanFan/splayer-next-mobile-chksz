import type { Album, Artist, Playlist, Track } from "@shared/types/player";
import type { StreamingPingResult, StreamingRuntimeConfig } from "@shared/types/streaming";
import { isExplicitLabel, stripExplicitLabel } from "@shared/utils/explicit";
import { streamingCoverUrl } from "./covers";
import { isUnsupportedEndpoint, StreamingRequestError } from "./errors";
import { toStreamingLyrics } from "./lyrics";
import { parseStreamingJson, sendStreamingRequest } from "./transport";
import type { StreamingAdapter } from "./types";

const CLIENT_NAME = "SPlayer-Next";
const CLIENT_VERSION = "1.0.0";
const DEVICE_NAME = "SPlayer Android";

interface MediaStream {
  Type?: string;
  Index?: number;
  Codec?: string;
  SampleRate?: number;
  Channels?: number;
  BitDepth?: number;
  IsExternal?: boolean;
  DeliveryUrl?: string;
}

interface MediaSource {
  Id?: string;
  Container?: string;
  Bitrate?: number;
  Size?: number;
  MediaStreams?: MediaStream[];
}

interface JellyfinItem {
  Id: string;
  Name?: string;
  SortName?: string;
  Album?: string;
  AlbumId?: string;
  AlbumArtist?: string;
  AlbumArtists?: { Id?: string; Name?: string }[];
  ArtistItems?: { Id?: string; Name?: string }[];
  Artists?: string[];
  IndexNumber?: number;
  ParentIndexNumber?: number;
  ProductionYear?: number;
  Genres?: string[];
  RunTimeTicks?: number;
  AlbumCount?: number;
  ChildCount?: number;
  SongCount?: number;
  Overview?: string;
  ImageTags?: { Primary?: string };
  AlbumPrimaryImageTag?: string;
  MediaSources?: MediaSource[];
  MediaStreams?: MediaStream[];
  UserData?: { IsFavorite?: boolean; PlayCount?: number };
  Tags?: string[];
  OfficialRating?: string;
  PlaylistItemId?: string;
}

interface ItemsResult {
  Items?: JellyfinItem[];
  TotalRecordCount?: number;
}

type AuthSession = Pick<StreamingRuntimeConfig, "accessToken" | "userId">;

/**
 * 生成 Jellyfin / Emby 的设备标识
 * @param config - 服务器配置
 * @returns MediaBrowser 头使用的设备 ID
 */
const deviceId = (config: StreamingRuntimeConfig): string => `splayer-next-${config.id}`;

/**
 * 生成 MediaBrowser 鉴权头
 * @param config - 服务器配置
 * @returns 头字段名与取值
 */
const buildAuthHeader = (config: StreamingRuntimeConfig): { name: string; value: string } => {
  const parts = [
    `Client="${CLIENT_NAME}"`,
    `Device="${DEVICE_NAME}"`,
    `DeviceId="${deviceId(config)}"`,
    `Version="${CLIENT_VERSION}"`,
  ];
  if (config.accessToken) parts.push(`Token="${config.accessToken}"`);
  return {
    name: config.type === "emby" ? "X-Emby-Authorization" : "Authorization",
    value: `MediaBrowser ${parts.join(", ")}`,
  };
};

/**
 * 生成带鉴权头的请求头
 * @param config - 服务器配置
 * @param extra - 额外请求头
 * @returns 完整请求头
 */
const buildHeaders = (
  config: StreamingRuntimeConfig,
  extra: Record<string, string> = {},
): Record<string, string> => {
  const auth = buildAuthHeader(config);
  return { ...extra, [auth.name]: auth.value };
};

/**
 * 请求 Jellyfin / Emby API
 * @param config - 服务器配置
 * @param apiPath - 以 / 开头的 API 路径
 * @param options - 请求方法与内容
 * @returns 解析后的 JSON，空响应返回 null
 */
const callApi = async <T>(
  config: StreamingRuntimeConfig,
  apiPath: string,
  options: {
    method?: "GET" | "POST" | "DELETE";
    body?: unknown;
    query?: Record<string, string | number | boolean | undefined>;
  } = {},
): Promise<T | null> => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(options.query ?? {}))
    if (value !== undefined) search.set(key, String(value));
  const query = search.toString();
  const url = `${config.url.replace(/\/+$/, "")}${apiPath}${query ? `?${query}` : ""}`;
  const headers = buildHeaders(config, { "Content-Type": "application/json" });
  const response = await sendStreamingRequest(url, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: config.signal,
  });
  if (response.status === 204) return null;
  if (response.status < 200 || response.status >= 300)
    throw new StreamingRequestError(
      `${apiPath.split("?")[0]}: HTTP ${response.status}`,
      response.status,
    );
  return parseStreamingJson<T>(response);
};

/**
 * 取得已登录用户 ID
 * @param config - 服务器配置
 * @returns 用户 ID
 */
const requireUserId = (config: StreamingRuntimeConfig): string => {
  if (!config.userId) throw new Error("缺少 accessToken / userId，请重新连接服务器");
  return config.userId;
};

/**
 * 生成带 ApiKey 的参数
 * @param config - 服务器配置
 * @param extra - 额外参数
 * @returns 查询参数
 */
const buildKeyedQuery = (
  config: StreamingRuntimeConfig,
  extra: Record<string, string | number>,
): URLSearchParams => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(extra)) params.set(key, String(value));
  params.set("api_key", config.accessToken ?? "");
  return params;
};

/**
 * 生成直接拼接 ApiKey 的地址
 * @param config - 服务器配置
 * @param apiPath - API 路径
 * @param extra - 额外参数
 * @param apiKeyName - 参数名，Emby 使用小写 api_key
 * @returns 完整地址
 */
const keyedUrl = (
  config: StreamingRuntimeConfig,
  apiPath: string,
  extra: Record<string, string | number>,
  apiKeyName?: "ApiKey" | "api_key",
): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(extra)) params.set(key, String(value));
  const name = apiKeyName ?? (config.type === "emby" ? "api_key" : "ApiKey");
  params.set(name, config.accessToken ?? "");
  return `${config.url.replace(/\/+$/, "")}${apiPath}?${params.toString()}`;
};

/**
 * 判断歌曲是否属于露骨内容
 * @param item - 服务端歌曲
 * @returns 是否露骨
 */
const isExplicit = (item: JellyfinItem): boolean => {
  const tags = item.Tags ?? [];
  if (tags.some((tag) => /^EXPLICIT$|^ITUNESADVISORY:(1|explicit)?$/i.test(tag))) return true;
  if ((item.OfficialRating ?? "").toLowerCase().includes("explicit")) return true;
  return false;
};

/**
 * 转换 Jellyfin / Emby 歌曲
 * @param config - 服务器配置
 * @param item - 服务端歌曲
 * @returns 统一歌曲
 */
const toTrack = (config: StreamingRuntimeConfig, item: JellyfinItem): Track => {
  const source = item.MediaSources?.[0];
  const audio = source?.MediaStreams?.find((stream) => stream.Type === "Audio");
  const artists = item.ArtistItems?.length
    ? item.ArtistItems.map((artist) => ({
        id: artist.Id,
        name: artist.Name ?? "",
        serverId: config.id,
      }))
    : (item.Artists ?? []).map((name) => ({ name, serverId: config.id }));
  const rawTitle = item.Name ?? "";
  const explicitFromTitle = isExplicitLabel(rawTitle);
  const ownCoverTag = item.ImageTags?.Primary;
  const albumCoverTag = item.AlbumPrimaryImageTag;
  return {
    id: `${config.id}:${item.Id}`,
    source: "streaming",
    serverId: config.id,
    originalId: item.Id,
    serverRevision: config.mediaRevision ?? 0,
    favorite: Boolean(item.UserData?.IsFavorite),
    title: explicitFromTitle ? stripExplicitLabel(rawTitle) : rawTitle,
    artists,
    album: item.Album
      ? {
          id: item.AlbumId,
          name: item.Album,
          serverId: config.id,
          artist: item.AlbumArtist,
          year: item.ProductionYear,
          cover: streamingCoverUrl(config.id, item.AlbumId, 300, albumCoverTag),
          coverOriginal: streamingCoverUrl(config.id, item.AlbumId, 1500, albumCoverTag),
        }
      : undefined,
    disc: item.ParentIndexNumber && item.ParentIndexNumber > 0 ? item.ParentIndexNumber : undefined,
    track: item.IndexNumber && item.IndexNumber > 0 ? item.IndexNumber : undefined,
    year: item.ProductionYear && item.ProductionYear > 0 ? item.ProductionYear : undefined,
    genre: item.Genres?.length ? item.Genres.join(" / ") : undefined,
    duration: Math.round((item.RunTimeTicks ?? 0) / 10_000),
    cover: streamingCoverUrl(config.id, ownCoverTag ? item.Id : undefined, 300, ownCoverTag),
    coverOriginal: streamingCoverUrl(
      config.id,
      ownCoverTag ? item.Id : undefined,
      1500,
      ownCoverTag,
    ),
    fileSize: source?.Size,
    explicit: isExplicit(item) || explicitFromTitle ? true : undefined,
    quality: {
      sampleRate: audio?.SampleRate ?? 0,
      channels: audio?.Channels ?? 2,
      bitsPerSample: audio?.BitDepth ?? 0,
      bitRate: source?.Bitrate ?? 0,
      codec: audio?.Codec ?? source?.Container ?? "",
    },
  };
};

/**
 * 转换 Jellyfin / Emby 专辑
 * @param config - 服务器配置
 * @param item - 服务端专辑
 * @returns 统一专辑
 */
const toAlbum = (config: StreamingRuntimeConfig, item: JellyfinItem): Album => ({
  serverId: config.id,
  id: item.Id,
  name: item.Name ?? "",
  artist: item.AlbumArtist,
  cover: streamingCoverUrl(config.id, item.Id, 300, item.ImageTags?.Primary),
  coverOriginal: streamingCoverUrl(config.id, item.Id, 1500, item.ImageTags?.Primary),
  trackCount: item.ChildCount,
  year: item.ProductionYear,
});

/**
 * 转换 Jellyfin / Emby 歌手
 * @param config - 服务器配置
 * @param item - 服务端歌手
 * @returns 统一歌手
 */
const toArtist = (config: StreamingRuntimeConfig, item: JellyfinItem): Artist => ({
  serverId: config.id,
  id: item.Id,
  name: item.Name ?? "",
  avatar: streamingCoverUrl(config.id, item.Id, 300, item.ImageTags?.Primary),
  albumCount: item.AlbumCount,
});

/**
 * 转换 Jellyfin / Emby 歌单
 * @param config - 服务器配置
 * @param item - 服务端歌单
 * @returns 统一歌单
 */
const toPlaylist = (config: StreamingRuntimeConfig, item: JellyfinItem): Playlist => ({
  serverId: config.id,
  id: item.Id,
  name: item.Name ?? "",
  description: item.Overview,
  cover: streamingCoverUrl(config.id, item.Id, 300, item.ImageTags?.Primary),
  trackCount: item.ChildCount,
});

/**
 * 创建 Jellyfin 家族适配器
 * @param variant - 协议分支，Emby 在路径与参数名上有差异
 * @returns 流媒体协议适配器
 */
export const createJellyfinFamilyAdapter = (variant: "jellyfin" | "emby"): StreamingAdapter => {
  const isEmby = variant === "emby";

  /**
   * 遍历全部条目
   * @param config - 服务器配置
   * @param apiPath - 列表接口路径
   * @param query - 列表查询参数
   * @returns 全部条目
   */
  const fetchAllItems = async (
    config: StreamingRuntimeConfig,
    apiPath: string,
    query: Record<string, string | number | boolean | undefined>,
  ): Promise<JellyfinItem[]> => {
    const items: JellyfinItem[] = [];
    let startIndex = 0;
    let total = Number.POSITIVE_INFINITY;
    while (startIndex < total) {
      config.signal?.throwIfAborted();
      const page = await callApi<ItemsResult>(config, apiPath, {
        query: { ...query, StartIndex: startIndex, Limit: 200 },
      });
      const batch = page?.Items ?? [];
      total = page?.TotalRecordCount ?? 0;
      items.push(...batch);
      if (batch.length === 0) break;
      startIndex += batch.length;
    }
    return items;
  };

  /**
   * 生成直链播放地址
   * @param config - 服务器配置
   * @param trackId - 服务端歌曲 ID
   * @param playSessionId - 播放会话 ID
   * @returns 播放地址
   */
  const buildStreamUrl = (
    config: StreamingRuntimeConfig,
    trackId: string,
    playSessionId?: string,
  ): string =>
    keyedUrl(
      config,
      `/Audio/${encodeURIComponent(trackId)}/stream`,
      {
        UserId: requireUserId(config),
        DeviceId: deviceId(config),
        PlaySessionId: playSessionId ?? crypto.randomUUID(),
        StartTimeTicks: 0,
        Static: "true",
      },
      isEmby ? "api_key" : "ApiKey",
    );

  /**
   * 读取单个条目
   * @param config - 服务器配置
   * @param itemId - 服务端条目 ID
   * @returns 服务端条目
   */
  const fetchItem = async (
    config: StreamingRuntimeConfig,
    itemId: string,
  ): Promise<JellyfinItem> => {
    const userId = requireUserId(config);
    const path = isEmby
      ? `/Users/${userId}/Items/${encodeURIComponent(itemId)}`
      : `/Items/${encodeURIComponent(itemId)}`;
    const item = await callApi<JellyfinItem>(config, path, {
      query: isEmby ? undefined : { UserId: userId },
    });
    if (!item) throw new Error("服务器未返回该条目");
    return item;
  };

  return {
    /**
     * 生成原文件下载地址
     * @param config - 已鉴权配置
     * @param trackId - 服务端歌曲 ID
     * @returns 下载地址
     */
    async getDownloadUrl(config, trackId) {
      return keyedUrl(config, `/Items/${encodeURIComponent(trackId)}/Download`, {});
    },

    /**
     * 分页遍历全库歌曲
     * @param config - 已鉴权配置
     * @returns 歌曲分页
     */
    async *scanSongs(config) {
      const items = await fetchAllItems(
        config,
        isEmby ? `/Users/${requireUserId(config)}/Items` : "/Items",
        {
          Recursive: true,
          IncludeItemTypes: "Audio",
          Fields: "MediaSources,Tags,Genres",
        },
      );
      yield items.map((item) => toTrack(config, item));
    },

    /**
     * 读取收藏状态
     * @param config - 已鉴权配置
     * @param trackId - 服务端歌曲 ID
     * @returns 收藏状态
     */
    async getFavorite(config, trackId) {
      const item = await fetchItem(config, trackId);
      return Boolean(item.UserData?.IsFavorite);
    },

    /**
     * 写入收藏并返回服务端结果
     * @param config - 已鉴权配置
     * @param trackId - 服务端歌曲 ID
     * @param favorite - 目标状态
     * @returns 服务端确认的状态
     */
    async setFavorite(config, trackId, favorite) {
      const userId = requireUserId(config);
      const encoded = encodeURIComponent(trackId);
      const path = isEmby
        ? `/Users/${userId}/FavoriteItems/${encoded}`
        : `/UserFavoriteItems/${encoded}`;
      const result = await callApi<{ IsFavorite?: boolean }>(config, path, {
        method: favorite ? "POST" : "DELETE",
        query: isEmby ? undefined : { UserId: userId },
      });
      return Boolean(result?.IsFavorite);
    },

    /**
     * 通过 PlaybackInfo 取得媒体源并选择直链
     * @param config - 已鉴权配置
     * @param trackId - 服务端歌曲 ID
     * @param sessionId - 播放会话 ID
     * @returns 直链与媒体源 ID
     */
    async preparePlayback(config, trackId, sessionId) {
      const item = await fetchItem(config, trackId);
      const mediaSourceId = item.MediaSources?.[0]?.Id;
      const url = buildStreamUrl(config, trackId, sessionId);
      return mediaSourceId ? { url, mediaSourceId } : { url };
    },

    /**
     * 上报播放进度与停止事件
     * @param config - 已鉴权配置
     * @param report - 播放事件
     */
    async reportPlayback(config, report) {
      if (report.event === "scrobble") return;
      const suffix =
        report.event === "start" ? "" : report.event === "progress" ? "/Progress" : "/Stopped";
      await callApi(config, `/Sessions/Playing${suffix}`, {
        method: "POST",
        body: {
          ItemId: report.trackId,
          MediaSourceId: report.mediaSourceId,
          PlaySessionId: report.sessionId,
          PositionTicks: Math.round(report.positionMs * 10_000),
          IsPaused: report.paused,
          CanSeek: true,
          PlayMethod: "DirectStream",
          QueueableMediaTypes: ["Audio"],
          EventName: report.reason ?? "TimeUpdate",
        },
      });
    },

    /**
     * 检查服务器连通性与登录态
     * @param config - 服务器配置
     * @returns 连通性结果
     */
    async ping(config): Promise<StreamingPingResult> {
      try {
        const info = await callApi<{ Version?: string; ServerName?: string }>(
          config,
          "/System/Info/Public",
        );
        if (config.userId) await callApi(config, `/Users/${config.userId}`);
        return { ok: true, version: info?.Version };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          code: error instanceof StreamingRequestError && error.status === 401 ? "auth" : "network",
        };
      }
    },

    /**
     * 分页读取歌曲
     * @param config - 服务器配置
     * @param params - 分页参数
     * @returns 歌曲列表
     */
    async listSongs(config, params) {
      const userId = requireUserId(config);
      const result = await callApi<ItemsResult>(
        config,
        isEmby ? `/Users/${userId}/Items` : "/Items",
        {
          query: {
            UserId: userId,
            IncludeItemTypes: "Audio",
            Recursive: true,
            SortBy: "SortName",
            SortOrder: "Ascending",
            Fields: "MediaSources,Tags,Genres",
            Limit: params?.limit ?? 100,
            StartIndex: params?.offset ?? 0,
          },
        },
      );
      return (result?.Items ?? []).map((item) => toTrack(config, item));
    },

    /**
     * 分页读取专辑
     * @param config - 服务器配置
     * @param params - 分页参数
     * @returns 专辑列表
     */
    async listAlbums(config, params) {
      const userId = requireUserId(config);
      const result = await callApi<ItemsResult>(
        config,
        isEmby ? `/Users/${userId}/Items` : "/Items",
        {
          query: {
            UserId: userId,
            IncludeItemTypes: "MusicAlbum",
            Recursive: true,
            SortBy: "SortName",
            SortOrder: "Ascending",
            Limit: params?.limit ?? 500,
            StartIndex: params?.offset ?? 0,
          },
        },
      );
      return (result?.Items ?? []).map((item) => toAlbum(config, item));
    },

    /**
     * 读取全部歌手
     * @param config - 服务器配置
     * @returns 歌手列表
     */
    async listArtists(config) {
      const items = await fetchAllItems(config, "/Artists", {
        Recursive: true,
        SortBy: "SortName",
        SortOrder: "Ascending",
      });
      return items.map((item) => toArtist(config, item));
    },

    /**
     * 读取歌单列表
     * @param config - 服务器配置
     * @returns 歌单列表
     */
    async listPlaylists(config) {
      const userId = requireUserId(config);
      const items = await fetchAllItems(config, isEmby ? `/Users/${userId}/Items` : "/Items", {
        UserId: userId,
        IncludeItemTypes: "Playlist",
        Recursive: true,
      });
      return items.map((item) => toPlaylist(config, item));
    },

    /**
     * 读取专辑歌曲
     * @param config - 服务器配置
     * @param albumId - 服务端专辑 ID
     * @returns 专辑歌曲
     */
    async getAlbumSongs(config, albumId) {
      const userId = requireUserId(config);
      const items = await fetchAllItems(config, isEmby ? `/Users/${userId}/Items` : "/Items", {
        UserId: userId,
        ParentId: albumId,
        IncludeItemTypes: "Audio",
        SortBy: "ParentIndexNumber,IndexNumber,SortName",
        Fields: "MediaSources,Tags,Genres",
      });
      return items.map((item) => toTrack(config, item));
    },

    /**
     * 读取歌单歌曲
     * @param config - 服务器配置
     * @param playlistId - 服务端歌单 ID
     * @returns 歌单歌曲
     */
    async getPlaylistSongs(config, playlistId) {
      const userId = requireUserId(config);
      const items = await fetchAllItems(
        config,
        `/Playlists/${encodeURIComponent(playlistId)}/Items`,
        { UserId: userId, Fields: "MediaSources,Tags,Genres" },
      );
      return items.map((item) => toTrack(config, item));
    },

    /**
     * 读取歌手专辑
     * @param config - 服务器配置
     * @param artistId - 服务端歌手 ID
     * @returns 歌手专辑
     */
    async getArtistAlbums(config, artistId) {
      const userId = requireUserId(config);
      const items = await fetchAllItems(config, isEmby ? `/Users/${userId}/Items` : "/Items", {
        UserId: userId,
        AlbumArtistIds: artistId,
        IncludeItemTypes: "MusicAlbum",
        Recursive: true,
        SortBy: "ProductionYear,SortName",
        SortOrder: "Descending",
      });
      return items.map((item) => toAlbum(config, item));
    },

    /**
     * 读取歌手歌曲
     * @param config - 服务器配置
     * @param artistId - 服务端歌手 ID
     * @returns 歌手歌曲
     */
    async getArtistSongs(config, artistId) {
      const userId = requireUserId(config);
      const items = await fetchAllItems(config, isEmby ? `/Users/${userId}/Items` : "/Items", {
        UserId: userId,
        ArtistIds: artistId,
        IncludeItemTypes: "Audio",
        Recursive: true,
        SortBy: "Album,ParentIndexNumber,IndexNumber,SortName",
        Fields: "MediaSources,Tags,Genres",
      });
      return items.map((item) => toTrack(config, item));
    },

    /**
     * 生成直链播放地址
     * @param config - 服务器配置
     * @param trackId - 服务端歌曲 ID
     * @param playSessionId - 播放会话 ID
     * @returns 播放地址
     */
    async getStreamUrl(config, trackId, playSessionId) {
      return buildStreamUrl(config, trackId, playSessionId);
    },

    /**
     * 按类型分别检索，服务器对混合类型排序不稳定
     * @param config - 已鉴权配置
     * @param query - 搜索词
     * @returns 聚合搜索结果
     */
    async search(config, query) {
      const userId = requireUserId(config);
      const endpoint = isEmby ? `/Users/${userId}/Items` : "/Items";
      const fetchByType = async (type: string): Promise<JellyfinItem[]> => {
        const result = await callApi<ItemsResult>(config, endpoint, {
          query: {
            UserId: userId,
            SearchTerm: query,
            IncludeItemTypes: type,
            Recursive: true,
            Limit: 50,
            Fields: "MediaSources,Tags,Genres",
          },
        });
        return result?.Items ?? [];
      };
      const [songs, albums, artists] = await Promise.all([
        fetchByType("Audio"),
        fetchByType("MusicAlbum"),
        fetchByType("MusicArtist"),
      ]);
      return {
        songs: songs.map((item) => toTrack(config, item)),
        albums: albums.map((item) => toAlbum(config, item)),
        artists: artists.map((item) => toArtist(config, item)),
      };
    },

    /**
     * 读取服务器字幕歌词
     * @param config - 服务器配置
     * @param trackId - 服务端歌曲 ID
     * @returns 原始歌词文本
     */
    async getLyrics(config, trackId) {
      try {
        if (isEmby) {
          const item = await fetchItem(config, trackId);
          const stream = item.MediaStreams?.find(
            (entry) => entry.Codec === "lrc" || entry.IsExternal,
          );
          if (!stream || stream.Index === undefined) return null;
          const sourceId = item.MediaSources?.[0]?.Id ?? item.Id;
          const url = keyedUrl(
            config,
            `/Items/${trackId}/${sourceId}/Subtitles/${stream.Index}/Stream.js`,
            {},
          );
          const response = await sendStreamingRequest(url, { signal: config.signal });
          if (response.status < 200 || response.status >= 300) return null;
          const events = parseStreamingJson<{ Events?: { Start?: number; Text?: string }[] }>(
            response,
          );
          const lines = (events.Events ?? []).map((event) => ({
            start: event.Start ?? 0,
            text: event.Text ?? "",
          }));
          return lines.length ? toStreamingLyrics(lines, true) : null;
        }
        const result = await callApi<{
          Metadata?: { IsSynced?: boolean };
          Lyrics?: { Start?: number; Text?: string }[];
        }>(config, `/Audio/${encodeURIComponent(trackId)}/Lyrics`);
        const lines = (result?.Lyrics ?? []).map((line) => ({
          start: Math.round((line.Start ?? 0) / 10_000),
          text: line.Text ?? "",
        }));
        if (!lines.length) return null;
        return toStreamingLyrics(lines, Boolean(result?.Metadata?.IsSynced));
      } catch (error) {
        if (isUnsupportedEndpoint(error)) return null;
        throw error;
      }
    },

    /**
     * 生成真实封面地址
     * @param config - 服务器配置
     * @param coverId - 服务端封面 ID
     * @param size - 目标尺寸
     * @param tag - 服务端图片版本标记
     * @returns 真实封面地址
     */
    async getCoverUrl(config, coverId, size, tag) {
      return keyedUrl(
        config,
        `/Items/${encodeURIComponent(coverId)}/Images/Primary`,
        { maxHeight: size, ...(tag ? { tag } : {}) },
        isEmby ? "api_key" : "ApiKey",
      );
    },
  };
};

/**
 * 使用账号密码登录并取得访问令牌
 * @param config - 服务器配置
 * @returns 访问令牌与用户 ID
 */
export const authenticateJellyfinFamily = async (
  config: StreamingRuntimeConfig,
): Promise<AuthSession> => {
  const response = await callApi<{ AccessToken?: string; User?: { Id?: string } }>(
    { ...config, accessToken: undefined, userId: undefined },
    "/Users/AuthenticateByName",
    { method: "POST", body: { Username: config.username, Pw: config.password } },
  );
  const accessToken = response?.AccessToken;
  const userId = response?.User?.Id;
  if (!accessToken || !userId) throw new Error("登录响应缺少 AccessToken / UserId");
  return { accessToken, userId };
};

export const jellyfinAdapter: StreamingAdapter = createJellyfinFamilyAdapter("jellyfin");

/** 供响应头透传给播放器使用的鉴权头 */
export const buildJellyfinPlaybackHeaders = (
  config: StreamingRuntimeConfig,
): Record<string, string> => {
  const auth = buildAuthHeader(config);
  return { [auth.name]: auth.value };
};

/** 供封面下载复用的查询参数构造 */
export const jellyfinKeyedQuery = buildKeyedQuery;
