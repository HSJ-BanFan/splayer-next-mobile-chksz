# Issue #38 网易云请求标识与写入重放证据

2027-01-01 在独立工作树验证，关联 [Issue #38](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/issues/38)

## 范围与实现

基线为 Android v1.4.1 / `a8706f06`，上游参考 `3e381ae7`。本次对齐 Android 前台 TypeScript transport 的 weapi/EAPI 身份，不修改后台原生网易云取址客户端、游客会话、Media3 焦点或 Electron 通道

- weapi 使用 `Origin: https://music.163.com`、`x-music-web-os: web3`；主域 Referer 为 `/st/webplayer`，其他域为主域 `/`
- CSRF 同时进入加密体与 URL；空值不添加查询参数，非空值通过 `encodeURIComponent` 编码
- EAPI 默认 UA 匹配 Android，声明 pc/linux/osx/iPhone OS 时匹配对应 UA，显式 UA 优先；加密 header.os 保留同一 cookie 身份
- 修改歌单描述改用 weapi；其余写接口保留现有协议
- 写端点通过 `retry: false` 把 `singleSubmission: true` 传到原生 HTTP 插件，原生只包装这些业务体的 `isOneShot()`，让 OkHttp 不再使用同一请求体恢复、重定向或重试业务提交

共享客户端仍保持 `retryOnConnectionFailure(true)`；没有新建客户端池或 CookieJar。普通读取、下载与前后台取址没有新增标记，原有原生 HTTP 策略保留

## 改前与改后

改前在生产代码未修改时真实运行 transport 与黄金向量，得到 `4 failed | 9 passed`：主域/日志域的 weapi 头、镜像 CSRF URL、默认 Android EAPI UA 失败；weapi/EAPI 黄金向量通过。改后完整网易云测试为 `5 files / 86 passed`

| 项目                 | 改前                               | 改后                                                    |
| -------------------- | ---------------------------------- | ------------------------------------------------------- |
| weapi 请求头         | 无 Origin/web3，Referer 为请求域   | 主域与日志域规则匹配上游                                |
| CSRF URL             | 未附加 token                       | 无值、有值、中文与空格 `/+&=?#%`，两个域共 6 种组合通过 |
| 默认 EAPI            | header.os 为 android，UA 为 iPhone | Android UA，显式 UA 优先，其他 os 分支通过              |
| 歌单描述             | eapi                               | weapi                                                   |
| 完整写入体送达后断连 | 同一业务体收到 2 次，调用成功      | 同一业务体收到 1 次，调用 reject                        |

## 断连实验

使用等价于 MockWebServer 的本地 `ServerSocket` HTTP/1.1 服务，生产 `SplayerHttpClients` 的 OkHttp 版本为 5.5.1。先发 GET 预热并消费响应，复用同一连接提交写请求；服务端逐字节读完请求头与 Content-Length 指定的加密表单体，核对请求体后设置 SO_LINGER 为 0 并断开，不返回业务响应

服务端继续等待下一条连接：若发现同一请求体，则计数并返回成功；没有第二次请求时在 1 秒后结束。客户端整体超时为 3 秒。测试通过真实 `SplayerHttpPlugin.request(PluginCall)` 入口读取 bridge 参数，仅注入该插件的共享客户端并捕获 resolve/reject，不模拟 OkHttp 的网络行为

初始未修改生产代码的独立实验输出 `NETEASE_BASELINE receivedBodies=2 result=true`，证明现有链路确实重放。最终矩阵同时运行不传标记的对照组与启用标记的修复组，使用同一共享 JSON 夹具与真实 weapi/eapi 加密表单，每组均覆盖 19 个案例

脱敏原始输出见 [断连实验记录](evidence/issue38-disconnect.txt)。最终普通 GET 断连回归仍收到 2 次请求并返回成功，证明普通读取保留连接恢复。连接池与 CookieJar 的共享引用断言也通过

| 写操作                | 协议  | 未标记对照组请求次数 | 修复组请求次数 | 修复组结果 |
| --------------------- | ----- | -------------------- | -------------- | ---------- |
| 创建/删除歌单         | weapi | 每项 2               | 每项 1         | reject     |
| 增加/删除歌单曲目     | weapi | 每项 2               | 每项 1         | reject     |
| 收藏/取消收藏歌单     | weapi | 每项 2               | 每项 1         | reject     |
| 歌单改名              | eapi  | 2                    | 1              | reject     |
| 歌单描述/排序         | weapi | 每项 2               | 每项 1         | reject     |
| FM 垃圾桶/云盘删除    | weapi | 每项 2               | 每项 1         | reject     |
| 喜欢/取消喜欢歌曲     | weapi | 每项 2               | 每项 1         | reject     |
| 喜欢/取消喜欢 FM 歌曲 | weapi | 每项 2               | 每项 1         | reject     |
| 收藏/取消收藏专辑     | weapi | 每项 2               | 每项 1         | reject     |
| 收藏/取消收藏歌手     | weapi | 每项 2               | 每项 1         | reject     |

TS 矩阵使用真实端点与加密函数，逐项验证协议、请求参数、bridge 标记，另逐项注入超时和 405 风控拒绝，均只调用原生请求一次并保留错误。transport 另覆盖 403/405/500 业务错误、连接断开与超时，没有 JS 重试或网页补签

结果不明确的网络错误仍归一化为 `NeteaseRequestError` / 502，原始错误文字保留。业务失败保留既有状态归一化规则；本次没有修改登录/二维码等特殊状态码语义，也没有承诺真实平台风控放行

## 复现命令与验证

Git Bash 环境，Node 依赖独立安装；JDK 21 与 Android SDK 使用本机既有工具，不安装或操作任何设备包

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec vitest run --config vitest.config.ts src/platform/android/online/netease
pnpm typecheck
pnpm android:build
pnpm exec eslint src/platform/android/online/netease/{config,types,transport,transport.spec,writeRequests.spec,api.spec}.ts src/platform/android/online/netease/endpoints/{playlist,recommend,cloud,user,album,artist}.ts src/platform/android/plugins/http.ts
cd android
ANDROID_HOME=D:/02_Dev/Tools/android-sdk ANDROID_SDK_ROOT=D:/02_Dev/Tools/android-sdk JAVA_HOME=D:/02_Dev/Tools/Java/jdk-21 bash gradlew :app:testDebugUnitTest --no-daemon --console=plain
```

最终格式与 lint 检查覆盖本次提交的 TS、JSON、Markdown；Kotlin 使用项目既有缩进并通过 `git diff --check` 与真实 Gradle 编译。Prettier 对 Kotlin 使用 `--ignore-unknown`，不宣称其具备 Kotlin 格式器

最终结果：网易云 `5 files / 86 passed`（含 TS 黄金向量）、完整 typecheck、Android web 构建、修改文件 lint 均通过；JVM 为 `48 suites / 406 tests`，失败、错误和跳过均为 0，含 Kotlin weapi/EAPI 黄金向量、19 项写操作各自对照/修复的真实断连实验、普通 GET 恢复与共享资源回归

最后一次 JVM 构建为 `BUILD SUCCESSFUL in 1m 59s`，Android web 构建为 `built in 11.15s`。既有 Gradle 弃用提示、未提供发行签名配置提示与 Vite configLoader 提示不影响本次验证，本次没有构建或安装 APK

## 影响面与回退

主要风险是写请求已成功到达服务端但响应丢失时，调用方会得到错误，应先刷新对应业务状态再由用户决定是否重试。单次标记同时阻止需要重发请求体的 307/308 等自动跟随；真实业务域重定向兼容性尚未使用生产账号验证

按完整提交回退即可同时撤销端点策略、bridge 参数与 native 包装，避免仅回退某一层。没有修改默认分支、版本、标签、签名或发行产物。未连接生产账号进行真实写入，也未进行设备 QA；本次证据为前台 transport 测试、真实 JVM OkHttp 网络实验和构建结果
