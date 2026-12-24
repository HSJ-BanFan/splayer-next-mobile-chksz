import type { Artist, Track } from "../types/player";
import type { SongDisplay, SongDisplayInput, SongFacet, SongRating } from "../types/songDisplay";

/** 缺失展示字段时统一使用的文案 */
export const SONG_DISPLAY_EMPTY_TEXT = "暂无";

const FACET_LABELS: Record<string, string> = {
  genre: "风格",
  style: "风格",
  styles: "风格",
  tags: "标签",
  tag: "标签",
  tagsV2: "标签",
  language: "语言",
  lang: "语言",
  languages: "语言",
  region: "地区",
  area: "地区",
  countries: "地区",
  mood: "情绪",
  moods: "情绪",
  emotion: "情绪",
  scene: "场景",
  scenes: "场景",
  year: "年份",
  decade: "年代",
  label: "唱片公司",
};

const FACET_KEY_ALIASES: Record<string, string> = {
  lang: "language",
  languages: "language",
  style: "genre",
  styles: "genre",
  tag: "tags",
  tagsV2: "tags",
  area: "region",
  countries: "region",
  moods: "mood",
  emotion: "mood",
  scenes: "scene",
};

/** 读取未知对象的字符串键 */
const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * 把接口返回的标量或数组整理成去重后的非空文本
 * @param value - 接口字段值
 * @returns 去除首尾空白且去重后的文本列表
 */
const toTextList = (value: unknown): string[] => {
  const result: string[] = [];
  const visit = (item: unknown): void => {
    if (typeof item === "string" || typeof item === "number") {
      const text = String(item).trim();
      if (text && !result.includes(text)) result.push(text);
      return;
    }
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    const object = asRecord(item);
    if (!object) return;
    for (const key of ["name", "label", "value", "title", "tag"]) visit(object[key]);
  };
  visit(value);
  return result;
};

/**
 * 归一化不同接口的评分字段
 * @param raw - 原始评分
 * @param max - 明确的评分上限
 * @param count - 参与评分人数
 * @returns 有效评分，非法或缺失时为 undefined
 */
export const normalizeSongRating = (
  raw: unknown,
  max?: unknown,
  count?: unknown,
): SongRating | undefined => {
  const direct =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim()
        ? Number(raw.trim())
        : NaN;
  const object = asRecord(raw);
  const value = Number.isFinite(direct)
    ? direct
    : Number(object?.score ?? object?.value ?? object?.rating ?? NaN);
  if (!Number.isFinite(value) || value < 0) return undefined;
  const parsedMax = Number(max ?? object?.max ?? object?.ratingMax ?? NaN);
  const upper = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : value <= 10 ? 10 : 100;
  if (value > upper || upper > 1000) return undefined;
  const parsedCount = Number(count ?? object?.count ?? object?.votes ?? NaN);
  return {
    score: Math.round(value * 10) / 10,
    max: upper,
    ...(Number.isFinite(parsedCount) && parsedCount >= 0 ? { count: parsedCount } : {}),
    ...(typeof object?.source === "string" && object.source.trim()
      ? { source: object.source.trim() }
      : {}),
  };
};

/**
 * 将评分格式化为稳定的展示文本
 * @param rating - 归一化评分
 * @returns 十分制显示一位小数，其他制式带上限，缺失返回暂无
 */
export const formatSongRating = (rating?: SongRating): string => {
  if (!rating) return SONG_DISPLAY_EMPTY_TEXT;
  if (rating.max === 10) return rating.score.toFixed(1);
  if (rating.max === 100) return `${Math.round(rating.score)}%`;
  return `${rating.score}/${rating.max}`;
};

/**
 * 规范化接口里的分面对象或旧版零散字段
 * @param source - 包含 facets 或标签别名的原始对象
 * @returns 顺序稳定的分面列表，缺失时为空数组
 */
