import { onPlayerEvent, playerPlugin } from "@/platform/android/plugins/player";

/** 服务内语音进度，不进入歌曲状态推送 */
interface VoiceStatus {
  token: string;
  playing?: boolean;
  position?: number;
  duration?: number;
  ended?: boolean;
  error?: string;
}

/** 原生独立解码器的轻量 Audio 适配，焦点只由主播放服务管理 */
export class NativeVoiceAudio extends EventTarget {
  src = "";
  preload = "metadata";
  volume = 1;
  duration = 0;
  playing = false;
  private position = 0;
  private started = false;
  private disposed = false;
  private unsubscribe: () => void;
  private pending = Promise.resolve();

  /**
   * 绑定独立语音代次，旧原生事件不能影响当前实例
   * @param token - 独立语音代次
   * @param previewToken - 当前主歌暂停归属
   */
  constructor(
    private token: string,
    private previewToken: () => string | null,
  ) {
    super();
    this.unsubscribe = onPlayerEvent<VoiceStatus>("voicePreview", (status) => {
      if (this.disposed || status.token !== token) return;
      this.position = (status.position ?? 0) / 1000;
      this.playing = status.playing === true;
      this.dispatchEvent(new Event("playbackchange"));
      if (status.duration && status.duration !== this.duration * 1000) {
        this.duration = status.duration / 1000;
        this.dispatchEvent(new Event("loadedmetadata"));
      }
      this.dispatchEvent(new Event("timeupdate"));
      if (status.error) this.dispatchEvent(new Event("error"));
      else if (status.ended) this.dispatchEvent(new Event("ended"));
    });
  }

  /**
   * 当前进度统一使用秒以兼容独立 Audio
   * @returns 当前语音位置秒数
   */
  get currentTime(): number {
    return this.position;
  }
  /**
   * 拖动只操作语音解码器
   * @param position - 目标语音位置秒数
   */
  set currentTime(position: number) {
    this.position = position;
    if (this.started) this.control("seek", position * 1000);
  }

  /** 起播复用服务焦点，绝不使用 WebView Audio */
  async play(): Promise<void> {
    await this.pending;
    if (this.disposed) return;
    const previewToken = this.previewToken();
    if (!previewToken) throw new Error("预览暂停归属已失效");
    if (!this.started) {
      this.started = true;
      await playerPlugin.playVoicePreview({
        token: this.token,
        previewToken,
        url: this.src,
        position: this.position * 1000,
      });
    } else await playerPlugin.controlVoicePreview({ token: this.token, action: "resume" });
  }

  /** 暂停输出，随后的主歌恢复等待原生停止落地 */
  pause(): void {
    if (this.started) this.control("pause");
    this.started = false;
  }
  /**
   * 移除旧语音来源
   * @param _name - Audio 兼容属性名，释放时仅移除 src
   */
  removeAttribute(_name: string): void {
    this.src = "";
  }
  /** 清除监听并释放原生语音解码器 */
  load(): void {
    this.disposed = true;
    this.unsubscribe();
    this.control("stop");
  }
  /**
   * 返回所有停止命令落地的任务
   * @returns 当前实例控制队列完成任务
   */
  settled(): Promise<void> {
    return this.pending;
  }

  /**
   * 串行执行当前语音控制，失败交给现有 error 事件
   * @param action - pause、seek 或 stop
   * @param position - 目标毫秒
   */
  private control(action: "pause" | "seek" | "stop", position?: number): void {
    this.pending = this.pending
      .then(async () => {
        await playerPlugin.controlVoicePreview({ token: this.token, action, position });
      })
      .catch(() => {
        if (!this.disposed) this.dispatchEvent(new Event("error"));
      });
  }
}
