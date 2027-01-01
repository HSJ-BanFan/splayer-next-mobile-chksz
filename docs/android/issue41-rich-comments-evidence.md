# Issue #41 富评论接口与界面证据

基线为已合并 #38/#40 的 f2ed023f，移植参考 d2489f4a 与 d69b83f3 最终语义

## Summary

共享契约在同一提交中切换为 sort/sorts/replies；Android、Electron service/IPC/preload、插件宿主和评论界面均同步适配。推荐直接使用 99，热门 2、最新 3，通过 v2 端点的页码及服务端游标读取，楼中楼使用父评论实际线程与服务端时间游标

归一化保留主创、身份标签、图片、内嵌楼层和纯语音元数据；语音无正文仍有效，转写可展开，时长单位为毫秒。本提交不提供播放按钮。纯归一化放在 shared，两端不重复实现，Android 不引入 Electron 或 Node 运行时

界面按来源真实支持的排序连续加载，保留本地平台筛选与移动端弹窗布局。插件热门/最新仍通过旧 MusicCommentReq.type 执行，不宣称支持推荐或联网楼层。切歌、同 ID 换平台、切源、切排序、关闭重开和停用插件会使旧响应失效；首屏、追加与楼层错误均保留可重试状态

## Evidence

真实运行的改前检查在 f2ed023f 的旧 normalize 上复现三项失败：纯语音返回 null；推荐跨歌曲活动线程没有过滤；主创、图片和内嵌楼层字段缺失。改后相同三项通过。没有用合成数字替代改前结果

验证命令：pnpm install --frozen-lockfile --ignore-scripts；pnpm test:web src/platform/android/comments src/platform/android/plugin-host/comments.spec.ts electron/main/services/comments/index.spec.ts src/components/modals/MusicCommentsDialog.spec.ts；pnpm typecheck；pnpm android:build

评论行为检查为 7 files / 66 passed，连同 i18n 检查为 8 files / 81 passed，涵盖真实端点参数、99/2/3、floor 线程和时间游标、业务错误、空页结束、插件旧协议及停用后的迟到结果。界面测试使用实际 MusicCommentsDialog，边界替身只替换状态/API与基础展示组件，验证来源/排序切换、转写、图片、楼层与重试、同 ID 平台切换和停用插件隔离

独立审查补充的四项 UI 检查在 9a578736 上为 4 failed / 7 passed，修复后 11 passed：过滤后空列表仍按服务端 hasMore 与有效游标继续，一次最多自动消费三页，仍有游标时提供继续加载入口；重复或循环游标停止，原始空页不继续请求。新启用就绪的插件刷新来源，当前来源仍有效时保留选择、排序与已有评论

完整 Node/Web 类型检查与 Android web 构建通过；修改 TS/Vue 的 ESLint、全部修改文件 Prettier 与 git diff --check 通过。原生网络账号行为和 Android 运行时截图、动态行高与 60 秒/10 分钟内存样本由父任务执行集成验收，不计为本地单元测试证据

临时 .probe 不进入产品入口或提交：它实例化实际 MusicCommentsDialog、SDialog、SImg 和 SVirtualList，仅替换曲目状态及评论 API 数据边界，提供推荐/热门/最新、分页楼层、错误重试、图片、长转写及平台选择操作。before 构建加载旧界面，after 加载当前界面，两者使用相同评论夹具

## Merge Danger

影响公共评论契约及两端所有评论来源，须完整回退本提交，避免单独撤销共享类型或 IPC。未知来源沿用当前同曲匹配边界，已知 QQ/酷狗/酷我/咪咕不会转搜网易云。语音播放和游客账号验收分别由 #42 与 #39 集成完成，本提交没有修改 transport/session/nativeHTTP 或虚拟列表
