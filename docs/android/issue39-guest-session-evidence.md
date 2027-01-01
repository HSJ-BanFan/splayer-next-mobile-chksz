# Issue #39 游客注册与账号切换隔离证据

2027-01-01 在独立工作树验证，关联 [Issue #39](https://github.com/HSJ-BanFan/splayer-next-mobile-chksz/issues/39)

## 范围与取舍

实现基线为已合入 #37/#38/#40 的 `f2ed023f`；上游参考 `3e381ae7`。仅修改 Android 网易云登录、会话与原生 Cookie 写入归属，不引入 Electron Session、Watchman 或其他平台账户架构

- 匿名 username 使用浏览器可用的 Uint8Array、现有 MD5 与 Base64 工具；XOR 摘要按原始字节计算，没有 Node crypto 或 Buffer 运行依赖
- 保留已有 32 位 deviceId 的 localStorage 键和值，注册前把同一个 deviceId 写入 native jar，username、Cookie 与 EAPI header 使用相同身份；没有按启动或登出重新生成设备 ID
- 只有明确登记的公开读取在缺少 MUSIC_U 与 MUSIC_A 时触发游客初始化，包括首页 `personalized`、`album_new`、搜索、详情、取址、歌词与评论读取；预留已协调的 `comment_floor` 名称，评论契约与端点由 #41 提供
- 登录、登出、注册自身、私有操作与未知原始路径不触发自动注册；并发共用当前 JS 代次的一个初始化任务，失败后清理，下一次读取可重试，没有后台重试定时器
- 匿名注册沿用 #38 的单次提交策略，服务端响应体 token 与仅 Set-Cookie 两条路径都将合法 MUSIC_A 写入 native jar 后更新 JS 镜像

## 凭据保留名单与代次方案

常规登出仅保留有效 `MUSIC_A` 与 `deviceId`，清除 MUSIC_U、账号 CSRF、NMTID 与其余网易云 Cookie。显式登录页、密码登录、二维码流程开始和手动账号 Cookie 写入采用干净会话。用户取消登录仍返回 canceled，随后公开读取可再次按需注册

原生清理限定 `music.163.com` 及其子域，保留 QQ 等平台和 `mail.163.com` 等非网易云音乐服务 Cookie。未改变既有加密 SharedPreferences Cookie JSON 格式；代次只保存在当前进程，重启时从 native 有效 Cookie 快照恢复镜像，旧 localStorage 账号不能恢复已经清掉的 native 登录态

native CookieJar 是代次权威：在共享 OkHttp 应用拦截器入口捕获请求归属，读取 Cookie 与写入响应 Cookie 时在同一仓库锁下校验。切换后迟到 Set-Cookie 无法写入；响应体读取完成时桥接入口再次校验代次。后台使用同一共享客户端也获得相同写入保护，连接池与 CookieJar 仍共享

同一代次内 MUSIC_U 已更新时，CookieJar 同时核对请求开始时的账号凭据，拒绝较早的游客/普通账号响应，并阻止 body token 的延迟写入。JS 也捕获本地 epoch、native generation 与请求开始时 MUSIC_U，更新镜像之前验证归属和身份；端点把已捕获归属传入 transport，避免异步切换间隙把旧请求挂到新账号

## 改前与改后实证

| 场景                  | 改前                                  | 改后                                                                    |
| --------------------- | ------------------------------------- | ----------------------------------------------------------------------- |
| 新安装公开读取        | 源码未登记匿名端点，直接业务请求      | 并发公开读取只注册一次，native jar 与 EAPI header 获得 MUSIC_A/deviceId |
| 注册失败              | 没有初始化生命周期                    | 后续请求重新注册，无永久 rejected Promise                               |
| 旧账号延迟 Set-Cookie | 无代次拦截的真实 TLS 对照组覆盖新账号 | 游客注册与普通读取都 reject，native 持久化凭据保持新账号                |
| 同代次账号更新        | 请求只按当前 jar 写回                 | 普通/游客旧响应不能覆盖新 MUSIC_U；body token 同样被拒绝                |
| 常规登出与重启        | 网易云域和镜像全部清除                | 保留合法游客与设备，删除账号与 CSRF，重启恢复有效 native 快照           |
| 显式登录取消          | 原有 canceled 语义                    | canceled 保留，干净登录流程不被游客任务占用                             |

改前公开读取行为来自基线源码核对；旧响应覆盖风险则通过最终测试中关闭新增应用拦截器的真实网络对照组复现，不把源码推断描述成设备实测

## 真实网络与确定性测试

JVM 延迟响应实验使用本地 `HttpsServer`，请求仍以 `music.163.com` 为主机，测试 DNS 解析到本机，JDK 临时生成自签 TLS 证书。服务端收到完整请求后等待测试明确完成账号切换/凭据写入，再发送 Set-Cookie；使用生产 `SplayerHttpClients` 与 CookieJar 执行请求，没有模拟 CookieJar 的响应处理。TLS 私钥只在临时目录创建，读取后删除，不提交证书或测试私钥

对照组移除新增应用拦截器：旧普通请求成功返回并把旧 MUSIC_U/CSRF 写进新账号存储。修复组保留生产拦截器：旧游客注册、旧普通请求、同代次账号建立后的游客与普通请求均拒绝，迟到 Cookie 未写入；重建客户端读取的持久化结果与当前新账号一致

TS 确定性测试覆盖固定 XOR/MD5/URL-safe Base64 向量、并发初始化、body token/仅 Set-Cookie 两种注册结果、失败恢复、稳定设备、重启恢复、常规登出、旧注册任务结束不清除新任务、晚到游客与普通响应、同代次账号更新、登录页取消与手动切换。已有 weapi/EAPI 黄金向量与 #38 写操作矩阵继续通过

一次不携带生产账号凭据的真实注册探测使用相同 browser username 与 weapi 实现，返回 HTTP 200 / code 200；响应体没有 token，Set-Cookie 返回 MUSIC_A，证实现有 32 位 deviceId 可用于新游客注册。该探测通过宿主 Node HTTP 发送，不宣称真实 Android 设备验证；body token 路径由确定性测试验证

探测与 TLS 实验脱敏输出保存于 `evidence/issue39-live-registration.json` 和 `evidence/issue39-delayed-response.txt`，只包含 Cookie 名称、状态与布尔结果，不记录凭据值

## 复现与验证

预先配置 `ANDROID_HOME`、`ANDROID_SDK_ROOT` 指向 Android SDK，`JAVA_HOME` 指向 JDK 21，使用 Git Bash 与独立 Node 依赖

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec vitest run --config vitest.config.ts src/platform/android/online
pnpm typecheck
pnpm android:build
git diff --name-only -z | xargs -0 pnpm exec prettier --check --ignore-unknown
cd android
bash gradlew :app:testDebugUnitTest --no-daemon --console=plain
```

修改 TS 文件通过 ESLint；Markdown、JSON 与 TS 通过 Prettier；Kotlin 采用既有缩进，通过真实 Gradle 编译与 `git diff --check`，不把 `--ignore-unknown` 描述为 Kotlin 格式检查

最终结果：完整 Android online 测试 `23 files / 281 passed`，完整 `pnpm typecheck` 通过，Android web 构建 `built in 20.76s`，修改文件 ESLint、Prettier 与 diff 检查通过。JVM 为 `49 suites / 420 tests`，失败、错误、跳过均为 0，`BUILD SUCCESSFUL in 4m 28s`，含 #38 原生写操作断连矩阵、共享 CookieJar 与连接池回归以及本次 14 项代次与持久化测试

## 独立审查后的补充验证

无 Set-Cookie 的响应也必须核验账号归属。原生请求 tag 现在保存已接受的 MUSIC_U，应用拦截器返回响应时和插件读取正文完成时均核验；本请求合法续期 Cookie 成功持久化后更新自身归属，避免误拒绝正常续期。JS 在异步解析完成后也核验响应自身已接受的账号身份

新增真实 TLS 无 Set-Cookie 与正文延迟实验，后者通过 OkHttp `responseBodyStart` 明确确认生产插件已开始读正文，再在同代次写入新账号并释放剩余正文。两种旧结果均应 reject；当前请求自身合法续期保持 resolve。Cookie 加密故障现在抛出明确错误，原生 bridge 不会把切换失败包装为成功，原持久数据仍可读取

TS 新增无 Cookie、异步解析期间账号变化、自身续期与切换持久化失败测试，结果计入上面的最终记录

加上正文开始门闩后，单独复跑 `:app:testDebugUnitTest --tests com.splayer.next.plugins.NeteaseSessionGenerationTest`，10 项全部通过，无失败、错误或跳过，`BUILD SUCCESSFUL in 1m 49s`

## 第二轮凭据审查修复

原生快照读取与默认登录清理现在都在桥接异常处理内，明文迁移加密失败会 reject，原存储保持不变，故障恢复后可以重试。已有密文无法解密或 JSON 不可读时明确报错，游客设备写入不会把不可读仓库当成空数据覆盖，其他平台 Cookie 密文也保留

TS 在请求加密完成后再次比较开始时的 MUSIC_U；native 在实际装载 Cookie 前校验请求账号归属，同代次账号变化时拒绝请求。测试分别延迟 TS 加密与 native 装载 Cookie 前的拦截环节，验证失效请求没有进入 native 发送或 DNS 解析

Cookie 持久化改用 `SharedPreferences.Editor.commit()` 并检查布尔返回值，失败不会报告已保存或登出成功。该检查会同步执行存储提交，主要增加账号切换与响应 Cookie 写入的磁盘等待；本次未测量真实设备磁盘延迟，也不把内存版 SharedPreferences 故障注入说成真实磁盘故障。实验覆盖加密失败、解密失败和提交返回 false 三种明确失败路径

e14a9 的 CI Android 单测失败来自既有 `FocusRecoveryServiceTest` 的 Robolectric `MavenArtifactFetcher` 下载 IOException，服务套件初始化失败；其余测试完成，没有游客 TLS 或 keytool 错误。该次失败保留记录，不修改无关测试或 SDK 下载配置，新 HEAD 重新接受完整 CI 验证

## Merge Danger 与回退

游客初始化是公开读取的前置步骤，注册失败会向调用方明确返回错误，下一次读取可以重新尝试；不承诺解决所有风控。账号切换后的在途网易云请求会明确失败，调用方应使用当前会话重发读取；写操作仍保持 #38 的单次提交策略

整体回退本提交可同时撤销匿名端点、会话归属参数和 native 拦截器。既有 Cookie 存储格式及 deviceId 键未迁移，旧版本可以读取现有持久化数据；无需清除用户数据。没有生产账号写操作、设备安装、默认分支合并或发版动作，设备 QA 由父 agent 统一执行
