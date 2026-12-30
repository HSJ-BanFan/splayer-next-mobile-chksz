# Valid GAIN during a hard interruption

Goal: keep SPlayer paused when a current, valid AUDIOFOCUS_GAIN arrives while a real hard interruption is still active, then resume through the existing quiet policy without losing user intent

Base: `9844bf5b09cb70f888df518fcc65163628851f26`

## Evidence and boundary

The repeated device trace in `D:/99_Temp/issue32-device-recovery-20261230/harness/rounds/trace-transient-hard-repeat/recovery-logcat.txt` records accepted current GAIN at 11:24:32.972, playback_start at 11:24:32.974, and SPlayer playing at 11:24:32.978 while the peer remains in communication mode 3 with active voice output. The peer ends the hard condition at 11:24:48.088 with condition_failed=false. Polling already detects this condition; handleFocusGain clears its observation and starts without checking it

This is distinct from the original long-video recovery report. Natural-EOS and focus-peer controls passed. Permanent-GAIN and buffering ambiguity remain outside this correction

## Existing owners and shapes

- PlaybackIntent owns desiredPlay and generation; pause, stop, replacement and destruction revoke old task eligibility
- FocusRequestTracker owns current callback eligibility; GAIN gives hasAudioFocus, later LOSS removes it
- FocusWatchKind and its flags own suppression, watch/reclaim tasks and quiet timing
- NativeErrorRecoveryOwner independently owns failed-media recovery; focus observation does not revoke it
- describeSideInterruption already reports communication/call/ringtone modes, external recording and alarm activity

## Shape A: reuse SIDE_PAUSED

Keep all existing types and signatures. In handleFocusGain, record focus ownership, compute existing resume intent, then query describeSideInterruption only when playback would resume. When hard activity remains, clear only focus observation and enter pauseForSideChannel. Clearing first removes PAUSED priority and lets an existing SIDE_PAUSED instance re-arm observation. Existing SIDE_PAUSED quiet completion starts playback without another focus request

GAIN owns the focus result; SIDE_PAUSED owns the continuing hard suppression. Native error and user intent ownership stay intact. A new LOSS switches back to existing PAUSED behavior. Cancel boundaries cancel both watch and reclaim tasks through the existing intent generation

## Shape B: keep PAUSED with held focus

Keep focusInterrupted on GAIN, leave the PAUSED watch running and teach PAUSED quiet completion to skip requestAudioFocus when hasAudioFocus is already true. This touches the reclaim path as well as GAIN and mixes hard-condition suppression with the lost-focus state. Existing PAUSED timing also differs from the already established hard-interruption policy

## Choice

Choose Shape A. It changes only the GAIN decision, uses an existing hard-condition state and recovery path, and avoids a second focus request without changing timeouts, public APIs, settings or automatic resume policy. Retain debug tracing and previous intent/cancellation fixes. No fresh error handling

## Verification contract

Before production edits, actual Service/Exo tests must fail because valid GAIN sets playWhenReady during communication mode. After the fix, held hard modes keep pause, hard clear resumes once without another request, duplicate GAIN stays blocked, latest LOSS keeps its suppression, and user pause/session pause/stop/replacement/destroy cancel deferred recovery. Native error recovery remains owned independently

Run targeted service tests, full JVM tests, and isolated x86/ARM64 QA builds. Root alone drives the device and independent review. No ADB, push, PR, merge, version or release work in this delegate

## Accepted deviations

Root reviewed Shape A and accepted existing SIDE_PAUSED ownership with no new timeout or request before production changes. Implementation comparison will be recorded after verification

The implementation matches Shape A. handleFocusGain keeps its existing focus assignment and resume calculation, clears only focus observation, and uses describeSideInterruption before startPlayback. A remaining hard reason enters pauseForSideChannel. Clearing before that call removes PAUSED priority and permits a prior SIDE_PAUSED observation to restart; it never changes PlaybackIntent or NativeErrorRecoveryOwner. No new flag, task, API, constant or request was added

The 54-test Service/Exo run passes with zero failures, errors or skips. Thirteen new tests cover three hard modes, recording, alarm, repeated GAIN, later LOSS, network-error recovery and cancellation through user pause, session pause, session stop, same-ID replacement and destruction. Existing immediate transient GAIN and duck restoration tests still pass. Five hard-clear cases assert the same AudioFocusRequest after one resumed playback start

No implementation deviations require acceptance. Root's independent review and original-device retest remain separate final checks

The complete offline JVM suite also passes, 362 tests with zero failures, errors or skips. This includes the existing 349 tests plus 13 new Service/Exo tests. Scoped Prettier invocation ignores unsupported Kotlin, checks the added Markdown and leaves no formatting-only code changes. git diff --check passes. Deslop inspection retained only the GAIN guard and required Chinese method KDoc in production. The project method-comment requirement takes precedence over no-comments deletions; root owns independent correctness review of this frozen candidate
