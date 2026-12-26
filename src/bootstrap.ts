import { installPlatformBridge } from "./platform";

/** 启动阶段超时毫秒，超时后把当前阶段显示出来，避免无限停留的启动层 */
const BOOT_TIMEOUT_MS = 15_000;

/** 等待绘制帧的预算毫秒，超出就认定帧派发被挂起，交给定时器兜底继续 */
const FRAME_WAIT_MS = 300;

/**
 * 等待浏览器派发若干绘制帧
 *
 * Android WebView 在窗口不可见、Activity 未 resumed 或渲染进程被降级时不会派发 rAF，
 * 启动路径不能假定它一定到达：帧到齐立即返回，预算耗尽也同样返回，由调用方继续下一步
 * @param count - 需要等待的帧数
 * @param budgetMs - 最长等待毫秒
 * @returns 帧全部到齐为 true，预算耗尽兜底为 false
 */
const waitFrames = (count: number, budgetMs: number): Promise<boolean> =>
  new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.warn(
        `[boot] ${count} 帧未在 ${budgetMs}ms 内派发（visibility=${document.visibilityState}），跳过等待`,
      );
      resolve(false);
    }, budgetMs);
    const step = (remaining: number): void => {
      if (settled) return;
      if (remaining <= 0) {
        settled = true;
        clearTimeout(timer);
        resolve(true);
        return;
      }
      requestAnimationFrame(() => step(remaining - 1));
    };
    step(count);
  });

/**
 * 等待启动动画完成，页面隐藏时立即放行
 * @param finished - 动画完成信号，仍订阅它以处理隐藏放行后的取消
 */
const waitAnimationOrHidden = async (finished: Promise<unknown>): Promise<void> => {
  let release: () => void;
  const hidden = new Promise<void>((resolve) => {
    release = resolve;
  });
  /** 页面隐藏后动画可能暂停，不再让动画阻塞启动 */
  const onVisibilityChange = (): void => {
    if (document.hidden) release();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  onVisibilityChange();
  try {
    await Promise.race([finished, hidden]);
  } finally {
    document.removeEventListener("visibilitychange", onVisibilityChange);
  }
};

/** 显示启动层并在首屏就绪后移交播放控制，隐藏时跳过动画等待 */
export const bootstrap = async (): Promise<void> => {
  await installPlatformBridge();
  const splash = document.getElementById("app-loading")!;
  const root = document.getElementById("app")!;
  const logo = splash.querySelector<HTMLImageElement>(".splash-logo")!;
  /** 当前启动阶段，异常与超时都会带出它 */
  let phase = "install";
  const mark = (next: string): void => {
    phase = next;
    console.log(`[boot] ${next} ${Date.now() - startedAt}ms`);
  };
  const startedAt = Date.now();
  const timeout = setTimeout(() => {
    if (!splash.isConnected) return;
    // 带上页面可见性，真机上报时能直接区分「帧被挂起」与「JS 卡住」
    window.api.window.startupFailed(
      `启动超时：停在 ${phase}（visibility=${document.visibilityState}）`,
    );
  }, BOOT_TIMEOUT_MS);
  /** 跟随页面可见性暂停启动动画 */
  const syncVisibility = (): void => {
    splash.classList.toggle("paused", document.hidden);
  };
  document.addEventListener("visibilitychange", syncVisibility);
  syncVisibility();

  try {
    mark("assets");
    await Promise.allSettled([document.fonts.load('36px "logo"'), logo.decode()]);
    mark("windowReady");
    await window.api.window.ready();
    splash.classList.add("started");
    // 只等待有限入场动画，循环圆点不参与就绪判定。
    const entrance = waitAnimationOrHidden(
      Promise.allSettled(
        Array.from(splash.querySelectorAll(".entrance")).flatMap((element) =>
          element.getAnimations().map((animation) => animation.finished),
        ),
      ),
    );
    // 先提交动画首帧，再解析业务模块，避免热缓存下模块求值抢占入场。
    await waitFrames(2, FRAME_WAIT_MS);
    mark("load");
    const application = await import("./main");
    mark("mount");
    await Promise.all([application.mountApplication(), entrance]);
    // Vue 更新完成不代表浏览器已布局，保留一帧让底层界面完成绘制。
    await waitFrames(2, FRAME_WAIT_MS);
    mark("fade");
    const fade = splash.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200,
      easing: "ease-out",
      fill: "forwards",
    });
    await waitAnimationOrHidden(fade.finished);
    clearTimeout(timeout);
    splash.remove();
    fade.cancel();
    root.inert = false;
    root.removeAttribute("aria-hidden");
    await window.api.window.startupComplete();
    mark("ready");
    application.startApplication();
  } catch (error) {
    clearTimeout(timeout);
    throw error;
  } finally {
    document.removeEventListener("visibilitychange", syncVisibility);
  }
};

void bootstrap().catch((error) => {
  console.error("[app] 初始化失败", error);
  window.api.window.startupFailed(
    error instanceof Error ? (error.stack ?? String(error)) : String(error),
  );
});
