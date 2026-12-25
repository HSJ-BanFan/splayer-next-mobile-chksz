import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import type { LyricFormat } from "lyric-kit";

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    locale: "zh-CN",
    lyric: { enableExcludeLyrics: false },
  }),
}));

import { buildNotificationLyricMarks, type NotificationLyricMark } from "./notificationTimeline";
import { parseLyricLinesForTrack } from "./parseLines";

interface GoldenCase {
  name: string;
  format: "lrc" | "yrc";
  trackDurationMs: number;
  content: string;
  translation?: string;
  expected: NotificationLyricMark[];
}

/**
 * 读取与 Kotlin 侧共用的通知栏歌词时间轴黄金夹具
 * @returns 夹具用例列表
 */
const loadGoldenCases = (): GoldenCase[] => {
  const fixturePath = path.resolve(
    process.cwd(),
    "shared/fixtures/notification-lyric-timeline-golden.json",
  );
  return (JSON.parse(fs.readFileSync(fixturePath, "utf8")) as { cases: GoldenCase[] }).cases;
};

describe("通知栏歌词跨语言黄金夹具（TS）", () => {
  for (const item of loadGoldenCases()) {
    it(item.name, () => {
      const track = {
        id: "golden-track",
        source: "netease",
        title: "Golden",
        artists: [],
        duration: item.trackDurationMs,
      } as Track;
      const parsed = parseLyricLinesForTrack(
        track,
        { source: "online", format: item.format as LyricFormat },
        {
          content: item.content,
          ...(item.translation
            ? { translation: item.translation, translationFormat: "lrc" as const }
            : {}),
        },
        {
          detectBackground: true,
          preferredLang: "zh-CN",
          autoGenerateWordByWord: false,
        },
      );
      expect(parsed.lines.length).toBeGreaterThan(0);
      expect(buildNotificationLyricMarks(parsed.lines)).toEqual(item.expected);
    });
  }
});
