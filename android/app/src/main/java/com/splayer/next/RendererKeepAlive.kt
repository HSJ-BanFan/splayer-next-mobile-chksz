package com.splayer.next

/**
 * 渲染进程保活开关
 *
 * 音频在播放服务里，但自动下一曲、通知栏歌词、收藏写回、桌面歌词文本全部由页面渲染进程推送。
 * WebView 默认允许系统在页面不可见时回收渲染进程，只要会话还在，后续操作就会失效，
 * 回到前台还得整页重载、悬浮歌词还会被关掉。播放服务据此把会话状态告诉界面，由界面决定是否放弃渲染进程
 */
object RendererKeepAlive {
    /** 会话状态监听，由界面实现 */
    interface Listener {
        /**
         * 会话保活状态变化
         * @param sessionAlive - 是否还有已加载的播放会话
         * @param state - 播放器状态名，随日志一起打印便于真机核对
         */
        fun onSessionAliveChanged(sessionAlive: Boolean, state: String)
    }

    /** 是否还有已加载的会话，播放服务是唯一的写入方 */
    @Volatile
    private var sessionAlive = false

    /** 最近一次的播放器状态名，界面注册时一并带过去 */
    @Volatile
    private var state = "IDLE"

    /** 界面注册的监听，界面销毁后置空 */
    @Volatile
    private var listener: Listener? = null

    /**
     * 界面注册监听并立即同步一次当前会话状态
     * @param listener - 会话状态监听
     */
    @JvmStatic
    fun attach(listener: Listener) {
        this.listener = listener
        listener.onSessionAliveChanged(sessionAlive, state)
    }

    /** 界面销毁时注销监听 */
    @JvmStatic
    fun detach() {
        listener = null
    }

    /**
     * 播放服务在播放器状态变化时调用
     * @param sessionAlive - 是否还有已加载的播放会话
     * @param state - 播放器状态名
     */
    @JvmStatic
    fun update(sessionAlive: Boolean, state: String) {
        this.state = state
        if (this.sessionAlive == sessionAlive) {
            return
        }
        this.sessionAlive = sessionAlive
        listener?.onSessionAliveChanged(sessionAlive, state)
    }
}
