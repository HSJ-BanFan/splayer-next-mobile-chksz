import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import STabs from "./STabs.vue";

const tabs = [
  { key: "netease", label: "WY" },
  { key: "qqmusic", label: "QM" },
  { key: "kugou", label: "KG" },
];

describe("STabs 分段样式", () => {
  it("背景胶囊随 tab 总宽撑开，横向滚动时与 tab 一起滚动", () => {
    const wrapper = mount(STabs, {
      props: { modelValue: "netease", tabs, type: "segment", round: true },
    });
    // min-w-max 让分段外框宽度取内容宽度，否则滚动容器里只剩一屏宽，胶囊与 tab 会错位
    expect(wrapper.find('[role="tablist"]').classes()).toContain("min-w-max");
    wrapper.unmount();
  });

  it("bar 样式仍按容器整宽铺满", () => {
    const wrapper = mount(STabs, { props: { modelValue: "netease", tabs, type: "bar" } });
    expect(wrapper.find('[role="tablist"]').classes()).not.toContain("min-w-max");
    wrapper.unmount();
  });
});
