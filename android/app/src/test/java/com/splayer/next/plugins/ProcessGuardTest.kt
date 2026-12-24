package com.splayer.next.plugins

import android.app.ApplicationExitInfo
import org.junit.Assert.assertEquals
import org.junit.Test

/** 进程退出原因文案测试 */
class ProcessGuardTest {
    @Test
    fun distinguishesPackageUpdateFromAbnormalRecycling() {
        assertEquals(
            "进程因应用更新重启",
            formatProcessExit(false, ApplicationExitInfo.REASON_PACKAGE_UPDATED),
        )
        assertEquals("进程异常终止（疑似被系统回收）", formatProcessExit(false, null))
        assertEquals("进程正常退出", formatProcessExit(true, null))
    }

    @Test
    fun formatsKnownSystemExitReasons() {
        assertEquals(
            "进程因用户操作退出",
            formatProcessExit(false, ApplicationExitInfo.REASON_USER_REQUESTED),
        )
        assertEquals(
            "进程因系统低内存被回收",
            formatProcessExit(false, ApplicationExitInfo.REASON_LOW_MEMORY),
        )
        assertEquals(
            "进程因 Java 异常崩溃",
            formatProcessExit(false, ApplicationExitInfo.REASON_CRASH),
        )
        assertEquals(
            "进程因原生代码崩溃",
            formatProcessExit(false, ApplicationExitInfo.REASON_CRASH_NATIVE),
        )
        assertEquals(
            "进程因无响应被系统终止",
            formatProcessExit(false, ApplicationExitInfo.REASON_ANR),
        )
    }

    @Test
    fun includesUnknownReasonCode() {
        assertEquals("进程异常终止（原因码 999）", formatProcessExit(false, 999))
    }
}
