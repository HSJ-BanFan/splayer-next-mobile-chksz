package com.splayer.next;

import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.PixelCopy;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.widget.ImageView;

import androidx.activity.EdgeToEdge;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.WebViewListener;
import com.splayer.next.plugins.SplayerAudioCapturePlugin;
import com.splayer.next.plugins.SplayerHttpPlugin;
import com.splayer.next.plugins.SplayerLibraryPlugin;
import com.splayer.next.plugins.SplayerLyricOverlayPlugin;
import com.splayer.next.plugins.SplayerPlaybackService;
import com.splayer.next.plugins.SplayerPlayerBridge;
import com.splayer.next.plugins.SplayerPlayerPlugin;
import com.splayer.next.plugins.SplayerStorePlugin;
import com.splayer.next.plugins.SplayerStoragePlugin;
import com.splayer.next.plugins.SplayerSystemPlugin;
import com.splayer.next.plugins.SplayerUpdatePlugin;
import com.splayer.next.plugins.SplayerWindowPlugin;

public class MainActivity extends BridgeActivity {

    private static final String TAG = "SplayerKeepalive";

    /** 渲染进程重建的最小间隔，避免渲染进程反复崩溃时无限重建 */
    private static final long RENDERER_RECREATE_MIN_INTERVAL_MS = 10_000L;

    /** 快照遮罩的兜底移除延时，渲染层信号丢失时也要把界面露出来 */
    private static final long STARTUP_MASK_TIMEOUT_MS = 8_000L;

    /** 快照按屏幕一半分辨率保存，过渡帧不需要细节，也避免后台长期占着整屏内存 */
    private static final int SNAPSHOT_SCALE = 2;

    /** 深色界面底色，与 index.html 内置启动层的底色一致 */
    private static final int SURFACE_DARK = 0xFF101014;

    /** 浅色界面底色，与 index.html 内置启动层的底色一致 */
    private static final int SURFACE_LIGHT = 0xFFF6F6F6;

    /** 参与安全区计算的插入类型：系统栏加刘海，沉浸式下刘海仍需让开 */
    private static final int SAFE_AREA_INSETS =
        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout();

    /** 退到后台时抓下的界面快照，界面重建后先盖住首帧白屏，进程存活即跟着保留 */
    private static Bitmap startupSnapshot;

    /** 渲染层是否要求隐藏系统栏，退到后台时临时恢复但保留这个要求 */
    private boolean immersive;

    /** 上次处理渲染进程死亡的时间戳 */
    private long rendererGoneAt;

    /** 渲染进程是否已经死亡，等回到前台再重建界面 */
    private boolean rendererGone;

    /** 界面是否处于前台可交互状态 */
    private boolean resumed;

    /** 通知点击带回来的更新进度标记，等界面可以交互时再转给更新插件 */
    private boolean pendingUpdateOpen;

    /** 当前挂着的快照遮罩 */
    private ImageView startupMask;

    /** 主线程延时队列，快照抓取回调与遮罩兜底都走这里 */
    private final Handler handler = new Handler(Looper.getMainLooper());

