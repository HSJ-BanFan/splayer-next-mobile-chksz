package com.splayer.next.plugins.quickjs

import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * PR-2A QuickJS 真机/模拟器离线仪器测试
 *
 * 验证 Android ABI 上 `libquickjs.so` 的加载、脚本求值与超时中断行为，不依赖外部网络
 */
@RunWith(AndroidJUnit4::class)
class QuickJsSmokeInstrumentedTest {

    @Test
    fun loadsNativeQuickJsAndEvaluatesSmokeScript() {
        QuickJsSmokeHarness().use { harness ->
            val result = harness.evaluateSmokeBlocking()
            assertTrue("Android 端应返回 QuickJS 版本号", result.quickJsVersion.isNotBlank())
            assertEquals(listOf("wy", "tx", "kg"), result.registeredSources)
            assertEquals(
                listOf("musicUrl", "musicSearch", "musicLyric", "musicPic"),
                result.registeredActions,
            )
            assertEquals("ok", result.evalResult)
        }
    }

    @Test
    fun interruptsInfiniteLoopOnAndroid() = runBlocking {
        QuickJsSmokeHarness().use { harness ->
            assertTrue(harness.verifyInterruptLimit(timeoutMs = 150L))
        }
    }
}
