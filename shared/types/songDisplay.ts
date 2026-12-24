import type { Artist, Track } from "./player";

/** 原始歌曲数据中可能出现的展示字段别名 */
export interface SongDisplaySource {
  rating?: unknown;
  score?: unknown;
  ratingScore?: unknown;
  popularity?: unknown;
  pop?: unknown;
  max?: unknown;
  ratingMax?: unknown;
  rating_count?: unknown;
  votes?: unknown;
  count?: unknown;
  tagsV2?: unknown;
  languages?: unknown;
  styles?: unknown;
  facets?: unknown;
  tags?: unknown;
  genre?: unknown;
  language?: unknown;
  region?: unknown;
  mood?: unknown;
  scene?: unknown;
}

/** 允许直接传入歌曲、部分字段或详情补丁的统一输入 */
export type SongDisplayInput = Omit<Partial<Track>, keyof SongDisplaySource | "artists"> &
  SongDisplaySource & {
    artists?: Array<Pick<Artist, "avatar">>;
  };

/** 归一化后的歌曲评分 */
export interface SongRating {
  score: number;
  max: number;
  count?: number;
  source?: string;
}

/** 归一化后的分面属性 */
export interface SongFacet {
  key: string;
  label: string;
  values: string[];
}

/** 列表与全屏共用的歌曲展示模型 */
export interface SongDisplay {
  cover?: string;
  coverCandidates: string[];
  rating?: SongRating;
  ratingText: string;
  facets: SongFacet[];
  facetsText: string;
}

/** 可由详情接口补全的轻量歌曲字段 */
export type SongDisplayPatch = SongDisplayInput;

/** 异步详情补全的统一返回结构 */
export interface SongDetailResolution {
  patch?: SongDisplayPatch;
  failed?: boolean;
}
