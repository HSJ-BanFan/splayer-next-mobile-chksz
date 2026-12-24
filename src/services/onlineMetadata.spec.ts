import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import type { ArtistProfile } from "@/types/artist";

const api = vi.hoisted(() => ({
  qqAlbum: vi.fn(),
  qqPlaylist: vi.fn(),
  kgAlbum: vi.fn(),
  kgPlaylist: vi.fn(),
  qqArtist: vi.fn(),
  kgArtist: vi.fn(),
}));

vi.mock("@/apis/album/qqmusic", () => ({ fetchQQMusicAlbum: api.qqAlbum }));
vi.mock("@/apis/playlist/qqmusic", () => ({ fetchQQMusicPlaylist: api.qqPlaylist }));
vi.mock("@/apis/album/kugou", () => ({ fetchKugouAlbum: api.kgAlbum }));
vi.mock("@/apis/playlist/kugou", () => ({ fetchKugouPlaylist: api.kgPlaylist }));
vi.mock("@/apis/artist/qqmusic", () => ({ fetchQQMusicArtist: api.qqArtist }));
vi.mock("@/apis/artist/kugou", () => ({ fetchKugouArtist: api.kgArtist }));

import { loadArtist } from "./artistLoader";
import { loadCollection } from "./collection";

const track: Track = {
  id: "song-1",
  source: "qqmusic",
  title: "晴天",
  artists: [],
  duration: 269_000,
};

const album = {
  id: "album-1",
  name: "叶惠美",
  cover: "https://cover.test/300.jpg",
  artist: "周杰伦",
  trackCount: 1,
};

const playlist = {
  id: "playlist-1",
  name: "周杰伦精选",
  cover: "https://cover.test/playlist.jpg",
  owner: "某人",
  trackCount: 1,
};

const artist: ArtistProfile = {
  id: "artist-1",
  name: "周杰伦",
  source: "qqmusic",
  tracks: [track],
  albums: [],
  trackCount: 1,
  albumCount: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("非网易云在线元数据仍走内置官方通道", () => {
  it("QQ 音乐专辑与歌单继续加载", async () => {
    api.qqAlbum.mockResolvedValueOnce({ album, tracks: [track] });
    const onAlbum = vi.fn();
    await loadCollection("qqmusic", "album", "album-1", { onUpdate: onAlbum });
    expect(api.qqAlbum).toHaveBeenCalledExactlyOnceWith("album-1", "album-1");
    expect(onAlbum).toHaveBeenCalledWith(
      expect.objectContaining({ source: "qqmusic", title: "叶惠美", tracks: [track] }),
    );

    api.qqPlaylist.mockResolvedValueOnce({ playlist, tracks: [track] });
    const onPlaylist = vi.fn();
    await loadCollection("qqmusic", "playlist", "playlist-1", { onUpdate: onPlaylist });
    expect(api.qqPlaylist).toHaveBeenCalledExactlyOnceWith("playlist-1", "playlist-1");
    expect(onPlaylist).toHaveBeenCalledWith(
      expect.objectContaining({ source: "qqmusic", title: "周杰伦精选", tracks: [track] }),
    );
  });

  it("酷狗专辑与歌单继续加载", async () => {
    api.kgAlbum.mockResolvedValueOnce({ album, tracks: [track], description: "简介" });
    const onAlbum = vi.fn();
    await loadCollection("kugou", "album", "album-1", { onUpdate: onAlbum });
    expect(api.kgAlbum).toHaveBeenCalledExactlyOnceWith("album-1", "album-1");
    expect(onAlbum).toHaveBeenCalledWith(
      expect.objectContaining({ source: "kugou", title: "叶惠美", description: "简介" }),
    );

    api.kgPlaylist.mockResolvedValueOnce({ playlist, tracks: [track] });
    const onPlaylist = vi.fn();
    await loadCollection("kugou", "playlist", "playlist-1", { onUpdate: onPlaylist });
    expect(api.kgPlaylist).toHaveBeenCalledExactlyOnceWith("playlist-1", "playlist-1");
    expect(onPlaylist).toHaveBeenCalledWith(
      expect.objectContaining({ source: "kugou", title: "周杰伦精选", tracks: [track] }),
    );
  });

  it("QQ 音乐与酷狗歌手详情继续加载", async () => {
    api.qqArtist.mockResolvedValueOnce(artist);
    const onQQ = vi.fn();
    await loadArtist("qqmusic", "artist-1", { onUpdate: onQQ });
    expect(api.qqArtist).toHaveBeenCalledExactlyOnceWith("artist-1", "artist-1");
    expect(onQQ).toHaveBeenCalledWith(artist);

    api.kgArtist.mockResolvedValueOnce({ ...artist, source: "kugou" });
    const onKG = vi.fn();
    await loadArtist("kugou", "artist-1", { onUpdate: onKG });
    expect(api.kgArtist).toHaveBeenCalledExactlyOnceWith("artist-1", "artist-1");
    expect(onKG).toHaveBeenCalledWith(expect.objectContaining({ source: "kugou" }));
  });
});
