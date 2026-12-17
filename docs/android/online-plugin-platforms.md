# Android 插件驱动的 QQ 音乐 / 酷狗音乐

Android 端没有 Node 运行时，QQ 音乐和酷狗音乐的官方接口都需要 native 侧实现签名算法（QQ 的 `sign`、酷狗的 `dfid`/`mid` 组合），移植成本高且容易随接口改版失效。因此这两个平台在 Android 上改为**插件驱动**：渲染层把 `apis.call("qqmusic" | "kugou", name, params)` 交给 `src/platform/android/online/plugin/` 的实现，由已安装的音源插件（`src/platform/android/plugin-host/`）返回搜索候选与播放直链，适配层只做请求映射和结构转换

网易云仍然是移植后的官方实现（见 [online.md](online.md)），两条路径互不影响

## 为什么可以这样做

| 能力            | 桌面版来源                        | Android 上的来源                                     |
| --------------- | --------------------------------- | ---------------------------------------------------- |
| 搜索（歌曲）    | 主进程 `qqmusic` / `kugou` 客户端 | 插件 `musicSearch` 动作                              |
| 播放直链        | 主进程签名请求                    | 插件 `musicUrl` 动作（含 LX 脚本的 `musicUrl` 兼容） |
| 登录 / 用户资料 | 主进程扫码登录                    | 不支持，插件自己维护登录态                           |

桌面版 `src/services/audioSource.ts` 本来就有一条“插件兜底”路径（`PLATFORM_TO_PLUGIN_SOURCE` 把 `qqmusic` 映射到 `tx`、`kugou` 映射到 `kg`）。Android 侧把这条兜底提成了主路径，同时兼容插件自己声明的 `qq` / `kugou` 源键

## 数据流

```text
pages/Search.vue
  → apis.search.qqmusic.songs({ keywords, page, limit })
  → window.api.apis.call("qqmusic", "search", params)
  → online/index.ts createOnlineApisApi() 分派
  → online/plugin/provider.ts callPluginPlatform("qqmusic", "search")
  → plugin/search.ts searchPluginPlatform()
  → plugin-host/registry.ts searchByPlugin({ pluginId, source, keyword, page, limit })
  → 插件 musicSearch 返回候选
  → candidateToQmSong / candidateToKgSong 转成渲染层类型
  → { ok: true, status: 200, body, data: body }
```

`data` 与 `body` 同时填写：`src/apis/qqmusic.ts`、`src/apis/kugou.ts` 封装读 `res.data`，而桌面版主进程的 `apis:call` 也把结果放在 `data` 里，两者保持一致

取址链路：

```text
services/audioSource.ts resolveQQMusicUrl / resolveKugouUrl
  → apis.call(platform, "song_url", { mid, mediaMid, level } | { hash, audioId, albumId, level })
  → plugin/url.ts resolvePluginMusicUrl()
  → plugin-host/registry.ts resolvePluginUrl({ pluginId, source, musicInfo })
  → 插件 musicUrl 返回 { url }
  → buildSongUrlBody() 包装成官方响应形态
```

插件返回失败时 `provider.ts` 返回 `{ status: 404, body: { code: 404, message } }`，`online/index.ts` 再包成 `{ ok: false, error, status, body }`。`audioSource.ts` 拿到失败后仍会走自己的插件兜底（`resolveByPlugin`），因此 LX 脚本能取到地址时播放不受影响；全都失败时按既有降级流程提示，不会抛未捕获异常

## 支持的 method

| method                                                                                                        | 行为                                                  |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `search`（`type=0`，单曲）                                                                                    | 插件 `musicSearch`，`limit` 上限 50，`page` 从 1 开始 |
| `song_url` / `music_url` / `song_url_v1`                                                                      | 插件 `musicUrl`，先试 320k 再退回 hq                  |
| 其他（`search` 的 `type=8/9/2`、`album`、`playlist`、`song_list`、`lyric`、`login_qr_key`、`user_detail` 等） | 返回 404 与可读原因                                   |

