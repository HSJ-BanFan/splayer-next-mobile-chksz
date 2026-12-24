/**
 * 酷狗分页拉取
 *
 * 按顺序取完整列表并限制并发，任一分页失败都将错误交给调用方；
 * 服务端分页字段不可信，页数、总数与单页条数都必须有硬边界
 */

/** 单次列表最多拉取的页数，避免服务端返回满页时无限请求 */
const MAX_PAGES = 100;

/** 单次列表最多保留的条目数，避免异常 total 撑爆内存 */
const MAX_ITEMS = 20_000;

/** 同时发出的分页请求上限 */
const MAX_CONCURRENCY = 3;

/** 分页响应经过接口适配后的数据 */
export interface KGPage<T> {
  items: T[];
  total?: number;
}

/**
 * 校验并返回分页总数
 * @param value - 服务端给出的 total，可能缺失或类型异常
 * @returns 合法的非负安全整数，缺失时为 undefined
 */
const readTotal = (value: unknown): number | undefined => {
  if (value === undefined) return undefined;
  const numeric =
    typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : typeof value === "number"
        ? value
        : Number.NaN;
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    throw new Error("KG 列表总数异常，已停止加载");
  }
  if (numeric > MAX_ITEMS) {
    throw new Error(`KG 列表超过 ${MAX_ITEMS} 条上限，已停止加载`);
  }
  return numeric;
};

/**
 * 校验单页条数，避免服务端在单页塞入超量数据
 * @param items - 服务端返回的当前页条目
 * @param pageSize - 请求的单页条数
 * @returns 原条目数组
 */
const checkPageItems = <T>(items: T[], pageSize: number): T[] => {
  if (!Array.isArray(items) || items.length > pageSize) {
    throw new Error("KG 列表分页数据异常，已停止加载");
  }
  return items;
};

/**
 * 按顺序拉取完整列表，限制并发并向调用方传播失败
 * @param requestPage - 按页码请求并适配接口数据
 * @param pageSize - 当前接口使用的单页条数
 * @returns 全量条目和服务端总数
 */
export const fetchAllPages = async <T>(
  requestPage: (page: number) => Promise<KGPage<T>>,
  pageSize: number,
): Promise<{ items: T[]; total: number }> => {
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) {
    throw new Error("KG 列表单页条数异常");
  }
  const first = await requestPage(1);
  const firstItems = checkPageItems(first.items, pageSize);
  const firstTotal = readTotal(first.total);
  const items = [...firstItems];

  if (firstTotal === undefined) {
    let page = 1;
    let pageLength = firstItems.length;
    while (pageLength === pageSize) {
      if (page >= MAX_PAGES) {
        throw new Error(`KG 列表超过 ${MAX_PAGES} 页上限，已停止加载`);
      }
      if (items.length >= MAX_ITEMS) {
        throw new Error(`KG 列表超过 ${MAX_ITEMS} 条上限，已停止加载`);
      }
      const next = await requestPage(++page);
      const nextItems = checkPageItems(next.items, pageSize);
      if (items.length + nextItems.length > MAX_ITEMS) {
        throw new Error(`KG 列表超过 ${MAX_ITEMS} 条上限，已停止加载`);
      }
      items.push(...nextItems);
      pageLength = nextItems.length;
    }
    return { items, total: items.length };
  }

  if (firstTotal < firstItems.length) {
    throw new Error("KG 列表总数异常，已停止加载");
  }
  const pageCount = Math.ceil(firstTotal / pageSize);
  if (pageCount > MAX_PAGES) {
    throw new Error(`KG 列表超过 ${MAX_PAGES} 页上限，已停止加载`);
  }
  for (let page = 2; page <= pageCount; page += MAX_CONCURRENCY) {
    const pages = await Promise.all(
      Array.from({ length: Math.min(MAX_CONCURRENCY, pageCount - page + 1) }, (_, index) =>
        requestPage(page + index),
      ),
    );
    for (const result of pages) {
      const pageItems = checkPageItems(result.items, pageSize);
      if (items.length + pageItems.length > MAX_ITEMS) {
        throw new Error(`KG 列表超过 ${MAX_ITEMS} 条上限，已停止加载`);
      }
      items.push(...pageItems);
    }
  }

  if (items.length < firstTotal) throw new Error("KG 列表数据不完整，请重试");
  return { items: items.slice(0, firstTotal), total: firstTotal };
};
