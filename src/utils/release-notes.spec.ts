// @vitest-environment jsdom
// DOMPurify 依赖浏览器 DOM 语义，happy-dom 的解析结果与实际 WebView 不一致

import { describe, expect, it } from "vitest";
import { renderReleaseNotes } from "./release-notes";

/**
 * 把待检输出放进独立容器，按浏览器解析结果检查实际节点与属性
 * @param markdown - 待渲染的发布说明
 * @returns 解析后的容器
 */
const render = (markdown: string): HTMLDivElement => {
  const host = document.createElement("div");
  host.innerHTML = renderReleaseNotes(markdown);
  return host;
};

describe("renderReleaseNotes", () => {
  it("保留标题、列表、代码块与行内代码", () => {
    const host = render(
      [
        "## 更新内容",
        "",
        "- 新增 **歌词** 功能与 `src/utils/release-notes.ts`",
        "- 修复播放问题",
        "",
        "1. 第一项",
        "2. 第二项",
        "",
        "```ts",
        "const html = '<script>alert(1)</script>';",
        "```",
      ].join("\n"),
    );

    expect(host.querySelector("h2")?.textContent).toBe("更新内容");
    expect(host.querySelector("strong")?.textContent).toBe("歌词");
    expect(host.querySelector("ul")?.querySelectorAll("li")).toHaveLength(2);
    expect(host.querySelector("ol")?.querySelectorAll("li")).toHaveLength(2);
    expect(host.querySelector("li code")?.textContent).toBe("src/utils/release-notes.ts");
    expect(host.querySelector("pre code")?.textContent).toContain(
      "const html = '<script>alert(1)</script>';",
    );
    expect(host.querySelector("script")).toBeNull();
  });

  it("净化原始 HTML，不留下脚本、事件处理器或嵌入页面", () => {
    const payloads = [
      '<script>window.api.system.openExternal("https://evil.example")</script>',
      '<img src=x onerror="alert(1)">',
      '<svg onload="alert(1)"><circle /></svg>',
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
      '<a href="javascript:alert(1)" onclick="alert(1)">点我</a>',
    ];
    const host = render(payloads.join("\n\n"));

    expect(host.querySelector("script,img,svg,iframe,a")).toBeNull();
    expect(host.querySelector("[onerror],[onload],[onclick],[srcdoc]")).toBeNull();
    expect(host.textContent).not.toContain("<script>");
    expect(host.textContent).not.toContain("<img src=x");
    expect(host.textContent).toContain("点我");
  });

  it("保留 Atom HTML 的排版与实体，不把代码示例二次解码为标签", () => {
    const host = render(
      [
        "<h1>SPlayer-Next v1.5.0</h1>",
        "<blockquote><p>更新 &amp; 修复</p></blockquote>",
        "<ul><li>新增 <strong>推荐评论</strong></li><li>修复播放</li></ul>",
        "<ol start=3><li>第三项</li></ol>",
        "<table><thead><tr><th>版本</th></tr></thead><tbody><tr><td>1.5.0</td></tr></tbody></table>",
        "<pre><code>&lt;img src=x onerror=alert(1)&gt;</code></pre>",
      ].join("\n"),
    );

    expect(host.querySelector("h1")?.textContent).toBe("SPlayer-Next v1.5.0");
    expect(host.querySelector("blockquote p")?.textContent).toBe("更新 & 修复");
    expect(host.querySelectorAll("ul li")).toHaveLength(2);
    expect(host.querySelector("li strong")?.textContent).toBe("推荐评论");
    expect(host.querySelector("ol")?.getAttribute("start")).toBe("3");
    expect(host.querySelector("td")?.textContent).toBe("1.5.0");
    expect(host.querySelector("pre code")?.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(host.querySelector("img")).toBeNull();
  });

  it("HTML 链接与图片沿用 HTTP(S) 限制，去掉属性注入与页面控制属性", () => {
    const host = render(
      [
        '<a href="https://example.com/?x=1&amp;y=2" title="发布页" target="_blank" onclick="alert(1)">发布页</a>',
        '<a href="jav&#x61;script:alert(1)">脚本</a>',
        '<a href="java&#10;script:alert(1)">控制字符</a>',
        '<a href="data:text/html,test">数据</a>',
        '<a href="//example.com/path">协议相对地址</a>',
        '<a href="/releases">相对地址</a>',
        '<a href="https://user@example.com/file">凭据</a>',
        '<img src="https://example.com/image.png" alt="截图" onerror="alert(1)" srcset="https://evil.example/a.png 2x">',
        '<img src="data:image/svg+xml,test" alt="坏图">',
        '<p id="app" name="api" style="position:fixed" class="overlay" data-action="install">正文</p>',
      ].join("\n"),
    );

    expect(host.querySelectorAll("a")).toHaveLength(1);
    const link = host.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://example.com/?x=1&y=2");
    expect(link.getAttribute("title")).toBe("发布页");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(host.querySelectorAll("img")).toHaveLength(1);
    const image = host.querySelector("img")!;
    expect(image.getAttribute("src")).toBe("https://example.com/image.png");
    expect(image.getAttribute("loading")).toBe("lazy");
    expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(
      host.querySelector(
        "[onclick],[onerror],[srcset],[target],[style],[id],[name],[class],[data-action]",
      ),
    ).toBeNull();
    expect(host.textContent).toContain("脚本");
    expect(host.textContent).toContain("坏图");
  });

  it.each([
    '<svg><foreignObject><p onmouseover="alert(1)">正文</p></foreignObject></svg>',
    '<math><mtext><table><mglyph><style><!--</style><img title="--><img src=x onerror=alert(1)>">',
    '<form><input name="api"><button formaction="javascript:alert(1)">按钮</button></form>',
    '<style>body{display:none}</style><iframe src="https://evil.example"></iframe><object data="https://evil.example"></object>',
  ])("移除嵌入内容和畸形 HTML 中的可执行节点：%s", (source) => {
    const host = render(source);

    expect(host.querySelector("script,style,svg,math,iframe,object,form,input,button")).toBeNull();
    expect(host.querySelector("[onerror],[onmouseover],[formaction]")).toBeNull();
  });

  it("链接只保留 HTTP(S) 地址，移除 javascript、data 等危险协议", () => {
    const host = render(
      [
        "[安全链接](https://example.com/releases?from=app&lang=zh)",
        "[明文链接](http://example.com/docs)",
        "[脚本](javascript:alert(1))",
        "[大小写混淆](JaVaScRiPt:alert(1))",
        "[实体混淆](jav&#x61;script:alert(1))",
        "[控制字符](java\nscript:alert(1))",
        "[数据](data:text/html,<script>alert(1)</script>)",
        "[相对地址](/releases)",
        "[凭据](https://user:pass@example.com/file)",
        "<javascript:alert(1)>",
      ].join("\n\n"),
    );
    const links = [...host.querySelectorAll("a")];

    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "https://example.com/releases?from=app&lang=zh",
      "http://example.com/docs",
    ]);
    expect(links.every((link) => link.getAttribute("rel") === "noopener noreferrer")).toBe(true);
    expect(links.some((link) => link.hasAttribute("target"))).toBe(false);
    expect(host.textContent).toContain("脚本");
    expect(host.querySelector("[href^='javascript' i]")).toBeNull();
    expect(host.querySelector("[href^='data:' i]")).toBeNull();
  });

  it("转义链接文本与 title 属性，阻止属性注入", () => {
    const host = render('[文档](https://example.com/a "标题\\" onfocus=\\"alert(2)")');
    const link = host.querySelector("a");

    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toContain("https://example.com/");
    expect(link?.getAttribute("title")).toBe('标题" onfocus="alert(2)');
    expect(host.querySelector("[onmouseover],[onfocus]")).toBeNull();
  });

  it("图片仅保留 HTTP(S) 地址，并去掉事件处理器与跟踪来源", () => {
    const host = render(
      "![截图](https://example.com/a.png?x=%22%20onerror%3D%22alert(1))\n\n![坏图](javascript:alert(1))",
    );
    const image = host.querySelector("img");

    expect(image).not.toBeNull();
    expect(image?.getAttribute("src")).toMatch(/^https:\/\/example\.com\/a\.png/);
    expect(image?.getAttribute("loading")).toBe("lazy");
    expect(image?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(image?.hasAttribute("onerror")).toBe(false);
    expect(host.querySelectorAll("img")).toHaveLength(1);
    expect(host.textContent).toContain("坏图");
  });

  it("空发布说明不产生内容", () => {
    expect(renderReleaseNotes("")).toBe("");
  });
});
