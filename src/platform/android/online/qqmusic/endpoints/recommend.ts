/**
 * QQ 音乐推荐边界
 */

import { PlatformRequestError, type PlatformModule } from "../../http";

/** 尚未通过官方公开响应验证的推荐场景 */
const UNSUPPORTED_SCENES = ["home", "daily", "personalFm", "heart", "listen"] as const;

/**
 * 对尚未验证的官方推荐能力显式拒绝
 * @param params - `scene` 为推荐场景
 * @returns 永不完成，始终抛出带 501 状态的错误
 */
export const qqRecommend: PlatformModule = async (params) => {
  const scene = String(params.scene ?? "home");
  throw new PlatformRequestError(
    `QQ 音乐暂不支持官方推荐场景：${scene}，未验证接口不会回退到其他平台`,
    501,
    { unsupported: true, scene, knownScenes: [...UNSUPPORTED_SCENES] },
  );
};
