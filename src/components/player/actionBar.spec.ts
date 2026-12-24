import type { Component } from "vue";
import { describe, expect, it, vi } from "vitest";
import {
  ACTION_BAR_DIRECT_LIMIT,
  ACTION_BAR_VISIBLE_LIMIT,
  createActionBarMenuKey,
  getActionBarIdFromMenuKey,
  getVisibleActionBarActions,
  layoutActionBar,
  type ActionBarAction,
} from "./actionBar";

const icon = { name: "TestIcon" } as Component;

/**
 * 构造测试用动作描述符
 * @param id - 动作标识
 * @param priority - 直显优先级
 * @param overrides - 覆盖的状态或行为
 * @returns 带独立 handler spy 的动作
 */
const createAction = (
  id: string,
  priority = 0,
  overrides: Partial<ActionBarAction> = {},
): ActionBarAction => ({
  id,
  label: `label-${id}`,
  icon,
  priority,
  visible: true,
  handler: vi.fn(),
  ...overrides,
});

describe("layoutActionBar", () => {
  it("固定直显上限为 5，含更多最多 6 个可见按钮", () => {
    expect(ACTION_BAR_DIRECT_LIMIT).toBe(5);
    expect(ACTION_BAR_VISIBLE_LIMIT).toBe(6);
  });

  it.each([0, 5, 6, 10])("%i 个可见动作时直显不超过 5 个且其余全部进入溢出", (count) => {
    const actions = Array.from({ length: count }, (_, index) =>
      createAction(`action-${index}`, 100 - index),
    );
    const layout = layoutActionBar(actions);
    const directCount = Math.min(count, ACTION_BAR_DIRECT_LIMIT);

    expect(layout.direct.map((action) => action.id)).toEqual(
      actions.slice(0, directCount).map((action) => action.id),
    );
    expect(layout.overflow.map((action) => action.id)).toEqual(
      actions.slice(directCount).map((action) => action.id),
    );
    expect(layout.hidden).toEqual([]);
    expect(layout.direct.length + 1).toBeLessThanOrEqual(6);
    expect(layout.direct.length + layout.overflow.length).toBe(count);
  });

  it("7 个可见动作时保留前 5 个并加上「更多」，多余两项齐全且有序", () => {
    const actions = Array.from({ length: 7 }, (_, index) =>
      createAction(`action-${index}`, 100 - index),
    );
    const layout = layoutActionBar([...actions].reverse());

    expect(layout.direct.map((action) => action.id)).toEqual([
      "action-0",
      "action-1",
      "action-2",
      "action-3",
      "action-4",
    ]);
    expect(layout.overflow.map((action) => action.id)).toEqual(["action-5", "action-6"]);
    expect(layout.direct.length + 1).toBe(ACTION_BAR_VISIBLE_LIMIT);
  });

  it("隐藏动作不计数，禁用动作仍占位并保留原状态", () => {
    const visible = Array.from({ length: 6 }, (_, index) =>
      createAction(`visible-${index}`, 100 - index, index === 1 ? { disabled: true } : {}),
    );
    const hidden = Array.from({ length: 4 }, (_, index) =>
      createAction(`hidden-${index}`, 1000 - index, { visible: false, handler: vi.fn() }),
    );
    const layout = layoutActionBar([...hidden, ...visible]);

    expect(layout.direct.map((action) => action.id)).toEqual([
      "visible-0",
      "visible-1",
      "visible-2",
      "visible-3",
      "visible-4",
    ]);
    expect(layout.direct[1].disabled).toBe(true);
    expect(layout.overflow.map((action) => action.id)).toEqual(["visible-5"]);
    expect(layout.hidden.map((action) => action.id)).toEqual(hidden.map((action) => action.id));
  });

  it("同优先级按标识字典序排序，且不修改传入数组", () => {
    const actions = [
      createAction("beta", 50),
      createAction("alpha", 50),
      createAction("gamma", 50),
      createAction("higher", 60),
    ];
    const originalOrder = actions.map((action) => action.id);
    const first = layoutActionBar(actions);
    const second = layoutActionBar(actions);

    expect(first.direct.map((action) => action.id)).toEqual(["higher", "alpha", "beta", "gamma"]);
    expect(second.direct.map((action) => action.id)).toEqual(
      first.direct.map((action) => action.id),
    );
    expect(actions.map((action) => action.id)).toEqual(originalOrder);
    expect(getVisibleActionBarActions([])).toEqual([]);
  });

  it("直显与溢出项保留原描述符、图标、文案、无障碍信息、状态和行为", () => {
    const actions = Array.from({ length: 7 }, (_, index) =>
      createAction(`action-${index}`, 100 - index, {
        label: `动作 ${index}`,
        title: `提示 ${index}`,
        ariaLabel: `无障碍 ${index}`,
        active: index % 2 === 0,
        disabled: index === 3,
      }),
    );
    const layout = layoutActionBar(actions);
    const moved = layout.overflow[0];
    const originalMoved = actions[5];

    expect(moved).toBe(originalMoved);
    expect(moved.icon).toBe(originalMoved.icon);
    expect(moved.label).toBe(originalMoved.label);
    expect(moved.title).toBe(originalMoved.title);
    expect(moved.ariaLabel).toBe(originalMoved.ariaLabel);
    expect(moved.active).toBe(originalMoved.active);
    expect(moved.disabled).toBe(originalMoved.disabled);

    moved.handler();
    expect(originalMoved.handler).toHaveBeenCalledOnce();
    layout.direct.forEach((action) => action.handler());
    layout.direct.forEach((action) => expect(action.handler).toHaveBeenCalledOnce());
  });

  it("动作菜单键携带前缀并可无损还原", () => {
    const key = createActionBarMenuKey("desktopLyric");

    expect(getActionBarIdFromMenuKey(key)).toBe("desktopLyric");
    expect(getActionBarIdFromMenuKey("autoClose")).toBeNull();
    expect(getActionBarIdFromMenuKey("")).toBeNull();
  });
});
