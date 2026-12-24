import { defineComponent, h, provide } from "vue";
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import SButton, { type SButtonProps } from "./SButton.vue";
import SLoading from "./SLoading.vue";
import { compactButtonKey } from "./buttonDensity";

/** 渲染带或不带设置页密度的按钮，用于对比实际 DOM 类与内联尺寸 */
const renderButton = (props: SButtonProps, compact?: boolean) =>
  mount(
    defineComponent({
      setup() {
        if (compact !== undefined) provide(compactButtonKey, compact);
        return () => h(SButton, props, { default: () => "操作" });
      },
    }),
    { global: { components: { SLoading } } },
  ).get("button");

describe("SButton compact settings density", () => {
  it("keeps desktop button preset sizes when no scope is provided", () => {
    const medium = renderButton({ size: "medium" });
    expect(medium.classes()).toEqual(
      expect.arrayContaining(["h-9", "px-3.5", "gap-1.5", "rounded-1.5"]),
    );

    const small = renderButton({ size: "small" });
    expect(small.classes()).toEqual(expect.arrayContaining(["h-8", "px-2.5", "gap-1.5"]));
  });

  it("uses 32/28/22px normal presets inside the Android settings scope", () => {
    const medium = renderButton({ size: "medium" }, true);
    expect(medium.classes()).toEqual(
      expect.arrayContaining(["h-8", "px-3", "gap-1", "rounded-1.5"]),
    );
    expect(medium.classes()).not.toContain("h-9");

    const small = renderButton({ size: "small" }, true);
    expect(small.classes()).toEqual(expect.arrayContaining(["h-7", "px-2.5", "gap-1"]));
    expect(small.classes()).not.toContain("h-8");

    const tiny = renderButton({ size: "tiny" }, true);
    expect(tiny.classes()).toEqual(expect.arrayContaining(["h-5.5", "px-1.5", "gap-1"]));
    expect(tiny.classes()).not.toContain("h-6");
  });

  it("keeps circle and numeric sizes bounded inside the compact scope", () => {
    const circle = renderButton({ size: "medium", circle: true }, true);
    expect(circle.classes()).toEqual(expect.arrayContaining(["w-8", "h-8", "rounded-full"]));

    const desktopNumeric = renderButton({ size: 34 });
    expect(desktopNumeric.element.style.height).toBe("34px");
    expect(desktopNumeric.element.style.paddingLeft).toBe("11.9px");

    const compactNumeric = renderButton({ size: 34 }, true);
    expect(compactNumeric.element.style.height).toBe("32px");
    expect(compactNumeric.element.style.paddingLeft).toBe("12px");
  });

  it("does not compact buttons outside the provider tree", () => {
    const button = renderButton({ size: "medium" }, false);
    expect(button.classes()).toEqual(expect.arrayContaining(["h-9", "px-3.5", "gap-1.5"]));
  });
});
