package com.splayer.next.plugins.quickjs

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * PR-2A QuickJS 冒烟验证器 JVM 离线单元测试
 *
 * 通过 `quickjs-kt-jvm` 提供的桌面原生库直接在 JVM 单测中运行真实 QuickJS 引擎，
 * 验证内置 `chksz.splayer-source.js` 加载注册、LX 占位兼容与超时中断能力
 */
class QuickJsSmokeHarnessTest {

    @Test
    fun evaluatesDefaultChkszApproximation() {
        QuickJsSmokeHarness().use { harness ->
            val result = harness.evaluateSmokeBlocking()
            assertTrue("应返回 QuickJS 版本号", result.quickJsVersion.isNotBlank())
            assertEquals(listOf("wy", "tx", "kg"), result.registeredSources)
            assertEquals(
                listOf("musicUrl", "musicSearch", "musicLyric", "musicPic"),
                result.registeredActions,
            )
            assertEquals(1, result.registeredSettingsCount)
            assertEquals("ok", result.evalResult)
            assertTrue("已用内存应大于 0", result.memoryUsedBytes > 0L)
        }
    }

    @Test
    fun evaluatesBundledChkszSourceScript() {
        val chkszFile = resolveChkszSourceFile()
        assertTrue("未找到内置插件源码: ${chkszFile.absolutePath}", chkszFile.isFile)
        val source = chkszFile.readText(Charsets.UTF_8)

        QuickJsSmokeHarness().use { harness ->
            val result = harness.evaluateSmokeBlocking(
                scriptSource = source,
                fileName = chkszFile.name,
            )
            assertEquals(listOf("wy", "tx", "kg"), result.registeredSources)
            assertEquals(
                listOf("musicUrl", "musicLyric", "musicPic", "musicSearch"),
                result.registeredActions,
            )
            assertTrue("ChKSz 应声明配置项", result.registeredSettingsCount > 0)
        }
    }

    @Test
    fun evaluatesLxShimCompatibilitySmoke() {
        val lxScript = """
            lx.send(lx.EVENT_NAMES.inited, {
              sources: {
                wy: { name: "lx-wy", actions: ["musicUrl"], qualitys: ["128k", "320k"] }
              }
            });
            "lx-ok";
        """.trimIndent()

        QuickJsSmokeHarness().use { harness ->
            val result = harness.evaluateSmokeBlocking(
                scriptSource = lxScript,
                fileName = "lx-smoke.js",
            )
            assertEquals(listOf("wy"), result.lxInitedSources)
            assertEquals("lx-ok", result.evalResult)
        }
    }

    @Test
    fun interruptsRunawayScriptViaQuickJsTimeout() = runBlocking {
        QuickJsSmokeHarness().use { harness ->
            val interrupted = harness.verifyInterruptLimit(timeoutMs = 150L)
            assertTrue("死循环脚本必须被 QuickJS 原生中断打断", interrupted)
        }
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsCookieEnabledBudget() {
        QuickJsSandboxBudget(allowCookies = true)
    }

    /**
     * 定位仓库内真实内置的 `chksz.splayer-source.js` 文件
     *
     * @returns 指向内置插件文件的 File 对象
     */
    private fun resolveChkszSourceFile(): File {
        val relPath = "src/platform/android/builtin-plugins/chksz.splayer-source.js"
        val repoRoot = System.getProperty("splayer.repoRoot")
        if (!repoRoot.isNullOrBlank()) {
            val candidate = File(repoRoot, relPath)
            if (candidate.isFile) return candidate
        }
        return listOf(File("."), File(".."), File("../.."))
            .map { File(it, relPath) }
            .firstOrNull { it.isFile }
            ?: File(relPath)
    }
}
