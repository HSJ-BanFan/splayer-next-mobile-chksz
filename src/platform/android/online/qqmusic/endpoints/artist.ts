/**
 * QQ 音乐歌手详情、歌曲与专辑
 *
 * 与 electron/main/apis/qqmusic/modules/artist.ts 协议对齐：
 * 匿名拉取歌手歌曲分页与专辑列表，专辑可通过 includeAlbums 关闭
 */

import type { QMAlbumItem } from "@shared/types/platform/qqmusic";
import type { PlatformModule } from "../../http";
import { qmRequest } from "../request";
import { normalizeQMSong, type QMAudioInfo } from "../song";

/** GetSingerSongList 响应 */
interface SingerSongList {
  singerMid?: string;
  totalNum?: number;
  songList?: Array<{ songInfo?: QMAudioInfo }>;
}

/** 专辑列表项 */
interface SingerAlbum {
  album_mid?: string;
  album_name?: string;
  singer_name?: string;
  pub_time?: string;
  latest_song?: { song_count?: number };
}

/**
 * 获取歌手歌曲分页与专辑列表
 * @param params - `{ mid, offset = 0, limit = 50, includeAlbums = true }`
 * @returns `{ code: 200, artist, songs, albums }`
 */
export const qqArtist: PlatformModule = async (params) => {
  const mid = String(params.mid ?? "");
  if (!mid) return { status: 200, body: { code: 400, message: "mid required" } };
  const offset = Number(params.offset ?? 0);
  const limit = Number(params.limit ?? 50);
  const includeAlbums = params.includeAlbums !== false;

  const songsPromise = qmRequest<SingerSongList>(
    "musichall.song_list_server",
    "GetSingerSongList",
    { singerMid: mid, order: 1, begin: offset, num: limit },
  );
  const albumsPromise = includeAlbums
    ? qmRequest<{ list?: SingerAlbum[]; total?: number }>(
        "music.web_singer_info_svr",
        "get_singer_album",
        { singermid: mid, order: "time", begin: 0, num: 200, exstatus: 1 },
      )
    : Promise.resolve({ list: [] as SingerAlbum[], total: 0 });
  const [songsData, albumsData] = await Promise.all([songsPromise, albumsPromise]);

  const songs = (songsData.songList ?? []).flatMap((entry) => {
    const song = entry.songInfo;
    if (!song?.mid) return [];
    return [normalizeQMSong(song)];
  });
  const albums: QMAlbumItem[] = (albumsData.list ?? []).map((album) => ({
    id: album.album_mid ?? "",
    name: album.album_name ?? "",
    artist: album.singer_name ?? "",
    trackCount: album.latest_song?.song_count ?? 0,
    publishTime: album.pub_time,
  }));

  return {
    status: 200,
    body: {
      code: 200,
      artist: {
        mid: songsData.singerMid ?? mid,
        name: albums[0]?.artist || songs[0]?.artist || "",
        songCount: songsData.totalNum ?? songs.length,
        albumCount: albumsData.total ?? albums.length,
      },
      songs,
      albums,
    },
  };
};
