# Android 上的 QQ 音乐与酷狗

Android 端没有 Node 运行时，桌面版放在主进程的 QQ 音乐与酷狗实现无法复用，因此在渲染层用纯 TypeScript 重写了一份等价实现：

```
src/platform/android/online/qqmusic/   config / crypto / request / song / endpoints{search,songUrl} / api
src/platform/android/online/kugou/     config / crypto / request / endpoints{search,songUrl} / api
```

两条链路都经 `src/platform/android/online/index.ts` 的 `createOnlineApisApi` 分发，渲染层仍用 `window.api.apis.call("qqmusic" | "kugou", name, params)`。协议与参数取自桌面版 `electron/main/apis/qqmusic/**` 与 `electron/main/apis/kugou/**`，字段规则逐字对齐。

## 和桌面版的关键差异

| 依赖          | 桌面版用法                                       | Android 上的做法                                                                                       |
| ------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `node:crypto` | 搜索签名用的 SHA-1、各类 MD5                     | `online/crypto/md5.ts` + 手写 `qqmusic/crypto.ts` 的 SHA-1（仓库原本没有 SHA-1）                       |
| 会话 Cookie   | 主进程数据库读取 `qm_keyst` / `token` / `userid` | 原生插件只有 `request / clearCookies / setCookies / openNeteaseLogin`，**读不到 cookie**，因此一律匿名 |
| `dfid` 注册   | `r_register_dev` 返回二进制并 AES 解密           | 插件只回字符串响应体，无法可靠处理二进制，固定 `dfid: "-"`                                             |
| gzip          | 显式声明 `Accept-Encoding: gzip`                 | 不声明，交给 OkHttp 透明解压                                                                           |
| 网络出口      | 主进程 `fetch`                                   | `httpPlugin`（OkHttp + 持久 CookieJar），WebView 的 `fetch` 会被 CORS 拦                               |

## 平台能力对照

| 平台    | 能否匿名                                     | 需要的凭证                                                                              | 搜索接口                                                                                                                           | 取址接口                                                 | 音质档位                                                                              |
| ------- | -------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| QQ 音乐 | 可以，匿名可搜索并可取付费曲目以外的免费直链 | 匿名不需要；`qm_keyst`/`qqmusic_key` + `uin` 才可能拿到会员与无损，Android **尚未接入** | `POST musics.fcg?sign=`（`DoSearchForQQMusicLite`），四分类                                                                        | `POST musicu.fcg` 的 `music.vkey.GetVkey` / `UrlGetVkey` | `AI00.flac` hi-res、`F000.flac` lossless、`M800.mp3` hq、`M500.mp3` sq、`C400.m4a` lq |
| 酷狗    | 可以，匿名可搜索并可取免费曲目               | 匿名不需要；会员曲需要 `token` + `userid`（概念版参数），Android **尚未接入**           | `mobilecdn .../v3/search/song`，失败兜底 `songsearch .../song_search_v2`；专辑/歌手/歌单走网关 `/v1/search/{album,author,special}` | 网关 `/v5/url`（需 `key` 签名）                          | `128`、`320`、`flac`、`high`（hi-res）                                                |

歌手、专辑与歌单详情接口由本地官方实现提供：QQ 音乐 `artist` 走 `GetSingerSongList` 与 `get_singer_album`，`album` 走 `AlbumSongList/GetAlbumSongList`，`song_list` 走 `c.y.qq.com` 歌单 JSONP 接口；酷狗 `artist` 先解析 `author_id` 再拉取 `/kmr/v3/author`、`/kmr/v1/audio_group/author` 与 `/kmr/v1/author/albums`，`album` 走 `/kmr/v2/albums` 与 `/v1/album_audio/lite`，`playlist` 先解析 `global_specialid` 再拉取 `/pubsongs/v2/get_other_list_file_nofilt`

## QQ 音乐

搜索必须发到 `https://u.y.qq.com/cgi-bin/musics.fcg?sign=...`，签名算法与桌面版一致：

```
hash   = sha1_hex(实际发送的 JSON 字符串)
prefix = hash[23,14,6,36,16,7,19]
suffix = hash[16,1,32,12,19,27,8,5]
middle = base64(20 字节掩码 与 hash 逐字节异或)[去掉 /+=]
sign   = ("zzc" + prefix + middle + suffix).toLowerCase()
```

