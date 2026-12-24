import { Marked, Renderer } from "marked";

/** 转义普通文本与属性，避免不可信内容闭合标签或注入属性 */
const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/**
 * 将 Markdown 链接或图片地址规范成可安全写入属性值的 HTTP(S) 地址
 * @param raw - Markdown 提供的原始地址
 * @returns 规范化后的地址，相对地址或非 HTTP(S) 协议时为 null
 */
const toSafeUrl = (raw: string): string | null => {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
};

/**
 * 创建只输出转义 HTML 与安全链接、图片的 Markdown 渲染器
 * @returns 隔离的 Markdown 实例，不修改全局 marked 配置
 */
const createRenderer = (): Marked => {
  const renderer = new Renderer({ gfm: true, breaks: true });
  renderer.html = ({ text }) => escapeHtml(text);
  renderer.link = function ({ href, title, tokens, text }) {
    const label = tokens ? this.parser.parseInline(tokens) : escapeHtml(text);
    const url = toSafeUrl(href);
    if (!url) return label;
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
    return `<a href="${escapeHtml(url)}"${titleAttr} rel="noopener noreferrer">${label}</a>`;
  };
  renderer.image = ({ href, title, text }) => {
    const url = toSafeUrl(href);
    if (!url) return escapeHtml(text);
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
    return `<img src="${escapeHtml(url)}" alt="${escapeHtml(text)}"${titleAttr} loading="lazy" referrerpolicy="no-referrer">`;
  };
  return new Marked({ gfm: true, breaks: true, renderer });
};

const markdown = createRenderer();

/**
 * 将不可信的发布说明渲染为可交给 v-html 的安全 HTML
 *
 * 原始 HTML 一律按文本展示，链接与图片仅保留 HTTP(S) 地址，避免脚本、事件处理器与危险协议进入 WebView
 * @param source - 发布说明 Markdown 原文
 * @returns 净化后的 HTML
 */
export const renderReleaseNotes = (source: string): string =>
  source ? (markdown.parse(source, { async: false }) as string) : "";
