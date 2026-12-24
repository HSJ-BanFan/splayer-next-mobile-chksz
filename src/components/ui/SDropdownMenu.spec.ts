import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "reka-ui";
import SDropdownMenu from "./SDropdownMenu.vue";

const items = [
  { key: "player", label: "播放器设置" },
  { key: "lyric", label: "歌词设置" },
];

let wrapper: VueWrapper | undefined;
let host: HTMLElement | undefined;
let underlyingClick: ReturnType<typeof vi.fn<() => void>>;

/** 等待弹层渲染与 reka 延迟注册的文档监听就绪 */
const settle = async (): Promise<void> => {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
};

/**
 * 挂载带下层按钮的菜单，模拟全屏播放页
 * @returns 下层按钮的点击监听
 */
const mountMenu = async (): Promise<ReturnType<typeof vi.fn<() => void>>> => {
  host = document.createElement("div");
  const page = document.createElement("div");
  underlyingClick = vi.fn<() => void>();
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.underlying = "page-action";
  button.textContent = "播放";
  button.addEventListener("click", underlyingClick);
  page.append(button);
  host.append(page);
  document.body.append(host);
  wrapper = mount(SDropdownMenu, {
    props: { items },
    slots: { trigger: '<button type="button" data-menu-trigger>更多</button>' },
    attachTo: host,
    global: {
      components: {
        DropdownMenuContent,
        DropdownMenuItem,
        DropdownMenuPortal,
        DropdownMenuRoot,
        DropdownMenuSub,
        DropdownMenuSubContent,
        DropdownMenuSubTrigger,
        DropdownMenuTrigger,
      },
      stubs: {
        SDivider: true,
        IconLucideChevronRight: true,
      },
    },
  });
  await wrapper.get("[data-menu-trigger]").trigger("click");
  await settle();
  expect(document.querySelector("[role=menu]")).not.toBeNull();
  return underlyingClick;
};

/**
 * 派发一次指针事件
 * @param target - 接收事件的节点
 * @param type - 事件类型
 * @param pointerType - 指针设备类型
 */
const firePointer = (target: EventTarget, type: string, pointerType: string): void => {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType,
      button: 0,
    }),
  );
};

/**
 * 派发左键 click
 * @param target - 接收事件的节点
 */
const fireClick = (target: EventTarget): void => {
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
};

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  host?.remove();
  host = undefined;
  document.body.removeAttribute("style");
});

describe("SDropdownMenu 命中保护", () => {
  it.each(["touch", "mouse"])("%s 点遮罩等到 click 才关闭，且不触发下层按钮", async (type) => {
    const onUnderlying = await mountMenu();
    const overlay = document.querySelector<HTMLElement>("[data-dropdown-menu-overlay]")!;
    expect(overlay.className).toContain("fixed");
    expect(overlay.className).toContain("inset-0");
    expect(overlay.className).toContain("pointer-events-auto");
    expect(overlay.className).toContain("touch-none");
    expect(overlay.style.zIndex).not.toBe("");

    firePointer(overlay, "pointerdown", type);
    await settle();
    expect(document.querySelector("[role=menu]")).not.toBeNull();

    firePointer(overlay, "pointerup", type);
    fireClick(overlay);
    await settle();
    expect(document.querySelector("[role=menu]")).toBeNull();
    expect(document.querySelector("[data-dropdown-menu-overlay]")).toBeNull();
    expect(onUnderlying).not.toHaveBeenCalled();
    expect(document.body.style.pointerEvents).toBe("");
  });

  it("点击菜单面板空白只关闭菜单，不选中菜单项", async () => {
    const onUnderlying = await mountMenu();
    const menu = document.querySelector<HTMLElement>("[role=menu]")!;

    firePointer(menu, "pointerdown", "touch");
    firePointer(menu, "pointerup", "touch");
    fireClick(menu);
    await settle();

    expect(document.querySelector("[role=menu]")).toBeNull();
    expect(document.querySelector("[data-dropdown-menu-overlay]")).toBeNull();
    expect(wrapper!.emitted("select")).toBeUndefined();
    expect(onUnderlying).not.toHaveBeenCalled();
  });

  it("菜单项正常选中并收起，不触发下层按钮", async () => {
    const onUnderlying = await mountMenu();
    const item = document.querySelector<HTMLElement>("[role=menuitem]")!;

    firePointer(item, "pointerdown", "touch");
    firePointer(item, "pointerup", "touch");
    fireClick(item);
    await settle();

    expect(wrapper!.emitted("select")).toEqual([["player"]]);
    expect(document.querySelector("[role=menu]")).toBeNull();
    expect(document.querySelector("[data-dropdown-menu-overlay]")).toBeNull();
    expect(onUnderlying).not.toHaveBeenCalled();
  });
});
