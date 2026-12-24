import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applySha256Sums,
  getContributors,
  getLatestRelease,
  getLatestReleaseDetail,
  parseLatestReleaseAtom,
  parseSha256Sums,
} from "./github";

const REPO = "https://github.com/HSJ-BanFan/splayer-next-mobile-chksz";

const reply = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getLatestRelease", () => {
  it("优先使用 releases/latest", async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      reply(200, { tag_name: "v1.3.0", html_url: "u" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(getLatestRelease(REPO)).resolves.toEqual({ version: "1.3.0", url: "u" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://api.github.com/repos/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest",
    );
  });

  it("latest 404 时从发布列表挑最高版本", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).endsWith("/releases/latest")
        ? reply(404, { message: "Not Found" })
        : reply(200, [
            { tag_name: "v1.2.10", html_url: "a" },
            { tag_name: "v1.2.9", html_url: "b" },
            { tag_name: "v1.2.9-beta.1", html_url: "c" },
          ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(getLatestRelease(REPO)).resolves.toEqual({ version: "1.2.10", url: "a" });
  });

  it("网络失败返回 null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("boom");
      }),
    );
    await expect(getLatestRelease(REPO)).resolves.toBeNull();
  });
});

describe("getLatestReleaseDetail", () => {
  it("带上更新说明、发布时间与安装包附件", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        reply(200, {
          tag_name: "v1.3.0",
          html_url: "u",
          body: "## 中文",
          published_at: "2026-12-12T07:10:18Z",
          assets: [
            {
              name: "SPlayer-Next-1.3.0-arm64-v8a.apk",
              browser_download_url: "https://github.com/a.apk",
              size: 123,
              digest: `sha256:${"A".repeat(64)}`,
            },
            { name: "checksums.txt" },
          ],
        }),
      ),
    );
    await expect(getLatestReleaseDetail(REPO)).resolves.toEqual({
      version: "1.3.0",
      url: "u",
      notes: "## 中文",
      publishedAt: "2026-12-12T07:10:18Z",
      assets: [
        {
          name: "SPlayer-Next-1.3.0-arm64-v8a.apk",
          url: "https://github.com/a.apk",
          size: 123,
          digest: `sha256:${"a".repeat(64)}`,
        },
      ],
    });
  });

  it("缺失或非法摘要与大小按空值保留，交给下载链补全或拒绝", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        reply(200, {
          tag_name: "v1.3.0",
          html_url: "u",
          assets: [
            {
              name: "a.apk",
              browser_download_url: "https://github.com/a.apk",
              size: -1,
              digest: "md5:abc",
            },
            { name: "b.apk", browser_download_url: "https://github.com/b.apk", size: 1.5 },
          ],
        }),
      ),
    );
    await expect(getLatestReleaseDetail(REPO)).resolves.toMatchObject({
      assets: [
        { name: "a.apk", size: 0, digest: "" },
        { name: "b.apk", size: 0, digest: "" },
      ],
    });
  });

  it("缺少说明、发布时间与附件时回落空值", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(200, { tag_name: "v1.3.0", html_url: "u" })),
    );
    await expect(getLatestReleaseDetail(REPO)).resolves.toEqual({
      version: "1.3.0",
      url: "u",
      notes: "",
      publishedAt: "",
      assets: [],
    });
  });

  it("直连失败时按加速地址重试", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).startsWith("https://ghfast.top/")
        ? reply(200, { tag_name: "v1.3.0", html_url: "u" })
        : reply(502, { message: "Bad Gateway" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(getLatestReleaseDetail(REPO, ["https://ghfast.top"])).resolves.toMatchObject({
      version: "1.3.0",
    });
    expect(String(fetchMock.mock.calls[1][0])).toBe(
      "https://ghfast.top/https://api.github.com/repos/HSJ-BanFan/splayer-next-mobile-chksz/releases/latest",
    );
  });

  it("网络失败返回 null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("boom");
      }),
    );
    await expect(getLatestReleaseDetail(REPO)).resolves.toBeNull();
  });
});

describe("parseLatestReleaseAtom", () => {
  const entry = (tag: string, notes: string) => `
    <entry>
      <updated>2026-12-12T07:10:18Z</updated>
      <link rel="alternate" type="text/html" href="${REPO}/releases/tag/${tag}"/>
      <content type="html">${notes}</content>
    </entry>`;

  it("解析 Atom 源并合成各架构安装包地址", () => {
    const xml = `<feed>${entry("v1.3.0", "&lt;h2&gt;更新 &amp; 修复&lt;/h2&gt;")}</feed>`;
    const detail = parseLatestReleaseAtom(xml, `${REPO}/`);

    expect(detail).toEqual({
      version: "1.3.0",
      url: `${REPO}/releases/tag/v1.3.0`,
      notes: "<h2>更新 & 修复</h2>",
      publishedAt: "2026-12-12T07:10:18Z",
      assets: ["arm64-v8a", "armeabi-v7a", "x86_64", "x86", "universal"].map((abi) => ({
        name: `SPlayer-Next-1.3.0-${abi}.apk`,
        url: `${REPO}/releases/download/v1.3.0/SPlayer-Next-1.3.0-${abi}.apk`,
        size: 0,
        digest: "",
      })),
    });
  });

  it("多个条目按版本号取最高而不是按顺序", () => {
    const xml = `<feed>${entry("v1.2.10", "旧")}${entry("v1.3.0", "新")}</feed>`;
    expect(parseLatestReleaseAtom(xml, REPO)?.version).toBe("1.3.0");
  });

  it("没有有效条目返回 null", () => {
    expect(parseLatestReleaseAtom("<feed></feed>", REPO)).toBeNull();
  });
});

describe("parseSha256Sums 与 applySha256Sums", () => {
  const hashA = "A".repeat(64);
  const hashB = "b".repeat(64);

  it("解析标准 sha256sum 输出并忽略注释与非法行", () => {
    const text = [
      "# comment",
      `${hashA}  SPlayer-Next-1.3.0-arm64-v8a.apk`,
      `${hashB} *./dir/SPlayer-Next-1.3.0-universal.apk`,
      "bad-hash  ignored.apk",
      "",
    ].join("\n");

    expect(parseSha256Sums(text)).toEqual({
      "SPlayer-Next-1.3.0-arm64-v8a.apk": `sha256:${hashA.toLowerCase()}`,
      "SPlayer-Next-1.3.0-universal.apk": `sha256:${hashB}`,
    });
  });

  it("只补全缺失或非法摘要的附件，不覆盖已有有效摘要", () => {
    const existing = `sha256:${"c".repeat(64)}`;
    const result = applySha256Sums(
      [
        { name: "a.apk", url: "https://github.com/a.apk", size: 0, digest: "" },
        { name: "b.apk", url: "https://github.com/b.apk", size: 10, digest: existing },
      ],
      {
        "a.apk": `sha256:${hashA.toLowerCase()}`,
        "b.apk": `sha256:${hashB}`,
      },
    );
    expect(result[0].digest).toBe(`sha256:${hashA.toLowerCase()}`);
    expect(result[1].digest).toBe(existing);
  });
});

describe("getContributors", () => {
  it("贡献者取自当前构建注入的发布仓库", async () => {
    const fetchMock = vi.fn(async (_url: string) => reply(200, []));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getContributors()).resolves.toEqual([]);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://api.github.com/repos/HSJ-BanFan/splayer-next-mobile-chksz/contributors?per_page=100&anon=true",
    );
  });
});