签名对**实际发送的字节**敏感，因此 `request.ts` 只序列化一次，同一个字符串既发送也参与签名。搜索用概念版客户端标识（`tmeAppID: "qqmusiclight"`、`cv/v: "1003006"`），`type` 0/8/9/2 分别映射上游 `search_type` 0/2/1/3，字段落在 `item_song` / `item_album` / `singer` / `item_songlist`。

取址按 `filename` 前 `AI00/F000/M800/M500/C400` 逐档查询 `midurlinfo`，`purl` 非空即命中，`sip` 缺省 `https://isure.stream.qqmusic.qq.com/`；CDN 地址统一升级为 https 并消掉重复斜杠，避免 WebView 混合内容拦截。

## 酷狗

公开接口无需签名：单曲搜索先用 `mobilecdn`（字段带 `320hash`、`sqhash`、`hires_hash` 与 `trans_param.union_cover`），失败或空结果再退到 `songsearch`（更旧的字段集）。

需要签名的走 `https://gateway.kugou.com`，参数固定带 `dfid="-"`、`mid`（GUID 的 MD5 转十进制）、`uuid="-"`、`appid=1005`、`clientver=20489`、`clienttime`，再补 `signature = md5(盐 + 排序键值拼接 + data + 盐)`；搜索类接口另加 `x-router: complexsearch.kugou.com`，取址加 `x-router: trackercdn.kugou.com`。

取址的 `key = md5(hash + 盐 + appid + mid + userid)`（匿名 `userid` 为 0），按 `high → flac → 320 → 128` 从偏好档位向下逐档请求，`url`/`backup_url` 非空且 `extName` 不是 `mp4` 才算命中。

## 失败语义

| 场景                 | 上游表现             | Android 处理                                                                                                |
| -------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------- |
| QQ 无版权 / 需会员   | 所有候选 `purl` 为空 | `song_url` 返回 `code: 403` 与「无法获取播放链接，可能需要会员或无版权」，渲染层映射到 `URL_RESOLVE_FAILED` |
| QQ 风控 / 接口不可用 | 非 2xx 或响应非 JSON | 返回 `code: 502`，不再抛出                                                                                  |
| 酷狗无权益           | `errcode` 非 0       | 网关层抛 `PlatformRequestError`，由 `online/index.ts` 捕获后转插件                                          |
| 酷狗全部档位落空     | `url` 为空或只有 mp4 | 返回非 200 的 `code` 与上游说明                                                                             |
| 平台不支持该接口     | 本地未注册           | 抛「Android 暂不支持该接口：xxx」，再交给插件                                                               |

`online/index.ts` 的顺序是**官方优先、插件兜底**：官方拿到 200 就直接返回；官方报错或未实现时才调 `callPluginPlatform`，两边都失败时返回「官方原因；插件：原因」。因此装了音源插件的用户仍能靠插件补齐会员曲目，而没装插件的用户至少能搜到并播放免费曲。

Android 分发版本随安装包内置开源插件 `chksz.splayer-source`（见 `src/platform/android/builtin-plugins/`），安装后默认启用，可在设置 → 插件中停用；它的 `musicUrl`/`musicSearch`/`musicLyric`/`musicPic` 与 LX 脚本共用同一套插件宿主能力。

## 搜索页平台 tab

`src/platform/capabilities.ts` 的 `searchablePlatforms` 在 Android 上已包含 `qqmusic` 与 `kugou`，搜索页因此多出两个内置 tab，简称取 `src/pages/search/aliases.ts` 的 `PLATFORM_SHORT_NAME`：`QM`、`KG`（与 `WY / KW / MG` 不冲突，别名表里 `tx → QM`、`kg → KG` 也已经指向它们，无需额外去重规则）。

与桌面端一致，内置平台 tab 始终保留，插件不再顶替同名内置平台：只要有插件声明了 `musicSearch`，切换条末尾就追加一个独立的插件入口，选中后通过下方下拉框选择具体插件音源再搜索。搜索页排序/隐藏偏好同样覆盖这个插件入口。

插件取址按请求的 `level` 音质档位（`lq` / `sq` / `hq` / `lossless` / `hi-res`）调用 `musicUrl`，未指定时默认 `hq`；官方平台请求和插件音源各自按自己的降级链处理不可用音质。

## 测试

```
corepack pnpm vitest run --config vitest.config.ts src/platform/android/online/qqmusic src/platform/android/online/kugou
```

覆盖签名（含桌面版 `request.spec.ts` 的签名向量）、参数拼装、四分类搜索映射、取址降档与错误分类；原生 HTTP 插件在测试里被打桩，因此断言的是协议层而不是网络。
