# Buffer-safe focus recovery

Goal: prevent video buffering from causing automatic focus takeover, preserving explicit play, cancellation and current-GAIN hard guards

## Evidence

- Base b7c1671c, RED-only commit a1352210. Before production changes, permanentBufferSilenceNeverRequestsFocus failed after 30 seconds with expected 1 system request but actual 2. The counting AudioManager delegates original Robolectric behavior and counts reused requests too
- Independent-review REDs reproduced duck automatic replacement failing to resume on current GAIN and manual Play during pending load being forwarded with userInitiated=false instead of true. Both regressions now pass
- Final full JVM run passed 363 tests, including 65 real-service focus tests. Current-GAIN hard-mode, recording, alarm, stale-request, cancellation, network, media-transition and captured-task regressions remain covered
- Related renderer tests passed 116 cases across five files. After tying pending manual Play to loadToken, its complete 28-case module passed again. Full node/web typecheck and scoped ESLint passed
- Android web build and isolated debug APK build use com.splayer.next.agenttest. Version remains 1.3.2, code 17. x86, x86_64 and ARM64 artifacts and complete command logs are saved under D:/99_Temp/issue32-buffer-recovery-20261230/build
- No worker ADB, protected-package operations, PR, push or publication. Root owns device evidence and frozen-head independent review

## Behavior

The service blocks requests after LOSS, transient loss, duck and initial automatic load without current focus. Only accepted current GAIN or explicit Play/point-selection grants authority. Clearing observations, automatic reload, stop, pause, mode changes, foreground, network and error skip do not grant it. COEXIST may continue without requesting; hard interruption observation remains active

Renderer userInitiated defaults false at native IPC. Manual selection and Play stamp it; natural repeat, next, error skip, tag-write recovery, recognition and startup restore do not. The first load attempt consumes manual origin. A separate single pending manual Play is tied to current load, track and intent revision and is consumed or canceled at first completion. Android replacement keeps already-held focus by omitting the premature generic Stop. Native ready/play accepted state corrects renderer optimism

## Merge danger

Permanent LOSS removes the old system request. If the peer ends without returning a current GAIN, SPlayer stays paused until manual Play, including the previous Bilibili natural-EOS path. Cold startup automatic restore loads paused even when startup autoplay is enabled. Duck stays suppressed until current GAIN or explicit Play. These intentional tradeoffs prevent buffer takeover and are stated in the four locale descriptions and Android playback documentation

The change uses existing permissions and is reversible by reverting the functional commit. No persistence migration, version change or package identity change applies to normal builds. Slow manual URL resolution can complete after a later LOSS; userInitiated records the initiating user command, not a new native authority-generation protocol
