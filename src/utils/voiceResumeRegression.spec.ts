import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reactive } from "vue";

const mocks = vi.hoisted(() => ({
  status: { state: "playing", volume: 1, isPlaying: true },
  play: vi.fn(),
  pause: vi.fn(),
  begin: vi.fn(),
  end: vi.fn(),
  invalidated: null as ((token: string) => void) | null,
}));
vi.mock("@/core/player", () => ({
  play: mocks.play,
  pause: mocks.pause,
  beginPlaybackPreview: mocks.begin,
  endPlaybackPreview: mocks.end,
  onPlaybackPreviewInvalidated: (callback: (token: string) => void) => {
    mocks.invalidated = callback;
    return () => {
      mocks.invalidated = null;
    };
  },
}));
vi.mock("@/stores/status", () => ({ useStatusStore: () => mocks.status }));
vi.mock("@/platform/capabilities", () => ({ platform: "desktop" }));
vi.mock("@/platform/android/plugins/player", () => ({ playerPlugin: {}, onPlayerEvent: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.invalidated = null;
  mocks.status = reactive({ state: "playing", volume: 1, isPlaying: true });
  mocks.pause.mockImplementation(async () => {
    mocks.status.state = "paused";
    mocks.status.isPlaying = false;
  });
  mocks.begin.mockImplementation(async () => {
    await mocks.pause();
    return true;
  });
  mocks.end.mockResolvedValue(undefined);
  mocks.play.mockResolvedValue(undefined);
  vi.stubGlobal("Audio", function () {
    const audio = document.createElement("audio");
    audio.play = vi.fn().mockResolvedValue(undefined);
    audio.pause = vi.fn();
    audio.load = vi.fn();
    return audio;
  });
});
afterEach(() => vi.unstubAllGlobals());

it("语音期间用户已暂停，关闭预览不得生成新的用户播放", async () => {
  const voice = await import("./voicePlayer");
  await voice.playVoice("voice-regression", "https://music.example/voice.mp3");
  await mocks.pause();
  mocks.invalidated?.("voice-1");
  voice.stopVoice();
  for (let count = 0; count < 8; count++) await Promise.resolve();
  expect(mocks.play).not.toHaveBeenCalled();
  expect(voice.activeVoiceId.value).toBe(null);
  expect(voice.voicePlaying.value).toBe(false);
});
