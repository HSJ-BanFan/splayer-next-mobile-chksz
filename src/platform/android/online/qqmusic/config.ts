/**
 * QQ 音乐接口常量与公共参数
 *
 * 与 electron/main/apis/qqmusic/core/config.ts 对齐；持久 cookie 始终由原生请求层管理
 */

/** 未签名接口入口 */
export const QM_API_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg";

/** 需要 zzc 签名的接口入口，签名以 query 参数形式追加 */
export const QM_SIGN_URL = "https://u.y.qq.com/cgi-bin/musics.fcg";

/**
 * 通用请求头
 *
 * 不声明 Accept-Encoding：OkHttp 只在调用方没设置该头时才透明解压 gzip，
 * 手动声明会让响应体停在压缩状态
 */
export const QM_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  "User-Agent": "QQMusic 14090008(android 15)",
  Referer: "https://y.qq.com",
};

/**
 * 取址接口的请求头
 *
 * UrlGetVkey 对客户端 UA 的风控更严，桌面版同样用浏览器 UA 取直链
 */
export const QM_SONG_URL_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  Referer: "https://y.qq.com/",
  Origin: "https://y.qq.com",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Chrome/124.0.0.0 Safari/537.36",
};

/**
 * 匿名会话的公共参数
 *
 * 键的顺序参与 zzc 签名，调整顺序会改变签名结果
 * @returns 注入请求体 comm 字段的参数
 */
export const getCommonParams = (): Record<string, string | number> => ({
  ct: 11,
  cv: 14090008,
  v: 14090008,
  chid: "10003505",
  os_ver: "15",
  phonetype: "24122RKC7C",
  tmeAppID: "qqmusic",
  nettype: "NETWORK_WIFI",
  udid: "0",
  OpenUDID: "0",
  QIMEI36: "0",
  uin: "0",
});

/**
 * 拼接歌手名
 * @param singers - 歌手数组
 * @param key - 取名字的字段
 * @param join - 连接符
 * @returns `A / B` 形式的歌手名
 */
export const formatSingerName = (
  singers: Array<{ name?: string; title?: string }> | undefined,
  key: "name" | "title" = "name",
  join = " / ",
): string => {
  if (!singers?.length) return "";
  return singers
    .map((item) => item[key])
    .filter((item): item is string => !!item)
    .join(join);
};

/**
 * 把接口返回的 http 图片地址升级为 https，避免 WebView 混合内容拦截
 * @param url - 原始地址
 * @returns https 地址，无输入时为空串
 */
export const secureUrl = (url: string | undefined): string =>
  url?.replace(/^http:/, "https:") ?? "";

/**
 * 去掉搜索接口在命中片段上包裹的 `<em>` 标签
 * @param text - 原始文本
 * @returns 纯文本
 */
export const stripHighlight = (text: string | undefined): string =>
  text?.replace(/<\/?em>/g, "") ?? "";
