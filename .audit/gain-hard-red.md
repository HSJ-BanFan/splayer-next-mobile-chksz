# Valid GAIN regression before the fix

Base production code is `9844bf5b09cb70f888df518fcc65163628851f26`. This commit adds tests only; production behavior is unchanged

The actual Service/Exo suite runs with Java 21, the existing Android SDK, Robolectric SDK 35, and isolated QA application ID

```bash
cd android
./gradlew :app:testDebugUnitTest --tests com.splayer.next.plugins.FocusRecoveryServiceTest -PqaApplicationId=com.splayer.next.agenttest --offline --no-daemon --console=plain
```

The final red run reports `54 tests completed, 13 failed`. All 41 inherited service tests pass. The new communication, call and ringtone cases fail with `java.lang.AssertionError: 有效 GAIN 不应越过仍在生效的硬音频模式`. Recording fails with `有效 GAIN 不应越过外部录音`, and alarm fails with `有效 GAIN 不应越过闹钟播放`

The cancellation cases observe `expected:<1> but was:<2>` playback starts because GAIN already resumed before pause, stop, replacement or destruction. Repeated GAIN, later LOSS and native-error ownership tests also fail under this same premature start. These checks use actual service-created ExoPlayer and MediaSession instances, without audio-output mocks or a device

The log and complete XML are saved in the root run's `gain-fix-build/red-service.log` and `gain-fix-build/red-test-results`. The preceding device trace independently establishes accepted current GAIN while communication mode and voice output remain active
