import { describe, expect, it } from "vitest";
import { redactSensitiveText, safeErrorSummary } from "./safeLog";

describe("在线错误日志脱敏", () => {
  it("遮蔽查询串、JSON、Cookie 与认证头里的敏感值", () => {
    const text = redactSensitiveText(
      [
        "GET https://api.example.com/a?token=secret-token&userid=42&NMTID=nmtid-secret&keyword=song",
        "Authorization: Bearer abc.def",
        '{"MUSIC_U":"cookie-value","nickname":"ok"}',
        "Cookie: MUSIC_U=abc; __csrf=csrf",
      ].join("\n"),
    );
    expect(text).not.toContain("secret-token");
    expect(text).not.toContain("42");
    expect(text).not.toContain("nmtid-secret");
    expect(text).not.toContain("abc.def");
    expect(text).not.toContain("cookie-value");
    expect(text).not.toContain("MUSIC_U=abc");
    expect(text).not.toContain("csrf");
    expect(text).toContain("keyword=song");
    expect(text).toContain('"nickname":"ok"');
    expect(text).toContain("[REDACTED]");
  });

  it("保留普通错误说明，并把超长摘要截到上限", () => {
    expect(safeErrorSummary(new Error("network down"))).toBe("network down");
    expect(redactSensitiveText("x".repeat(500))).toHaveLength(320);
    expect(redactSensitiveText("x".repeat(500)).endsWith("...")).toBe(true);
  });
});
