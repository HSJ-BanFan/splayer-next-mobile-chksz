/**
 * 酷狗评论归一化
 *
 * 把上游原始评论转换为通用的 MusicCommentItem 与分页结构
 */

import type { MusicCommentItem, MusicCommentPage } from "@shared/types/comment";

/** 评论附带的图片 */
interface KugouCommentImage {
  url?: string;
}

/** 上游评论项 */
export interface KugouComment {
  id?: string | number;
  content?: string;
  addtime?: string;
  user_id?: string | number;
  user_name?: string;
  user_pic?: string;
  location?: string;
  reply_num?: number;
  like?: { count?: number };
  images?: KugouCommentImage[];
}

/** 上游评论分页响应 */
export interface KugouCommentBody {
  count?: number;
  current_page?: number;
  list?: KugouComment[];
  data?: { count?: number; current_page?: number; list?: KugouComment[] };
}

/**
 * 把接口 id 转成字符串
 * @param value - 原始 id
 * @returns 字符串 id，缺失时为空串
 */
const toStringId = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return "";
};

/**
 * 取可选字符串并去掉首尾空白
 * @param value - 原始值
 * @returns 去空白后的文本，空内容时为 undefined
 */
const optionalString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || undefined;
};

/**
 * 归一化单条酷狗评论
 * @param raw - 原始评论
 * @returns 通用评论条目，缺 id 或正文时为 null
 */
export const normalizeKugouComment = (raw: KugouComment): MusicCommentItem | null => {
  const id = toStringId(raw.id);
  const text = optionalString(raw.content);
  if (!id || !text) return null;

  const item: MusicCommentItem = {
    id,
    userName: optionalString(raw.user_name) ?? "",
    text,
  };
  const userId = toStringId(raw.user_id);
  if (userId) item.userId = userId;
  const avatar = optionalString(raw.user_pic);
  if (avatar) item.avatar = avatar;
  const time = optionalString(raw.addtime);
  if (time) {
    const timestamp = new Date(time.replace(" ", "T")).getTime();
    if (Number.isFinite(timestamp)) item.time = timestamp;
  }
  const location = optionalString(raw.location);
  if (location) item.location = location;
  if (typeof raw.like?.count === "number") item.likedCount = raw.like.count;
  if (typeof raw.reply_num === "number") item.replyTotal = raw.reply_num;
  const images = (raw.images ?? [])
    .map((image) => optionalString(image.url))
    .filter((image): image is string => Boolean(image));
  if (images.length) item.images = images;
  return item;
};

/**
 * 归一化一页酷狗评论
 * @param body - 接口响应体，可以带一层 data 包装
 * @param page - 请求页码
 * @param limit - 每页条数
 * @returns 通用评论分页
 */
export const normalizeKugouCommentPage = (
  body: KugouCommentBody,
  page: number,
  limit: number,
): MusicCommentPage => {
  const data = body.data ?? body;
  const list = (data.list ?? [])
    .map((item) => normalizeKugouComment(item))
    .filter((item): item is MusicCommentItem => item !== null);
  return {
    list,
    total: data.count ?? list.length,
    page: data.current_page ?? page,
    limit,
  };
};
