# 更新说明 HTML 显示修复验证

验证日期：2027-01-01

Android 优先读取 GitHub Releases Atom 源，说明已经是解码后的 HTML；原渲染器再次转义 HTML，导致弹窗直接显示 `<h1>`、`<blockquote>`、`<li>` 等标签。修复统一渲染 Markdown 和 HTML，经 DOMPurify 白名单净化后保留标题、段落和列表，链接与图片仍限制为无凭据的 HTTP(S) 地址

## 前后对比

| 修复前                                         | 修复后                                        |
| ---------------------------------------------- | --------------------------------------------- |
| ![修复前](./evidence/release-notes-before.png) | ![修复后](./evidence/release-notes-after.png) |

截图使用 Electron 44.10.1 / Chromium、384×850 视口和真实 `UpdateDialog`、`SDialog` 及项目样式；更新状态使用用户截图中的发布内容构造。截图在同步 v1.5.0 主分支前采集，因此当前版本标签仍显示 v1.4.1

- 修复前：标题节点不存在、列表项为 0、HTML 标签作为文字显示
- 修复后：标题为 `SPlayer-Next v1.5.0`、3 个列表项、无标签文字、无横向溢出，弹窗及底部按钮完整位于视口内
- Chromium 实测脚本、SVG、事件处理器和 `javascript:` 链接未进入生成的 DOM

## 自动验证

Atom → 实际弹窗的回归测试在修复前失败于 `expect(notes.find("h1").exists()).toBe(true)`，结果为 `false`；修复后以下 5 个测试文件、82 项测试全部通过

```bash
pnpm exec vitest run --config vitest.config.ts src/utils/release-notes.spec.ts src/components/modals/UpdateDialog.spec.ts src/apis/github.spec.ts src/platform/android/core/update-api.spec.ts src/stores/update.spec.ts
pnpm typecheck
pnpm android:build
```

类型检查、Android Web 构建、变更文件的 ESLint 和 Prettier 检查均通过。净化与弹窗测试单独使用 jsdom，避免 happy-dom 的 HTML 解析差异影响安全断言；其他测试保留原有环境

## 内存与验证边界

隔离弹窗渲染后 60 秒，通过 `app.getAppMetrics()` 采样进程工作集；前后分别创建渲染窗口，复用同一 Electron 主进程

| 进程    | 修复前 | 修复后 |
| ------- | -----: | -----: |
| Browser | 101 MB | 105 MB |
| GPU     |  96 MB | 100 MB |
| Utility |  58 MB |  58 MB |
| Tab     | 129 MB | 134 MB |

以上为开发模式下单次隔离组件样本，不代表整款应用或 Android 真机的长期内存表现。本次未安装 APK 到手机
