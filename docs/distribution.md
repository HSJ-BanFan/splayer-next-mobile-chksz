# 公开分发检查单

本仓库（<https://github.com/HSJ-BanFan/splayer-next-mobile-chksz>）是基于 [SPlayer-Next-Mobile](https://github.com/LiuyeStudio/SPlayer-Next-Mobile) 的社区分发版本，内置开源音源插件 `chksz.splayer-source` 并包含网易云心动模式。公开分发前请逐项确认：

## 发布配置

- [x] 包名与显示名按发布者决定保持不变：`applicationId` / `namespace` 为 `com.splayer.next`，应用展示名沿用 `SPlayer-Next-Mobile`（`package.json` 的 `productName` 与 `vite.config.android.ts` 的 `ANDROID_REPO_NAME`）。签名改为自有密钥后，已安装上游官方包的设备需先卸载才能安装。
- [x] `package.json` 的 `repository` / `bugs` / `homepage`、`vite.config.android.ts` 默认的 `ANDROID_REPO_URL` 与 `src/apis/github.ts` 的仓库标识均已指向 `HSJ-BanFan/splayer-next-mobile-chksz`；`ANDROID_REPO_URL` / `ANDROID_REPO_NAME` 仍支持构建时用环境变量覆盖。
- [x] 关于页社区入口已更新为 GitHub 仓库、问题反馈、`chksz.splayer-source` 插件仓库、上游 Android 仓库与第三方声明；移除了与社区构建无关的上游官网、QQ 群与工作室入口。
- [x] README 徽章与安装说明已指向本仓库 Releases；移除了写死旧版本号的上游镜像下载表，改为 Releases 直链与可选加速前缀的通用说明。
- [x] README、关于页与 `THIRD_PARTY_NOTICES.md` 已声明社区构建，不隶属、不代表 SPlayer-Dev / LiuyeStudio。
- [x] 保留 `LICENSE`（AGPL-3.0）、上游版权声明、`THIRD_PARTY_NOTICES.md` 与 `licenses/chksz.splayer-source.LICENSE`；修改处按 AGPL-3.0 要求显著标识。

## 签名与发布

- [x] 已在本地生成自有发布密钥库 `android/app/splayer-release.keystore`（RSA 4096、PKCS12、别名 `splayer`），并在 `android/keystore.properties` 中配置随机口令；两个文件均被 `.gitignore` 忽略，未纳入版本库。
- [ ] 请将 `android/app/splayer-release.keystore` 与 `android/keystore.properties` 离线备份到安全位置；丢失后将无法发布可覆盖升级的新版本，泄露后他人可伪造同包名安装包。
- [ ] **不要**把 `keystore.properties`、`.keystore`、`.jks`、密码或任何 API Key 提交到仓库或打进 APK。
- [ ] 后续发版递增 `android/app/build.gradle` 的 `versionCode` 与 `versionName`，保持签名与 `applicationId` 一致以支持本仓库版本覆盖安装。
- [ ] 发布 APK 时同时提供对应源码（本仓库的 tag/commit）与 `THIRD_PARTY_NOTICES.md`。

## 自动发布（GitHub Actions）

`.github/workflows/android-release.yml` 在推送 `v*` 标签时自动构建签名 release APK，并把 APK、`SHA256SUMS.txt`、`THIRD_PARTY_NOTICES.md`、`LICENSE` 与插件许可上传到同名 GitHub Release（Release 已存在则覆盖附件）。在 Actions 页手动触发时只构建并上传 artifact，不发布 Release。

首次启用前需在仓库 Settings → Secrets and variables → Actions 配置以下 Secrets（**不要**提交到仓库）：

| Secret                      | 内容                                                       |
| --------------------------- | ---------------------------------------------------------- |
| `ANDROID_KEYSTORE_BASE64`   | `android/app/splayer-release.keystore` 的 Base64（单行）   |
| `ANDROID_KEYSTORE_PASSWORD` | `android/keystore.properties` 中的 `storePassword`         |
| `ANDROID_KEY_ALIAS`         | `android/keystore.properties` 中的 `keyAlias`（`splayer`） |
| `ANDROID_KEY_PASSWORD`      | `android/keystore.properties` 中的 `keyPassword`           |

可在 Git Bash 中从本机文件直接写入仓库 Secrets，避免口令出现在命令行历史上：

```bash
gh secret set ANDROID_KEYSTORE_BASE64 -R HSJ-BanFan/splayer-next-mobile-chksz \
  < <(base64 -w0 android/app/splayer-release.keystore)
grep '^storePassword=' android/keystore.properties | cut -d= -f2- \
  | gh secret set ANDROID_KEYSTORE_PASSWORD -R HSJ-BanFan/splayer-next-mobile-chksz
grep '^keyAlias=' android/keystore.properties | cut -d= -f2- \
  | gh secret set ANDROID_KEY_ALIAS -R HSJ-BanFan/splayer-next-mobile-chksz
grep '^keyPassword=' android/keystore.properties | cut -d= -f2- \
  | gh secret set ANDROID_KEY_PASSWORD -R HSJ-BanFan/splayer-next-mobile-chksz
```

推送标签后工作流会以 `package.json` 的版本号为 APK 命名（`SPlayer-Next-<version>-<abi>.apk`），并校验签名与对齐。

## 许可与合规

- [ ] `THIRD_PARTY_NOTICES.md`、`licenses/chksz.splayer-source.LICENSE` 随仓库与发布说明一起提供
- [ ] 内置插件脚本与 `src/platform/android/builtin-plugins/README.md` 记录的版本/来源一致，未擅自修改脚本内容；更新流程见该 README
- [ ] 应用内用户协议与隐私政策（`src/i18n/locales/*.json` 的 `agreement` 区块、`shared/constants/agreement.ts` 的版本号）以及 `docs/agreement.md`、`docs/privacy.md` 对内置插件、第三方请求和 API Key 本地保存的披露与实际行为一致
- [ ] 不引导用户配置共享 API Key，不暗示 ChKSz、网易云、QQ 音乐、酷狗、酷我、咪咕或上游项目对本项目的背书

## 构建与验证

- [ ] 安装依赖：`pnpm install --frozen-lockfile`
- [ ] 格式化与静态检查：`pnpm prettier --check .`、`pnpm lint`
- [ ] 类型检查与测试：`pnpm typecheck`、`pnpm test`（Node 测试 + Vitest）
- [ ] 前端 Android 产物：`pnpm android:build`
- [ ] 同步原生工程并构建调试包：`pnpm android:sync`，然后 `cd android && ./gradlew :app:assembleDebug`
- [ ] 真机验收（安装、搜索、官方优先/插件回退、插件设置与冷启动 Key 保留、心动模式进入/续推/退出恢复、后台播放）
- [ ] 如发布签名包，执行 `./gradlew :app:assembleRelease` 并在真机验证覆盖安装与升级

## 待完成

- [x] 在 GitHub 创建仓库 `HSJ-BanFan/splayer-next-mobile-chksz` 并推送 `main` 分支（本地 `origin` 指向新仓库，上游保留为 `upstream`）
- [x] 创建首个 GitHub Release `v1.2.2-community` 并上传各 ABI APK 与校验值
- [ ] 配置 `android-release.yml` 所需的 4 个签名 Secrets 并验证自动发布流程
- [x] 在 Android SDK platform 37 环境完成 Gradle 编译与签名包构建（`assembleRelease` 成功，已通过 `apksigner` / `zipalign` 校验）
- [ ] 真机安装与功能验收（安装、搜索、官方优先/插件回退、插件设置与冷启动 Key 保留、心动模式进入/续推/退出恢复、后台播放）
