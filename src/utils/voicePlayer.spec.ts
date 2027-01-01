import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reactive, nextTick } from "vue";
const mocks = vi.hoisted(() => ({
  begin: vi.fn(),
  end: vi.fn(),
  nativePlay: vi.fn(),
  nativeControl: vi.fn(),
  invalidation: null as ((token: string) => void) | null,
  nativeEvent: null as ((event: Record<string, unknown>) => void) | null,
  status: { state: "playing", volume: 0.7 },
  platform: "desktop",
}));
vi.mock("@/core/player", () => ({
  beginPlaybackPreview: mocks.begin,
  endPlaybackPreview: mocks.end,
  onPlaybackPreviewInvalidated: (callback: (token: string) => void) => {
    mocks.invalidation = callback;
    return () => {
      mocks.invalidation = null;
    };
  },
}));
vi.mock("@/stores/status", () => ({ useStatusStore: () => mocks.status }));
vi.mock("@/platform/capabilities", () => ({
  get platform() {
    return mocks.platform;
  },
}));
vi.mock("@/platform/android/plugins/player", () => ({
  playerPlugin: { playVoicePreview: mocks.nativePlay, controlVoicePreview: mocks.nativeControl },
  onPlayerEvent: (_name: string, callback: (event: Record<string, unknown>) => void) => {
    mocks.nativeEvent = callback;
    return () => {
      mocks.nativeEvent = null;
    };
  },
}));

let audios: HTMLAudioElement[];
let voice: typeof import("./voicePlayer");
let hidden = false;
const rafs = new Map<number, FrameRequestCallback>();

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.platform = "desktop";
  mocks.status = reactive({ state: "playing", volume: 0.7 });
  hidden = false;
  audios = [];
  rafs.clear();
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = rafs.size + 1;
    rafs.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => rafs.delete(id));
  vi.stubGlobal("Audio", function () {
    const audio = document.createElement("audio");
    Object.defineProperty(audio, "duration", { value: 10, configurable: true });
    audio.play = vi.fn().mockResolvedValue(undefined);
    audio.pause = vi.fn();
    audio.load = vi.fn();
    audios.push(audio);
    return audio;
  });
  mocks.begin.mockImplementation(async () => {
    mocks.status.state = "paused";
    return true;
  });
  mocks.end.mockResolvedValue(undefined);
  mocks.nativePlay.mockResolvedValue(undefined);
  mocks.nativeControl.mockResolvedValue({ token: "", position: 0, duration: 0, playing: false });
  voice = await import("./voicePlayer");
});
afterEach(async () => {
  voice.stopVoice(false);
  await Promise.resolve();
  vi.unstubAllGlobals();
});

