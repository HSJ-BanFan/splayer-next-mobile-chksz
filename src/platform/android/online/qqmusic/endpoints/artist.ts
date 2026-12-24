/**
 * QQ 音乐歌手详情、歌曲与专辑
 */

import { PlatformRequestError, type PlatformModule } from "../../http";
import { qmRequest } from "../request";
import { asNumber, asRecord, asText, positiveInt, qmFail, qmOk } from "../response";
import { normalizeQMSong, qmPictureUrl, type QMAudioInfo } from "../song";

/**
 * 查询官方歌手资料及可选作品
 * @param params - `mid` 为歌手 MID，`offset`、`limit` 控制歌曲分页，`includeAlbums=false` 跳过专辑
 * @returns 歌手概要、歌曲与专辑
 */
export const qqArtist: PlatformModule = async (params) => {
  const mid = asText(params.mid ?? params.singerMid).trim();
  if (!mid) return qmFail(400, "mid required");
  const offset = Math.max(0, Math.trunc(asNumber(params.offset)));
  const limit = positiveInt(params.limit, 50);
  const includeAlbums = params.includeAlbums !== false;
  const [rawSongs, rawAlbums] = await Promise.all([
    qmRequest<unknown>("musichall.song_list_server", "GetSingerSongList", {
      singerMid: mid,
      order: 1,
      begin: offset,
      num: limit,
    }),
    includeAlbums
      ? qmRequest<unknown>("music.web_singer_info_svr", "get_singer_album", {
          singermid: mid,
          order: "time",
          begin: 0,
          num: 200,
          exstatus: 1,
        })
      : Promise.resolve({ list: [], total: 0 }),
  ]);
  const songsData = asRecord(rawSongs);
  const albumsData = asRecord(rawAlbums);
  if (!Array.isArray(songsData.songList) || songsData.totalNum === undefined) {
    throw new PlatformRequestError("QQ 音乐歌手响应缺少歌曲列表", 502);
  }
  if (includeAlbums && !Array.isArray(albumsData.list)) {
    throw new PlatformRequestError("QQ 音乐歌手响应缺少专辑列表", 502);
  }
  const songs = songsData.songList
    .map((item) => {
      const outer = asRecord(item);
      const songInfo = asRecord(outer.songInfo);
      return normalizeQMSong((songInfo.mid ? songInfo : outer) as unknown as QMAudioInfo);
    })
    .filter((song) => song.mid || song.id);
  const albums = includeAlbums
    ? (albumsData.list as unknown[])
        .map(asRecord)
        .map((item) => {
          const latestSong = asRecord(item.latest_song);
          const albumMid = asText(item.album_mid);
          return {
            id: albumMid,
            name: asText(item.album_name),
            artist: asText(item.singer_name),
            trackCount: asNumber(latestSong.song_count),
            publishTime: asText(item.pub_time),
            cover: qmPictureUrl(albumMid),
          };
        })
        .filter((album) => album.id)
    : [];
  const name =
    asText(albumsData.singer_name) || albums[0]?.artist || asText(songs[0]?.artists?.[0]?.name);
  return qmOk({
    artist: {
      mid: asText(songsData.singerMid) || mid,
      name,
      cover: qmPictureUrl(mid, 300, "T001"),
      songCount: asNumber(songsData.totalNum, songs.length),
      total: asNumber(songsData.totalNum, songs.length),
      albumCount: asNumber(albumsData.total, albums.length),
      totalAlbums: asNumber(albumsData.total, albums.length),
      albums,
    },
    songs,
    albums,
  });
};
