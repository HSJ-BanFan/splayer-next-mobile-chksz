package com.splayer.next.plugins

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 更新状态版本解析与比较单测
 *
 * 覆盖安装完成后根据文件名版本判断是否已升级成功，以及取消安装后回退到可重试状态的前置判断
 */
class UpdateStateTest {
    /**
     * 从发布脚本约定的安装包文件名里解析版本号
     */
    @Test
    fun parsesVersionFromFileName() {
        assertEquals("1.2.6", versionFromUpdateFileName("SPlayer-Next-1.2.6-arm64-v8a.apk"))
        assertEquals("1.10.0", versionFromUpdateFileName("splayer-next-1.10.0-universal.apk"))
        assertNull(versionFromUpdateFileName("random.apk"))
        assertNull(versionFromUpdateFileName(null))
    }

    /**
     * 比较已安装版本与安装包目标版本
     */
    @Test
    fun comparesInstalledVersionWithTarget() {
        assertTrue(isInstalledVersionAtLeast("1.2.6", "1.2.5"))
        assertTrue(isInstalledVersionAtLeast("1.2.6", "1.2.6"))
        assertTrue(isInstalledVersionAtLeast("1.10.0", "1.9.9"))
        assertFalse(isInstalledVersionAtLeast("1.2.5", "1.2.6"))
        assertFalse(isInstalledVersionAtLeast("1.2.5", "1.2.5.1"))
        assertFalse(isInstalledVersionAtLeast("1.2.5", null))
        assertFalse(isInstalledVersionAtLeast(null, "1.2.5"))
        assertFalse(isInstalledVersionAtLeast("dev", "1.2.5"))
    }
}