describe("独立语音预览", () => {
  it("自然结束与关闭释放 Audio，并只归还当前预览暂停", async () => {
    await voice.playVoice("a", "https://music.example/a.mp3");
    expect(voice.voicePlaying.value).toBe(true);
    expect(rafs.size).toBe(1);
    audios[0].dispatchEvent(new Event("ended"));
    await Promise.resolve();
    await Promise.resolve();
    expect(voice.activeVoiceId.value).toBe(null);
    expect(voice.voicePlaying.value).toBe(false);
    expect(rafs.size).toBe(0);
    expect(audios[0].hasAttribute("src")).toBe(false);
    expect(mocks.end).toHaveBeenCalledWith("voice-1", true);
  });
  it("快速切换保留一份主歌暂停，旧事件不停止新语音", async () => {
    await voice.playVoice("a", "https://music.example/a.mp3");
    const first = audios[0];
    await voice.playVoice("b", "https://music.example/b.mp3");
    first.dispatchEvent(new Event("ended"));
    first.dispatchEvent(new Event("error"));
    expect(voice.activeVoiceId.value).toBe("b");
    expect(voice.voicePlaying.value).toBe(true);
    expect(mocks.begin).toHaveBeenCalledOnce();
    expect(mocks.end).not.toHaveBeenCalled();
  });
  it("暂停保留进度，拖动与重新播放使用同一语音实例", async () => {
    await voice.playVoice("a", "https://music.example/a.mp3");
    await voice.seekVoice("a", "https://music.example/a.mp3", 5000);
    voice.pauseVoice();
    await Promise.resolve();
    await Promise.resolve();
    expect(voice.voiceCurrentTime.value).toBe(5000);
    expect(voice.voicePlaying.value).toBe(false);
    await voice.playVoice("a", "https://music.example/a.mp3");
    expect(audios).toHaveLength(1);
    expect(audios[0].currentTime).toBe(5);
  });
  it("通知栏恢复与原生硬中断撤销都停止语音且不恢复旧音乐", async () => {
    await voice.playVoice("a", "https://music.example/a.mp3");
    mocks.invalidation!("voice-1");
    await Promise.resolve();
    await Promise.resolve();
    expect(voice.activeVoiceId.value).toBe(null);
    expect(mocks.end).toHaveBeenCalledWith("voice-1", false);
    await voice.playVoice("b", "https://music.example/b.mp3");
    mocks.status.state = "playing";
    await nextTick();
    expect(voice.activeVoiceId.value).toBe(null);
  });
  it("关闭在途启动后迟到接受不播放旧语音", async () => {
    let resolve!: (accepted: boolean) => void;
    mocks.begin.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = voice.playVoice("a", "https://music.example/a.mp3");
    await Promise.resolve();
    await Promise.resolve();
    voice.stopVoice();
    resolve(true);
    await pending;
    expect(audios[0].play).not.toHaveBeenCalled();
    expect(voice.activeVoiceId.value).toBe(null);
  });
  it("播放失败释放资源并保留错误，旧失败不影响下一代", async () => {
    const error = vi.fn();
    const pending = voice.playVoice("a", "https://music.example/a.mp3", { onError: error });
    audios[0].play = vi.fn().mockRejectedValue(new Error("decode failed"));
    await pending;
    expect(voice.voicePlaying.value).toBe(false);
    expect(voice.activeVoiceId.value).toBe(null);
    expect(error).toHaveBeenCalledOnce();
    expect(voice.voiceError.value).toBeInstanceOf(Error);
  });
  it("进入后台释放语音与 RAF，原合法暂停可归还", async () => {
    await voice.playVoice("a", "https://music.example/a.mp3");
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    await Promise.resolve();
    expect(voice.activeVoiceId.value).toBe(null);
    expect(rafs.size).toBe(0);
    await voice.playVoice("b", "https://music.example/b.mp3");
    expect(audios).toHaveLength(1);
  });
  it("Android 使用服务内独立解码器，主歌恢复等待语音停止命令", async () => {
    mocks.platform = "android";
    await voice.playVoice("a", "https://music.example/a.mp3");
    expect(audios).toHaveLength(0);
    expect(voice.voicePlaying.value).toBe(false);
    expect(mocks.nativePlay).toHaveBeenCalledWith({
      token: "voice-audio-1",
      previewToken: "voice-1",
      url: "https://music.example/a.mp3",
      position: 0,
    });
    const firstEvent = mocks.nativeEvent!;
    firstEvent({ token: "voice-audio-1", position: 1000, duration: 3000, playing: true });
    expect(voice.voiceCurrentTime.value).toBe(1000);
    expect(voice.voicePlaying.value).toBe(true);
    firstEvent({ token: "voice-audio-1", position: 1000, duration: 3000, playing: false });
    expect(voice.voicePlaying.value).toBe(false);
    expect(voice.voiceDuration.value).toBe(3000);
    voice.stopVoice();
    for (let count = 0; count < 10; count++) await Promise.resolve();
    expect(mocks.nativeControl).toHaveBeenCalledWith({
      token: "voice-audio-1",
      action: "stop",
      position: undefined,
    });
    expect(mocks.end).toHaveBeenCalledWith("voice-1", true);
    expect(mocks.nativeControl.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      mocks.end.mock.invocationCallOrder[0],
    );
    expect(mocks.nativeEvent).toBe(null);
  });
});