export const normalizeSongFacets = (source: Record<string, unknown>): SongFacet[] => {
  const result: SongFacet[] = [];
  const seen = new Set<string>();
  const append = (rawKey: string, label: string | undefined, rawValue: unknown): void => {
    const values = toTextList(rawValue);
    if (values.length === 0) return;
    const key = FACET_KEY_ALIASES[rawKey] ?? rawKey;
    const displayLabel = label?.trim() || FACET_LABELS[rawKey] || FACET_LABELS[key] || rawKey;
    const existing = result.find((item) => item.key === key);
    if (existing) {
      for (const value of values) {
        if (!existing.values.includes(value)) existing.values.push(value);
      }
      return;
    }
    const signature = `${key}\u0000${values.join("\u0000")}`;
    if (seen.has(signature)) return;
    seen.add(signature);
    result.push({ key, label: displayLabel, values });
  };

  const facets = source.facets;
  if (Array.isArray(facets)) {
    for (const item of facets) {
      const record = asRecord(item);
      if (!record) continue;
      const key = String(record.key ?? record.name ?? record.id ?? "").trim();
      if (!key) continue;
      const label =
        typeof record.label === "string"
          ? record.label
          : typeof record.title === "string"
            ? record.title
            : undefined;
      append(key, label, record.values ?? record.value ?? record.options ?? record.items);
    }
  } else {
    const record = asRecord(facets);
    if (record) {
      for (const [key, raw] of Object.entries(record)) {
        const item = asRecord(raw);
        const label = typeof item?.label === "string" ? item.label : undefined;
        append(key, label, item?.values ?? item?.value ?? raw);
      }
    }
  }

  for (const key of [
    "genre",
    "language",
    "region",
    "mood",
    "scene",
    "tags",
    "year",
    "decade",
    "label",
  ]) {
    if (source[key] === undefined || source[key] === null) continue;
    if (key === "year" && !source[key]) continue;
    append(key, undefined, source[key]);
  }
  return result;
};

/**
 * 汇总封面候选，优先歌曲自身，其次专辑，最后歌手头像
 * @param track - 歌曲对象
 * @param variant - 展示尺寸，影响同层缩略图与原图的先后顺序
 * @returns 去重后的候选地址
 */
export const collectCoverCandidates = (
  track: Pick<Partial<Track>, "cover" | "coverOriginal" | "album"> & {
    artists?: Pick<Artist, "avatar">[];
  },
  variant: "thumbnail" | "original" = "thumbnail",
): string[] => {
  const ordered: unknown[] = [];
  const own =
    variant === "original"
      ? [track.coverOriginal, track.cover]
      : [track.cover, track.coverOriginal];
  ordered.push(...own);
  const album = track.album;
  ordered.push(
    ...(variant === "original"
      ? [album?.coverOriginal, album?.cover]
      : [album?.cover, album?.coverOriginal]),
  );
  for (const artist of track.artists ?? []) ordered.push(artist.avatar);
  const result: string[] = [];
  for (const value of ordered) {
    if (typeof value !== "string") continue;
    const url = value.trim();
    if (url && !result.includes(url)) result.push(url);
  }
  return result;
};

/**
 * 从歌曲及可选详情补丁派生列表与全屏共用的展示模型
 * @param track - 当前歌曲，允许字段尚未经过后端归一化
 * @param patch - 详情补全后的覆盖字段，缺省字段不会清空原值
 * @returns 封面候选、评分文本和分面列表
 */
export const buildSongDisplay = (
  track?: SongDisplayInput | null,
  patch?: SongDisplayInput | null,
  variant: "thumbnail" | "original" = "thumbnail",
): SongDisplay => {
  if (!track && !patch) {
    return {
      coverCandidates: [],
      ratingText: SONG_DISPLAY_EMPTY_TEXT,
      facets: [],
      facetsText: SONG_DISPLAY_EMPTY_TEXT,
    };
  }
  const merged = { ...(track ?? {}) } as unknown as Record<string, unknown> &
    Partial<Track> & { artists?: Pick<Artist, "avatar">[] };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value !== undefined && value !== null) merged[key] = value;
  }
  const coverCandidates = collectCoverCandidates(merged, variant);
  const rating = normalizeSongRating(
    merged.rating ?? merged.score ?? merged.ratingScore ?? merged.popularity ?? merged.pop,
    merged.ratingMax ?? merged.max,
    merged.ratingCount ?? merged.rating_count ?? merged.votes ?? merged.count,
  );
  const facets = normalizeSongFacets(merged);
  return {
    ...(coverCandidates[0] ? { cover: coverCandidates[0] } : {}),
    coverCandidates,
    ...(rating ? { rating } : {}),
    ratingText: formatSongRating(rating),
    facets,
    facetsText: facets.length
      ? facets.map((facet) => `${facet.label}：${facet.values.join(" / ")}`).join(" · ")
      : SONG_DISPLAY_EMPTY_TEXT,
  };
};
