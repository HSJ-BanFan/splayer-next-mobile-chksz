/**
 * 酷狗歌曲评论
 *
 * 网关 mcomment 接口目前只返回精彩评论列表，原样交给通用评论归一化
 */

import type { PlatformModule } from "../../http";
import { kgGatewayRequest } from "../request";

/**
 * 获取酷狗歌曲精彩评论
 * @param params - `{ id, page?, limit? }`，id 为 albumAudioId 或 mixsongid
 * @returns 上游评论响应
 */
export const kgComment: PlatformModule = async (params) => {
  const body = await kgGatewayRequest<Record<string, unknown>>("/mcomment/v1/cmtlist", {
    method: "POST",
    params: {
      mixsongid: params.id,
      need_show_image: 1,
      p: params.page ?? 1,
      pagesize: params.limit ?? 20,
      show_classify: 0,
      show_hotword_list: 0,
      extdata: "0",
      code: "fc4be23b4e972707f36b8a828a93ba8a",
    },
  });
  return { status: 200, body };
};
