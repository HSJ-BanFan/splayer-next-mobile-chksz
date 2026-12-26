import { describe, expect, it } from "vitest";
import {
  extractCapacitorContentUri,
  extractCapacitorFilePath,
  isLocalMediaUrl,
  toNativeMediaUrl,
} from "./localMediaUri";

describe("Android 本地媒体 URI 识别与原生归一化（localMediaUri）", () => {
  it("识别 file://、content://、POSIX 绝对路径与本机 Capacitor 代理地址为本地媒体", () => {
    const locals = [
      "file:///storage/emulated/0/Music/a.mp3",
      "FILE:///storage/emulated/0/Music/a.mp3",
      "content://media/external/audio/media/42",
      "CONTENT://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2Fa.mp3",
      "/data/user/0/com.splayer.next/cache/songs/song-1.mp3",
      "https://localhost/_capacitor_file_/data/user/0/com.splayer.next/cache/songs/song-1.mp3",
      "http://localhost/_capacitor_file_/data/user/0/com.splayer.next/files/Music/a.flac",
      "http://127.0.0.1:8080/_capacitor_file_/cache/songs/a.mp3",
      "capacitor://localhost/_capacitor_file_/cache/songs/a.mp3",
      "https://localhost/_capacitor_content_/com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2Fa.mp3",
    ];
    for (const url of locals) {
      expect(isLocalMediaUrl(url), url).toBe(true);
    }
  });

  it("把公网 HTTP(S)、伪造 _capacitor_file_ 路径、协议相对地址与流媒体占位地址识别为非本地", () => {
    const remotes = [
      "https://cdn.example.com/song.mp3",
      "http://cdn.example.com/song.mp3",
      "https://evil.example.com/_capacitor_file_/etc/passwd",
      "https://evil.example.com/_capacitor_content_/media/external/audio/media/1",
      "//cdn.example.com/song.mp3",
      "streaming://server-a/track-1",
      "",
      "   ",
    ];
    for (const url of remotes) {
      expect(isLocalMediaUrl(url), url).toBe(false);
    }
  });

  it("将 Capacitor 本地文件代理地址与绝对路径转换为原生可读 file:// URI 并编码特殊字符", () => {
    expect(
      toNativeMediaUrl(
        "https://localhost/_capacitor_file_/data/user/0/com.splayer.next/cache/songs/song-abc.mp3",
      ),
    ).toBe("file:///data/user/0/com.splayer.next/cache/songs/song-abc.mp3");

    expect(
      toNativeMediaUrl(
        "https://localhost/_capacitor_file_/data/user/0/files/Music/周杰伦 - #1?v=2 100%.mp3",
      ),
    ).toBe(
      "file:///data/user/0/files/Music/%E5%91%A8%E6%9D%B0%E4%BC%A6%20-%20%231%3Fv%3D2%20100%25.mp3",
    );

    expect(toNativeMediaUrl("/storage/emulated/0/Music/Song #1.flac")).toBe(
      "file:///storage/emulated/0/Music/Song%20%231.flac",
    );
  });

  it("将 Capacitor content 代理地址还原为 content:// 并完整保留 SAF 百分号编码", () => {
    const raw =
      "https://localhost/_capacitor_content_/com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2F%E4%B8%83%E9%87%8C%E9%A6%99.mp3";
    const expected =
      "content://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2F%E4%B8%83%E9%87%8C%E9%A6%99.mp3";

    expect(extractCapacitorContentUri(raw)).toBe(expected);
    expect(toNativeMediaUrl(raw)).toBe(expected);
  });

  it("保持既有 file://、content:// 与公网 http(s):// 原样不变，不二次编码或误改写", () => {
    const passthrough = [
      "file:///storage/emulated/0/Music/Song%20%231.mp3",
      "content://media/external/audio/media/9",
      "https://cdn.example.com/audio.mp3?auth=1&sig=abc",
      "https://evil.example.com/_capacitor_file_/audio.mp3",
    ];
    for (const url of passthrough) {
      expect(toNativeMediaUrl(url), url).toBe(url);
    }
    expect(
      extractCapacitorFilePath("https://evil.example.com/_capacitor_file_/audio.mp3"),
    ).toBeNull();
  });
});
