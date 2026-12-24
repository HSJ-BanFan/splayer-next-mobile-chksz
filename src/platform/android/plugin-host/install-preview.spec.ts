import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginInstallPreview } from "@shared/types/plugin";
import {
  requestInstallConfirmation,
  settleInstallConfirmation,
  subscribeInstallPreview,
} from "./install-preview";

/** 构造一份可识别的清单 */
const preview = (id: string): PluginInstallPreview => ({
  token: `token-${id}`,
  id,
  name: id,
  version: "1.0.0",
  grant: [],
});

afterEach(() => {
  // 清空上一用例遗留的确认队列，避免影响后续展示
  const seen: string[] = [];
  const unsubscribe = subscribeInstallPreview((next) => {
    if (next) seen.push(next.id);
  });
  while (seen.length) {
    settleInstallConfirmation({ ok: false, cancelled: true });
    seen.shift();
  }
  unsubscribe();
});

describe("install preview confirmation queue", () => {
  it("挂载前到达的清单会在订阅时立即展示", async () => {
    const first = requestInstallConfirmation(preview("first"));
    const listener = vi.fn();
    const unsubscribe = subscribeInstallPreview(listener);

    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ id: "first" }));

    settleInstallConfirmation({ ok: true, id: "first" });
    await expect(first).resolves.toEqual({ ok: true, id: "first" });
    expect(listener).toHaveBeenLastCalledWith(null);
    unsubscribe();
  });

  it("多份清单按顺序确认，取消结果不会进入下一份", async () => {
    const first = requestInstallConfirmation(preview("first"));
    const second = requestInstallConfirmation(preview("second"));
    const listener = vi.fn();
    const unsubscribe = subscribeInstallPreview(listener);

    expect(listener).toHaveBeenCalledTimes(1);
    settleInstallConfirmation({ ok: false, cancelled: true });
    await expect(first).resolves.toEqual({ ok: false, cancelled: true });
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ id: "second" }));

    settleInstallConfirmation({ ok: true, id: "second" });
    await expect(second).resolves.toEqual({ ok: true, id: "second" });
    expect(listener).toHaveBeenLastCalledWith(null);
    unsubscribe();
  });
});