`search` 的 `type=8/9/2`（专辑 / 歌手 / 歌单）明确走 404 分支：插件协议只有单曲搜索，用歌曲列表冒充专辑列表会让 `src/apis/search/*` 读到 `undefined`，所以宁可返回失败。歌手、专辑与歌单详情（`artist` / `album` / `playlist` / `song_list`）已由 Android 本地官方接口实现（见 [platforms.md](platforms.md)），官方成功时不会落到插件通道；登录相关接口仍未接入

## 插件侧约定

`source` 按顺序尝试：

```text
qqmusic → "qq" → "tx"
kugou   → "kugou" → "kg"
```

`musicInfo` 同时给出各脚本常用的别名字段，避免每个插件都要自己兼容：

```json
{
  "songmid": "003OUlho2HcRHC",
  "id": "003OUlho2HcRHC",
  "songId": "003OUlho2HcRHC",
  "musicId": "003OUlho2HcRHC",
  "hash": "003OUlho2HcRHC",
  "name": "晴天",
  "singer": "周杰伦",
  "albumId": "",
  "albumName": "叶惠美",
  "interval": "04:29",
  "img": "https://y.gtimg.cn/music/photo_new/T002R300x300M000x.jpg",
  "source": "qq",
  "type": "320k",
  "meta": { "songId": "003OUlho2HcRHC", "hash": "003OUlho2HcRHC", "albumId": "" }
}
```

- 酷狗的 `hash` 是 32 位 hex，`audioId` / `albumId` 会一并透传
- `type` 固定 `320k`：LX 脚本按 `128k` / `320k` / `flac` / `flac24bit` 判断音质；插件宿主内部的 `PluginQuality` 只有 `hq` 等抽象档位，适配层先按 `320k` 传，再退回 `hq` 兼容只认抽象档位的插件
- 搜索候选的额外字段（`mid` / `mediaMid` / `hash` / `audioId` / `albumId`）会存进有上限的候选缓存（`CANDIDATE_CACHE_LIMIT = 512`，按插入序淘汰），取址时按歌曲 id 回捞，保证渲染层回传的 `Track` 只有 id 也能拼出完整 `musicInfo`

## 已知限制

- **必须先安装音源插件**：没有插件时两个平台的搜索与取址都返回 404，界面会提示失败而不是给出假数据
- **LX 脚本只能提供取址**：LX 兼容层（`docs/plugins/lx.md`）目前只接入 `musicUrl`，`lx` 脚本没有 `musicSearch`，所以用纯 LX 音源时 QQ / 酷狗只能播放已有歌曲 id 的直链，搜索会返回 404；要实现搜索需要走 `docs/plugins/source.md` 的 SPlayer 插件协议注册 `musicSearch`
- **不支持登录、收藏、歌单、排行榜、歌词接口**：这些需要官方签名接口，Android 侧不做移植，统一返回 404 与原因
- **搜索只有歌曲**：专辑 / 歌手 / 歌单搜索依赖官方接口，插件协议只有 `musicSearch`，因此返回 404
- **封面强制 https**：渲染层跑在 `https://localhost`，插件的 `http://` 封面会被当混合内容拦掉，适配层统一升级为 `https://`
- **插件返回质量不可控**：直链音质由插件决定，`320k` 只是请求档位；插件未给出 `format` / `size` 时 `song_url` 包装成 mp3 形态
- `clearSession` 对这两个平台清掉持久罐里对应域名（`qq.com` / `kugou.com`）的 cookie：provider 没有账号接口，`user_detail` / `login_*` 一律 404，界面走不到退出流程，但插件发请求同样带 `useCookies`，jar 里可能已经存下插件返回的设备类 cookie，退出登录时一并清掉才不会让下一次登录沿用旧设备会话；`openLoginWeb` / `setCookie` 直接返回不支持

## 相关文件

```text
src/platform/android/online/
├── index.ts                 platform 分派：netease 走官方实现，qqmusic / kugou 走插件
└── plugin/
    ├── provider.ts          method → 动作映射与 404 兜底
    ├── search.ts            插件候选 → QMSong / KGSong，候选缓存
    ├── url.ts               musicInfo 别名、插件取址、song_url 响应包装
    ├── normalize.ts         封面 http → https
    └── types.ts             平台常量与候选类型
```
