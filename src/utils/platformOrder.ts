import type { PlatformPrefs } from "@/types/settings";

/**
 * 按偏好派生平台顺序：已记录的已知平台保持用户顺序，其余平台按默认顺序补在末尾
 * @param keys - 当前全部平台 key，默认顺序为内置平台在前、插件平台在后
 * @param prefs - 排序与删除偏好
 * @returns 可见平台 key
 */
export const resolvePlatformOrder = (keys: readonly string[], prefs: PlatformPrefs): string[] => {
  const known = new Set(keys);
  const hidden = new Set(prefs.hidden);
  const ordered = [...new Set(prefs.order)].filter((key) => known.has(key) && !hidden.has(key));
  const picked = new Set(ordered);
  const rest = keys.filter((key) => !picked.has(key) && !hidden.has(key));
  return [...ordered, ...rest];
};

/**
 * 在可见顺序中把平台与相邻平台交换位置
 * @param visibleKeys - 当前可见顺序
 * @param key - 目标平台
 * @param offset - -1 上移，1 下移
 * @returns 新的可见顺序，越界时原样返回
 */
export const movePlatform = (
  visibleKeys: readonly string[],
  key: string,
  offset: -1 | 1,
): string[] => {
  const index = visibleKeys.indexOf(key);
  const target = index + offset;
  if (index < 0 || target < 0 || target >= visibleKeys.length) return [...visibleKeys];
  const next = [...visibleKeys];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
};

/**
 * 把平台移出切换条，顺序里同时剔除它
 * @param prefs - 当前偏好
 * @param visibleKeys - 当前可见顺序
 * @param key - 目标平台
 * @returns 新的偏好
 */
export const hidePlatform = (
  prefs: PlatformPrefs,
  visibleKeys: readonly string[],
  key: string,
): PlatformPrefs => ({
  order: visibleKeys.filter((item) => item !== key),
  hidden: [...new Set([...prefs.hidden, key])],
});

/**
 * 把平台加回切换条，新插件或新加回的平台都落在末尾
 * @param prefs - 当前偏好
 * @param key - 目标平台
 * @returns 新的偏好
 */
export const showPlatform = (prefs: PlatformPrefs, key: string): PlatformPrefs => ({
  order: prefs.order.filter((item) => item !== key),
  hidden: prefs.hidden.filter((item) => item !== key),
});
