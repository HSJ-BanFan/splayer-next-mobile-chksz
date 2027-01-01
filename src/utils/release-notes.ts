import DOMPurify from "dompurify";
import { Marked } from "marked";

/**
 * 将发布说明中的链接或图片地址规范为 HTTP(S) 地址
 * @param raw - 发布说明提供的原始地址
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

const markdown = new Marked({ gfm: true, breaks: true });

/**
 * 渲染 Markdown 或 Atom HTML 发布说明，只保留正文排版与安全链接、图片
 * @param source - REST API 的 Markdown 原文或 Atom 源解码后的 HTML
 * @returns 净化后的 HTML
 */
export const renderReleaseNotes = (source: string): string => {
  if (!source) return "";
  const body = DOMPurify.sanitize(markdown.parse(source, { async: false }), {
    ALLOWED_TAGS: [
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "p",
      "br",
      "hr",
      "blockquote",
      "ul",
      "ol",
      "li",
      "strong",
      "em",
      "b",
      "i",
      "del",
      "s",
      "pre",
      "code",
      "a",
      "img",
      "table",
      "thead",
      "tbody",
      "tr",
      "th",
      "td",
      "details",
      "summary",
    ],
    ALLOWED_ATTR: ["href", "src", "alt", "title", "start", "colspan", "rowspan"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM: true,
  });
  if (!body) return "";

  for (const link of body.querySelectorAll("a")) {
    const url = toSafeUrl(link.getAttribute("href") ?? "");
    if (!url) {
      link.replaceWith(...link.childNodes);
      continue;
    }
    link.setAttribute("href", url);
    link.setAttribute("rel", "noopener noreferrer");
  }
  for (const image of body.querySelectorAll("img")) {
    const url = toSafeUrl(image.getAttribute("src") ?? "");
    if (!url) {
      image.replaceWith(image.getAttribute("alt") ?? "");
      continue;
    }
    image.setAttribute("src", url);
    image.setAttribute("loading", "lazy");
    image.setAttribute("referrerpolicy", "no-referrer");
  }
  return body.innerHTML;
};
