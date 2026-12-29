# Issue #32 焦点时序诊断

此目录用于显式运行尚未修复的缓冲安全契约与公开音频信号反例。它不在正常 Android 测试源码集内，不生成新的候选 APK，也不改 c02 的生产逻辑

诊断通过生产 `SplayerPlaybackService.onCreate`、实际 ExoPlayer / MediaSession、焦点监听与定时器驱动行为。测试 Shadow 按固定 API 35 AOSP 的普通 GAIN 抢占、锁定拥有者排队及活跃配置过滤规则建模系统部分。Shadow 的拥有者字段仅供测试观察，应用不能查询它。模拟结果不等于实际 Binder、AudioService、B 站或音频输出验证

普通媒体请求 GAIN 时，允许延迟焦点不能避免抢占。零活跃输入可以对应仍在缓冲的拥有者或已释放的拥有者。已观测发声后的 700ms 静默重申也可能抢占再次缓冲的对端。API 35 参考框架会过滤 clientVolume 静音轨；测试单独保留可控 isMusicActive 为真的影响，没有把系统 dump 当成普通应用返回的配置列表

从仓库根目录进入 `android/` 后运行：

```bash
ANDROID_HOME='D:/02_Dev/Tools/android-sdk' bash gradlew :app:testDebugUnitTest \
  --tests com.splayer.next.plugins.FocusTimingServiceTest \
  -PqaApplicationId=com.splayer.next.agenttest --offline --no-daemon --max-workers=1 --console=plain \
  '-Dorg.gradle.jvmargs=-Xmx768m -XX:MaxMetaspaceSize=384m' '-Dorg.gradle.parallel=false' \
  -I ../.agents/diagnostics/issue32-focus-timing/diagnostic.init.gradle
```

预期为 10 项诊断、1 项缓冲安全断言失败、0 错误。该红灯明确代表当前未满足的行为要求，不是测试设置错误。其余通过项用于确认当前行为和歧义，不能称为产品修复成功。不要把此诊断入口接入普通 CI 的绿色门禁

正常 `:app:testDebugUnitTest` 不加载此 init script，测试数量以当前分支的常规套件输出为准。原始 c02 诊断与临时不 armed 永久后台兜底实验的 XML 和源码快照分别保存；临时实验已回滚，不能当作选定修复
