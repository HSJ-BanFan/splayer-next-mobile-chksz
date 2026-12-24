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

  it("转义原始 HTML，不留下脚本、事件处理器或嵌入页面", () => {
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
    expect(host.textContent).toContain("<script>");
    expect(host.textContent).toContain("<img src=x");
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
