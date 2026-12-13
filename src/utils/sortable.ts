import type { Options } from "sortablejs";

/** 拖拽中的克隆体，只允许竖直位移 */
let draggingGhost: HTMLElement | null = null;

/**
 * 把克隆体 transform 里的横向位移清零，只保留竖直分量
 * @param ghost - sortablejs 插入的 fallback 克隆体
 */
const clampGhostToVertical = (ghost: HTMLElement): void => {
  const parts = ghost.style.transform.match(/-?\d*\.?\d+/g);
  if (!parts || parts.length !== 6) return;
  ghost.style.transform = `matrix(1,0,0,1,0,${parts[5]})`;
};

/** 拖拽期间的指针监听，每次移动后把克隆体拉回竖直方向 */
const handleGhostMove = (): void => {
  if (draggingGhost) clampGhostToVertical(draggingGhost);
};

/** 记住当前克隆体并开始监听指针，克隆体只随手指上下走 */
const lockGhostToVertical = (): void => {
  draggingGhost = document.querySelector<HTMLElement>(".sortable-drag");
  if (draggingGhost) window.addEventListener("pointermove", handleGhostMove);
};

/** 拖拽结束后卸载指针监听 */
const releaseGhostLock = (): void => {
  window.removeEventListener("pointermove", handleGhostMove);
  draggingGhost = null;
};

/** 共享配置，允许调用点追加 vueuse 的 watchElement 等字段 */
type SortableConfig = Options & { watchElement?: boolean };

/**
 * 生成排序拖拽配置，公共参数与调用点回调合并
 * @param config - 调用点自己的 handle、draggable、onEnd 等配置
 * @returns 合并后的 sortable 配置
 */
export const sortableOptions = (config: SortableConfig = {}): SortableConfig => {
  const { onStart, onEnd, ...rest } = config;
  return {
    animation: 150,
    forceFallback: true,
    fallbackOnBody: false,
    fallbackTolerance: 4,
    ghostClass: "sortable-placeholder",
    chosenClass: "sortable-chosen",
    dragClass: "sortable-drag",
    ...rest,
    onStart: (evt) => {
      lockGhostToVertical();
      onStart?.(evt);
    },
    onEnd: (evt) => {
      releaseGhostLock();
      onEnd?.(evt);
    },
  };
};
