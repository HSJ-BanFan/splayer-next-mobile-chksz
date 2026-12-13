package com.splayer.next.plugins

import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.splayer.next.MainActivity

/**
 * 窗口插件
 *
 * 全屏播放页要隐藏状态栏与导航栏，Capacitor 本体没有这个能力，而系统栏消失又会改变安全区插入值，
 * 因此真正的切换放在 MainActivity，由它同时修正下发给页面的 --safe-top / --safe-bottom
 */
@CapacitorPlugin(name = "SplayerWindow")
class SplayerWindowPlugin : Plugin() {
    /**
     * 隐藏或显示系统栏
     * @param call - 参数 hidden 为 true 时进入沉浸式，重复调用幂等
     */
    @PluginMethod
    fun setImmersive(call: PluginCall) {
        val hidden = call.getBoolean("hidden") ?: false
        val host = activity
        if (host !is MainActivity) {
            call.reject("窗口能力仅支持主 Activity")
            return
        }
        host.runOnUiThread {
            host.setImmersive(hidden)
            call.resolve()
        }
    }

    /**
     * 撤掉界面重建时盖在 WebView 上的快照遮罩
     * @param call - 无参数，渲染层首屏就绪或已给出失败页时调用
     */
    @PluginMethod
    fun dismissStartupMask(call: PluginCall) {
        val host = activity
        if (host !is MainActivity) {
            call.reject("窗口能力仅支持主 Activity")
            return
        }
        host.runOnUiThread {
            host.dismissStartupMask()
            call.resolve()
        }
    }
}
