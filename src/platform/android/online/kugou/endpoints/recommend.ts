/**
 * 酷狗个性化推荐接口
 *
 * 每日推荐使用参考实现的 /everyday_song_recommend 适配；
 * 私人 FM 只提供显式标注为实验性的单次调用，不维护 login/play 会话状态机
 */

import type { PlatformModule, PlatformResponse } from "../../http";
import { KugouRecommendationError } from "../recommend/errors";
import { normalizeKugouRecommendedSongs } from "../recommend/normalize";
import type { KugouRecommendedSongs } from "../recommend/normalize";
import {
  buildKugouEverydayQuery,
  buildKugouPersonalFmBody,
  buildKugouPersonalFmQuery,
} from "../recommend/request";
import type { KugouPersonalFmParams } from "../recommend/request";
import { readKugouPersonalSession } from "../recommend/session";
import type { KugouPersonalSession } from "../recommend/session";
import { kgGatewayRequest } from "../request";

/** 未登录时的统一提示 */
const LOGIN_REQUIRED_MESSAGE = "请先登录酷狗账号";

/** 私人 FM 的实验性响应 */
export interface KugouPersonalRecommendFeed extends KugouRecommendedSongs {
  /** 私人 FM 响应结构未经真实账号验证，调用方必须按实验能力展示 */
  experimental: true;
}

/**
 * 拉取每日推荐歌曲
 * @param session - 酷狗登录会话
 * @returns 归一化歌曲与命中的响应路径
 */
export const fetchKugouEverydayRecommend = async (
  _session: KugouPersonalSession,
): Promise<KugouRecommendedSongs> => {
  const body = await kgGatewayRequest<Record<string, unknown>>("/everyday_song_recommend", {
    method: "POST",
    params: buildKugouEverydayQuery(),
    headers: { "x-router": "everydayrec.service.kugou.com" },
  });
  return normalizeKugouRecommendedSongs(body);
};

/**
 * 单次调用私人 FM 接口
 * @param session - 酷狗登录会话
 * @param input - 参考接口的可选字段，action 缺省为 play
 * @returns 归一化歌曲、响应路径与实验标记
 */
export const fetchKugouPersonalRecommend = async (
  session: KugouPersonalSession,
  input: KugouPersonalFmParams = {},
): Promise<KugouPersonalRecommendFeed> => {
  const data = await buildKugouPersonalFmBody(session, input);
  const body = await kgGatewayRequest<Record<string, unknown>>("/v2/personal_recommend", {
    method: "POST",
    params: buildKugouPersonalFmQuery(),
    data,
    headers: { "x-router": "persnfm.service.kugou.com" },
  });
  return { ...normalizeKugouRecommendedSongs(body), experimental: true };
};

/**
 * 读取当前酷狗登录会话，缺失时抛出已分类错误
 * @returns 酷狗登录会话
 */
const requireKugouPersonalSession = async (): Promise<KugouPersonalSession> => {
  const session = await readKugouPersonalSession();
  if (!session) throw new KugouRecommendationError("sessionMissing", LOGIN_REQUIRED_MESSAGE);
  return session;
};

/**
 * 每日推荐的平台模块入口
 * @returns 归一化歌曲与响应路径
 */
export const kgEverydayRecommend: PlatformModule = async (): Promise<PlatformResponse> => {
  const session = await requireKugouPersonalSession();
  const result = await fetchKugouEverydayRecommend(session);
  return { status: 200, body: { code: 200, songs: result.songs, sources: result.sources } };
};

/**
 * 私人 FM 的平台模块入口，仅支持显式传入的参考字段
 * @param params - 参考接口的可选字段
 * @returns 带实验标记的归一化歌曲与响应路径
 */
export const kgPersonalRecommend: PlatformModule = async (
  params: Record<string, unknown>,
): Promise<PlatformResponse> => {
  const action = params.action ?? "play";
  if (action !== "login" && action !== "play") {
    throw new KugouRecommendationError("unsupported", `不支持的私人 FM action：${String(action)}`);
  }
  const session = await requireKugouPersonalSession();
  const result = await fetchKugouPersonalRecommend(session, params as KugouPersonalFmParams);
  return {
    status: 200,
    body: {
      code: 200,
      experimental: true,
      songs: result.songs,
      sources: result.sources,
    },
  };
};

/**
 * 规范化的推荐入口，按场景分发到已接入的官方接口
 * @param params - `{ scene: "daily" | "personalFm" }`，个人 FM 可附带其请求字段
 * @returns 官方响应归一化后的歌曲
 */
export const kgRecommend: PlatformModule = async (
  params: Record<string, unknown>,
): Promise<PlatformResponse> => {
  const scene = String(params.scene ?? "daily");
  if (scene === "daily") return kgEverydayRecommend(params);
  if (scene === "personalFm") return kgPersonalRecommend(params);
  throw new KugouRecommendationError("unsupported", `Android 酷狗暂未接入官方推荐场景：${scene}`);
};
