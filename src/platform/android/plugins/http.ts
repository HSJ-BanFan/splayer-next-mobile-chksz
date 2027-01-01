import { registerNativePlugin } from "../native";

/** 跨域请求选项 */
export interface HttpRequestOptions {
  /** 目标地址 */
  url: string;
  /** 请求方法 */
  method?: "GET" | "POST" | "PUT" | "DELETE" | "HEAD";
  /** 请求头 */
  headers?: Record<string, string>;
  /** 请求体，JSON 或表单字符串 */
  body?: string | null;
  /** 超时毫秒，缺省 20 秒 */
  timeoutMs?: number;
  /** 是否复用持久 cookie 罐 */
  useCookies?: boolean;
  /** 请求体只提交一次，禁止连接恢复或重定向自动重复业务写入 */
  singleSubmission?: boolean;
  /** 网易云账号代次，原生拒绝旧会话请求及其 Cookie 写入 */
  neteaseGeneration?: number;
  /** 响应体以文件形式落盘，避免大响应占用内存 */
  saveTo?: { filename: string; suffix?: string } | null;
  /** 响应体编码：text 默认按 UTF-8 返回文本；base64 返回原始字节的 base64，避免二进制损坏 */
  responseBodyEncoding?: "text" | "base64";
  /** base64 模式下最多读取的响应字节数，缺省 8MB，原生侧会截断并提前关闭响应流 */
  maxBodyBytes?: number;
}

/** 跨域请求结果 */
export interface HttpResponse {
  /** HTTP 状态码 */
  status: number;
  /** 响应头，键统一小写 */
  headers: Record<string, string>;
  /** 响应体，二进制请求时为空串 */
  body: string;
  /** 落盘路径，仅在 `saveTo` 时返回 */
  savedPath: string | null;
  /** 实际落盘字节数，未落盘时为 0 */
  savedBytes?: number;
  /** 重定向后的最终地址 */
  finalUrl: string;
}

/** 网易云网页登录结果，取消时只有 canceled */
export interface NeteaseLoginResult {
  /** 登录成功后取到的 cookie 串 */
  cookie?: string;
  /** 用户中途返回 */
  canceled?: boolean;
}

/** 原生 HTTP 插件接口，绕过 WebView 的 CORS 限制 */
export interface SplayerHttpPlugin {
  /** 读取网易云原生凭据，恢复 JS 只读镜像 */
  getNeteaseSession: () => Promise<{ generation: number; cookies: Record<string, string> }>;
  /** 原子切换网易云账号，常规登出仅保留合法游客字段 */
  switchNeteaseSession: (options: {
    keepGuest: boolean;
  }) => Promise<{ generation: number; cookies: Record<string, string> }>;
  /** 发起请求 */
  request: (options: HttpRequestOptions) => Promise<HttpResponse>;
  /** 清空 cookie 罐中的指定域，缺省清空全部 */
  clearCookies: (options?: { domain?: string }) => Promise<void>;
  /** 把 cookie 串写入原生持久 cookie 罐 */
  setCookies: (options: {
    url: string;
    cookie: string;
    neteaseGeneration?: number;
  }) => Promise<void>;
  /** 读取目标平台持久罐中的有效 cookie，原生未实现时按匿名处理 */
  getPlatformCookies?: (options: {
    platform: string;
  }) => Promise<{ cookie?: string; canceled?: boolean }>;
  /** 打开网易云网页登录页，登录完成后回传 cookie */
  openNeteaseLogin: (options?: { neteaseGeneration: number }) => Promise<NeteaseLoginResult>;
}

/** 原生 HTTP 代理，所有流媒体与在线平台请求走此通道 */
export const httpPlugin = registerNativePlugin<SplayerHttpPlugin>("SplayerHttp");

/**
 * 以 JSON 解析响应
 * @param options - 请求选项
 * @returns 解析后的数据
 */
export const requestJson = async <T>(options: HttpRequestOptions): Promise<T> =>
  JSON.parse((await httpPlugin.request(options)).body) as T;

/**
 * 以文本获取响应
 * @param options - 请求选项
 * @returns 响应文本
 */
export const requestText = async (options: HttpRequestOptions): Promise<string> =>
  (await httpPlugin.request(options)).body;