    private final Runnable startupMaskTimeout = this::dismissStartupMask;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // 插件必须在 super.onCreate 之前注册，Capacitor 才会在桥初始化时加载
        registerPlugin(SplayerStorePlugin.class);
        registerPlugin(SplayerStoragePlugin.class);
        registerPlugin(SplayerHttpPlugin.class);
        registerPlugin(SplayerPlayerPlugin.class);
        registerPlugin(SplayerLibraryPlugin.class);
        registerPlugin(SplayerLyricOverlayPlugin.class);
        registerPlugin(SplayerSystemPlugin.class);
        registerPlugin(SplayerAudioCapturePlugin.class);
        registerPlugin(SplayerWindowPlugin.class);
        registerPlugin(SplayerUpdatePlugin.class);
        super.onCreate(savedInstanceState);
        // 内容视图已经装好，这里设底色才不会被主题的 windowBackground 覆盖
        applySurfaceBackdrop();
        attachStartupMask();
        EdgeToEdge.enable(this);
        observeSystemBarInsets();
        applyFixedTextZoom();
        attachRendererKeepAlive();
        installRenderProcessGuard();
        installExternalLinkGuard();
        handleScriptImportIntent(getIntent(), savedInstanceState);
    }

    /**
     * 设置窗口与 WebView 的兜底底色
     * 说明：页面首帧画出来之前，窗口和 WebView 都以默认白底出现在屏幕上，界面重建时那一下白屏就是它们；
     * 换成与启动层一致的表面色后，即使没有快照也不会闪白
     */
    private void applySurfaceBackdrop() {
        int surface = surfaceColor();
        getWindow().setBackgroundDrawable(new ColorDrawable(surface));
        WebView webView = this.bridge != null ? this.bridge.getWebView() : null;
        if (webView != null) {
            webView.setBackgroundColor(surface);
        }
    }

    /**
     * 当前界面底色
     * 说明：主题色由页面自己决定，原生侧只能按系统明暗取与内置启动层相同的两组底色
     * @returns 深色或浅色的界面底色
     */
    private int surfaceColor() {
        int nightMode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return nightMode == Configuration.UI_MODE_NIGHT_YES ? SURFACE_DARK : SURFACE_LIGHT;
    }

    /**
     * 抓取当前界面快照，供重建后的界面盖住首帧白屏
     * 说明：界面回到后台后窗口就不可见，PixelCopy 拿不到内容，所以必须在还可见时抓；
     * 遮罩还挂着时屏幕上是上一次的快照，重复抓没有意义
     */
    private void captureStartupSnapshot() {
        if (this.startupMask != null) {
            return;
        }
        WebView webView = this.bridge != null ? this.bridge.getWebView() : null;
        if (webView == null || webView.getWidth() == 0 || webView.getHeight() == 0) {
            return;
        }
        View decor = getWindow().getDecorView();
        Bitmap frame = Bitmap.createBitmap(decor.getWidth(), decor.getHeight(), Bitmap.Config.ARGB_8888);
        PixelCopy.request(getWindow(), frame, result -> {
            if (result == PixelCopy.SUCCESS) {
                storeStartupSnapshot(frame);
                return;
            }
            // 抓不到就丢掉旧快照，省得下次重建拿一张过期画面冒充界面
            Log.w(TAG, "界面快照抓取失败 result=" + result);
            frame.recycle();
            recycleStartupSnapshot();
        }, this.handler);
    }

    /**
     * 缩小并保存快照
     * 说明：整屏 ARGB 在后台要占十几 MB，而这张位图只在重建时顶一瞬，先缩到一半再顶替旧快照
     * @param frame - PixelCopy 抓到的整屏画面，本方法负责回收
     */
    private void storeStartupSnapshot(Bitmap frame) {
        Bitmap scaled = Bitmap.createScaledBitmap(
            frame,
            frame.getWidth() / SNAPSHOT_SCALE,
            frame.getHeight() / SNAPSHOT_SCALE,
            true);
        frame.recycle();
        recycleStartupSnapshot();
        startupSnapshot = scaled;
    }

    /**
     * 把快照盖到 WebView 上层，并起兜底计时
     * 说明：Activity 重建后 Capacitor 要重新加载整个页面，首帧出来之前先用旧画面顶着；
     * 遮罩不设点击也不取焦点，触摸照旧落到下面的 WebView 上
     */
    private void attachStartupMask() {
        Bitmap snapshot = startupSnapshot;
        if (snapshot == null || this.bridge == null) {
            return;
        }
        ViewGroup container = (ViewGroup) this.bridge.getWebView().getParent();
        ImageView mask = new ImageView(this);
        mask.setImageBitmap(snapshot);
        // 横竖屏切换后快照比例会和当前窗口不同，居中显示不拉伸
        mask.setScaleType(ImageView.ScaleType.FIT_CENTER);
        container.addView(
            mask,
            new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        this.startupMask = mask;
        this.handler.postDelayed(this.startupMaskTimeout, STARTUP_MASK_TIMEOUT_MS);
    }

    /**
     * 撤掉快照遮罩并释放位图
     * 说明：渲染层首屏就绪或已给出失败页时调用，兜底计时到点也走这里；位图放掉后不再保留，下次退到后台重新抓
     */
    public void dismissStartupMask() {
        this.handler.removeCallbacks(this.startupMaskTimeout);
        ImageView mask = this.startupMask;
        if (mask != null) {
            this.startupMask = null;
            ((ViewGroup) mask.getParent()).removeView(mask);
            mask.setImageDrawable(null);
        }
        recycleStartupSnapshot();
    }

    /** 释放快照位图，内存纪律要求这类整屏位图用完立刻回收 */
    private static void recycleStartupSnapshot() {
        Bitmap snapshot = startupSnapshot;
        if (snapshot == null) {
            return;
        }
        startupSnapshot = null;
        snapshot.recycle();
    }

    /**
     * 外链兜底
     * 说明：主框架一旦在同一个 WebView 里加载第三方页面，Vue 界面就被整页替换且返回键失效，
     * 这里把所有主框架上的非本站 http(s) 导航交给系统浏览器，其余仍走 Capacitor 默认处理
     */
    private void installExternalLinkGuard() {
        if (this.bridge == null) {
            return;
        }
        Uri localUrl = Uri.parse(this.bridge.getLocalUrl());
        String appHost = localUrl.getHost() != null ? localUrl.getHost() : "localhost";
        this.bridge.setWebViewClient(new BridgeWebViewClient(this.bridge) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                if (!request.isForMainFrame() || !isExternalHttpUrl(target, appHost)) {
                    return super.shouldOverrideUrlLoading(view, request);
                }
                SplayerSystemPlugin.openExternalUrl(MainActivity.this, target.toString());
                // 无论系统浏览器是否拉起成功都要拦住，否则外链仍会占用主 WebView
                return true;
            }
        });
    }

    /**
     * 判断是否属于要交给系统浏览器的外链
     * @param url - 待判定的地址
     * @param appHost - App 自身页面的主机名（Android 为 localhost）
     * @returns 主框架上的非本站 http(s) 地址为 true
     */
    private static boolean isExternalHttpUrl(Uri url, String appHost) {
        String scheme = url.getScheme();
        if (!"http".equals(scheme) && !"https".equals(scheme)) {
            return false;
        }
        String host = url.getHost();
        if (host == null) {
            return false;
        }
        return !host.equals(appHost) && !"localhost".equals(host) && !"127.0.0.1".equals(host);
    }

    /**
     * 渲染进程死亡兜底
     * 说明：WebViewClient 的 onRenderProcessGone 不返回 true 时，Chromium 会把宿主进程当作已崩溃并直接杀掉，
     * 用户的机器上表现为切到别的应用瞬间停播、通知栏按键失灵、再回来整页重载，这里接管事件并重建界面保住进程
     */
    private void installRenderProcessGuard() {
        if (this.bridge == null) {
            return;
        }
        this.bridge.addWebViewListener(new WebViewListener() {
            @Override
            public boolean onRenderProcessGone(WebView webView, RenderProcessGoneDetail detail) {
                handleRenderProcessGone(detail != null && detail.didCrash());
                return true;
            }
        });
    }

    /**
     * 渲染进程死亡后的处置：记日志、标记待重建
     * 说明：音频在服务里，界面死掉不该带走播放；不可见时先只标记，等回到前台再重建，
     * 可见时立刻重建；渲染进程连续崩溃时按最小间隔跳过重建，避免无限重启
     * @param didCrash - 渲染进程是否为崩溃退出（false 表示被系统回收）
     */
    private void handleRenderProcessGone(boolean didCrash) {
        long now = System.currentTimeMillis();
        this.rendererGone = true;
        Log.w(TAG, "渲染进程已退出 didCrash=" + didCrash);
        com.splayer.next.plugins.ProcessGuard.note(this, "渲染进程退出 didCrash=" + didCrash);
        if (now - this.rendererGoneAt < RENDERER_RECREATE_MIN_INTERVAL_MS) {
            return;
        }
        this.rendererGoneAt = now;
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed() || !this.resumed) {
                return;
            }
            rebuildRenderer();
        });
    }

    /** 换掉死掉的 WebView，原生播放不受影响 */
    private void rebuildRenderer() {
        this.rendererGone = false;
        recreate();
    }

    /**
     * 挂上会话状态监听
     * 说明：音频在服务里活着不代表界面能用，自动下一曲、通知栏歌词、收藏写回都由渲染层推送，
     * 渲染进程一旦被回收，后台能播完这一首但接不上下一首，暂停后回前台还要整页重载
     */
    private void attachRendererKeepAlive() {
        RendererKeepAlive.attach(this::applyRendererPriority);
    }

    /**
     * 按会话状态调整渲染进程的回收策略
     * 说明：会话还在就不允许系统回收渲染进程，界面活着这些链路才齐全；
     * 会话结束（播放器回到 IDLE 或服务销毁）仍标成可牺牲，系统清理内存时先杀界面而不是整个进程
     * @param sessionAlive - 是否还有已加载的播放会话
     * @param state - 播放器状态名，只用于日志
     */
    private void applyRendererPriority(boolean sessionAlive, String state) {
        WebView webView = this.bridge != null ? this.bridge.getWebView() : null;
        if (webView == null) {
            return;
        }
        Log.i(TAG, "渲染进程保活 sessionAlive=" + sessionAlive + " state=" + state);
        webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, !sessionAlive);
    }

    /**
     * 固定 WebView 字体缩放
     * 说明：系统字体放大后 WebView 会把文字整体放大，固定行高与按钮会被撑破并换行，这里锁定为 100%
     */
    private void applyFixedTextZoom() {
        WebView webView = this.bridge != null ? this.bridge.getWebView() : null;
        if (webView == null) {
            return;
        }
        webView.getSettings().setTextZoom(100);
    }

    @Override
    public void onResume() {
        super.onResume();
        this.resumed = true;
        flushPendingUpdateOpen();
        // 焦点中断后的自动续播不能依赖渲染进程是否存活，WebView 重建前也要先补一次检查
        SplayerPlaybackService playback = SplayerPlayerBridge.INSTANCE.getService();
        if (playback != null) {
            playback.onAppForeground();
        }
        if (this.rendererGone) {
            rebuildRenderer();
            return;
        }
        // onPause 时为了不让桌面看到状态栏缺失已临时恢复，回到前台再按渲染层的要求隐藏
        if (this.immersive) {
            applySystemBarVisibility(true);
        }
        // 页面可能重新加载过，回到前台时重新下发一次安全区
        WebView webView = this.bridge != null ? this.bridge.getWebView() : null;
        if (webView != null) {
            webView.post(() -> pushInsetVars(webView));
        }
    }

    @Override
    public void onPause() {
        this.resumed = false;
        captureStartupSnapshot();
        // 退到后台先恢复系统栏，否则回到桌面或其他应用会看到状态栏消失
        if (this.immersive) {
            applySystemBarVisibility(false);
        }
        SplayerPlaybackService playback = SplayerPlayerBridge.INSTANCE.getService();
        if (playback != null) {
            playback.onAppBackground();
        }
        super.onPause();
    }

    @Override
    public void onDestroy() {
        // 遮罩兜底会持有界面，销毁后不能再让它触发
        this.handler.removeCallbacks(this.startupMaskTimeout);
        // 桥销毁后 WebView 跟着销毁，监听留着会往已释放的 WebView 写优先级
        RendererKeepAlive.detach();
        super.onDestroy();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // 点击下载通知会带上这个标记，界面还没就绪时先记下来，等回到前台再转给插件
        if (intent != null && intent.getBooleanExtra(SplayerUpdatePlugin.EXTRA_OPEN_PROGRESS, false)) {
            this.pendingUpdateOpen = true;
        }
        flushPendingUpdateOpen();
        handleScriptImportIntent(intent, null);
        // 后续 getIntent() 取到的应当是最新一次打开请求，避免重建界面时又处理一遍
        setIntent(intent);
    }

    /**
     * 把攒下的通知点击标记交给更新插件
     * 说明：JS 侧还没挂监听时插件会把标记存成一次性的，等渲染层调 consumeOpenRequest 来取
     */
    private void flushPendingUpdateOpen() {
        if (!this.pendingUpdateOpen || this.bridge == null) {
            return;
        }
        this.pendingUpdateOpen = false;
        SplayerUpdatePlugin.onOpenRequested();
    }

    /**
     * 受理系统「打开方式」送来的脚本
     * 说明：界面重建（旋转屏幕、UI 模式切换）时拿到的是同一个 intent，再处理会把脚本装两遍，
     * 所以只在 savedInstanceState 为空时处理；脚本文本由原生读出交给渲染层，仍走既有的安装流程
     * @param intent - 拉起本界面的 intent，可能为空
     * @param savedInstanceState - 界面重建时的状态，非空说明不是新的打开请求
     */
    private void handleScriptImportIntent(Intent intent, Bundle savedInstanceState) {
        if (savedInstanceState != null || intent == null
            || !Intent.ACTION_VIEW.equals(intent.getAction())) {
            return;
        }
        Uri data = intent.getData();
        if (data == null) {
            return;
        }
        PendingScriptImport.accept(this, data);
        SplayerSystemPlugin.onScriptImportRequested();
    }

    /**
     * 切换沉浸式：进入全屏播放页时隐藏状态栏与导航栏，退出时恢复
     * 说明：渲染层的要求记在 immersive 上，系统栏可见性另行切换，避免退到后台恢复后回前台忘记隐藏
     * @param hidden - 是否隐藏系统栏
     */
    public void setImmersive(boolean hidden) {
        this.immersive = hidden;
        applySystemBarVisibility(hidden);
        View root = getWindow().getDecorView();
        ViewCompat.requestApplyInsets(root);
        WebView webView = this.bridge != null ? this.bridge.getWebView() : null;
        if (webView != null) {
            webView.post(() -> pushInsetVars(webView));
        }
    }

    /**
     * 改系统栏可见性，允许从屏幕边缘上滑临时唤出
     * @param hidden - 是否隐藏
     */
    private void applySystemBarVisibility(boolean hidden) {
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setSystemBarsBehavior(
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        if (hidden) {
            controller.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars());
        }
    }

    /**
     * 监听系统栏尺寸并换算成 CSS 变量下发给页面
     * 说明：Android WebView 的 env(safe-area-inset-*) 多数机型恒为 0，
     * 只靠 CSS 会让内容顶到状态栏下，因此把真实插入值写成 --safe-top / --safe-bottom
     */
    private void observeSystemBarInsets() {
        View root = getWindow().getDecorView();
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, windowInsets) -> {
            Insets bars = windowInsets.getInsets(SAFE_AREA_INSETS);
            WebView webView = this.bridge != null ? this.bridge.getWebView() : null;
            if (webView != null) {
                webView.post(() -> applyInsetVars(webView, bars));
            }
            return windowInsets;
        });
        ViewCompat.requestApplyInsets(root);
    }

    /**
     * 把插入值写入 WebView 的 CSS 变量
     * @param webView - 承载页面的 WebView
     * @param bars - 系统栏与刘海插入值（单位 px）
     */
    private void applyInsetVars(WebView webView, Insets bars) {
        Insets resolved = resolveBarInsets(bars);
        float density = getResources().getDisplayMetrics().density;
        int top = Math.round(resolved.top / density);
        int bottom = Math.round(resolved.bottom / density);
        String js = "document.documentElement.style.setProperty('--safe-top','" + top + "px');"
            + "document.documentElement.style.setProperty('--safe-bottom','" + bottom + "px');";
        webView.evaluateJavascript(js, null);
    }

    /**
     * 插入值兜底
     * 说明：多数机型首帧拿不到 root insets，全 0 时按系统资源推算；
     * 但沉浸式下全 0 是系统栏真的隐藏了，此时再兜底会在全屏播放页顶出一块空白
     * @param bars - 系统栏与刘海插入值
     * @returns 实际要写入 CSS 变量的插入值
     */
    private Insets resolveBarInsets(Insets bars) {
        if (this.immersive || bars.top > 0 || bars.bottom > 0) {
            return bars;
        }
        return fallbackBarInsets();
    }

    /** 页面重新加载后用当前记录的插入值再下发一次 */
    private void pushInsetVars(WebView webView) {
        WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(getWindow().getDecorView());
        Insets bars = insets == null ? Insets.of(0, 0, 0, 0) : insets.getInsets(SAFE_AREA_INSETS);
        applyInsetVars(webView, bars);
    }

    /**
     * 系统栏兜底尺寸
     * 说明：个别机型在首帧拿不到 root insets，此时按系统资源推算，避免安全区恒为 0
     * @returns 系统栏与导航栏高度（单位 px）
     */
    private Insets fallbackBarInsets() {
        int statusId = getResources().getIdentifier("status_bar_height", "dimen", "android");
        int navId = getResources().getIdentifier("navigation_bar_height", "dimen", "android");
        int top = statusId > 0 ? getResources().getDimensionPixelSize(statusId) : 0;
        int bottom = navId > 0 ? getResources().getDimensionPixelSize(navId) : 0;
        return Insets.of(0, top, 0, bottom);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        // 状态栏可见性变化后重新下发，避免安全区停在旧值
        WebView webView = this.bridge != null ? this.bridge.getWebView() : null;
        if (hasFocus && webView != null) {
            webView.post(() -> pushInsetVars(webView));
        }
    }

    @Override
    public void onBackPressed() {
        // 返回键交给渲染层处理：依次关闭弹层、收起全屏播放、回退路由，最后退出应用
        if (this.bridge == null || this.bridge.getWebView() == null) {
            super.onBackPressed();
            return;
        }
        this.bridge.triggerWindowJSEvent("splayerBack");
    }
}
