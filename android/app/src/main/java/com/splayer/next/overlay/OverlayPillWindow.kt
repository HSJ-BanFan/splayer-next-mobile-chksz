package com.splayer.next.overlay

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.animation.LinearInterpolator
import kotlin.math.ceil
import kotlin.math.min

/**
 * 独立的底部胶囊提示窗
 *
 * 锁定反馈只新增一个不可触摸、不可聚焦的提示窗，歌词窗的尺寸、位置、字词排版与滚动都不参与；
 * 胶囊淡出后整窗移除，不会在歌词窗口上留下临时全屏几何
 * @param appContext - 应用上下文
 */
internal class OverlayPillWindow(private val appContext: Context) : View(appContext) {
    private companion object {
        /** 日志标签 */
        const val TAG = "LyricOverlayPill"

        /** 胶囊与歌词窗的命中余量解耦，距屏幕底部固定抬高以避开手势条 */
        const val BOTTOM_DP = 96f

        /** 胶囊文字大小、内边距、圆角与底色 */
        const val TEXT_SP = 14f
        const val PADDING_H_DP = 14f
        const val PADDING_V_DP = 8f
        const val RADIUS_DP = 18f
        const val BACKGROUND_COLOR = 0xB3202020.toInt()
        const val TEXT_COLOR = 0xFFF5F5F5.toInt()

        /** 淡入、停留与淡出时长 */
        const val FADE_IN_MS = 120L
        const val STAY_MS = 1500L
        const val FADE_OUT_MS = 150L
    }

    private val windowManager = appContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val handler = Handler(Looper.getMainLooper())
    private val density = resources.displayMetrics.density
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = TEXT_COLOR
        textSize = TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_SP,
            TEXT_SP,
            resources.displayMetrics,
        )
        typeface = Typeface.create(Typeface.DEFAULT, Typeface.NORMAL)
    }
    private val background = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = RADIUS_DP * density
        setColor(BACKGROUND_COLOR)
    }
    private var rawText = ""
    private var displayText = ""
    private var displayTextWidth = 0f
    private var laidOutScreenWidth = -1
    private var attached = false
    private var endAction: (() -> Unit)? = null

    /** 只做整体淡入淡出，胶囊相对屏幕的位置保持不动 */
    private val animator = ValueAnimator.ofFloat(0f, 1f).apply {
        interpolator = LinearInterpolator()
        addUpdateListener { animation ->
            alpha = (animation.animatedValue as Float).coerceIn(0f, 1f)
        }
        addListener(object : AnimatorListenerAdapter() {
            override fun onAnimationEnd(animation: Animator) {
                val action = endAction
                endAction = null
                action?.invoke()
            }
        })
    }

    /** 停留到点后开始淡出 */
    private val fadeOutAction = Runnable { fadeOut() }

    /**
     * 显示底部胶囊，重复调用只替换文案并重新计时
     * @param raw - 完整提示文案
     */
    fun show(raw: String) {
        if (raw.isBlank()) return
        if (!attached) {
            val params = WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                    WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT,
            ).apply {
                gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
                y = (BOTTOM_DP * density).toInt()
            }
            if (runCatching { windowManager.addView(this, params) }.isFailure) {
                Log.w(TAG, "胶囊提示窗添加失败")
                return
            }
            attached = true
        }
        handler.removeCallbacks(fadeOutAction)
        // 淡出中再次展示时不能把动画取消回调当成已淡出，否则新提示刚开始就会被移除
        endAction = null
        animator.cancel()
        rawText = raw
        laidOutScreenWidth = -1
        alpha = 0f
        requestLayout()
        animator.setFloatValues(0f, 1f)
        animator.duration = FADE_IN_MS
        animator.start()
        handler.postDelayed(fadeOutAction, FADE_IN_MS + STAY_MS)
    }

    /** 立即结束动画并移除提示窗 */
    fun dismissNow() {
        handler.removeCallbacks(fadeOutAction)
        endAction = null
        animator.cancel()
        if (!attached) return
        attached = false
        runCatching { windowManager.removeView(this) }
            .onFailure { Log.w(TAG, "胶囊提示窗移除失败", it) }
        rawText = ""
        displayText = ""
        displayTextWidth = 0f
        laidOutScreenWidth = -1
    }

    /** 淡出结束后移除提示窗 */
    private fun fadeOut() {
        if (!attached) return
        animator.cancel()
        endAction = { dismissNow() }
        animator.setFloatValues(alpha, 0f)
        animator.duration = FADE_OUT_MS
        animator.start()
    }

    /**
     * 按当前屏幕宽度截断胶囊文案
     * @param screenWidthPx - 屏幕宽度，px
     */
    private fun layoutText(screenWidthPx: Int) {
        laidOutScreenWidth = screenWidthPx
        val maxWidth = OverlayPillPolicy.maxWidthPx(screenWidthPx)
        val padH = PADDING_H_DP * density
        displayText = OverlayPillPolicy.ellipsize(
            rawText,
            maxWidth - padH * 2,
            { paint.measureText(it) },
        )
        displayTextWidth = paint.measureText(displayText)
    }

    /**
     * 按文案测量胶囊尺寸，超宽时沿用策略截断
     * @param widthMeasureSpec - 窗口宽度测量规格
     * @param heightMeasureSpec - 窗口高度测量规格
     */
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val screenWidth = resources.displayMetrics.widthPixels
        if (laidOutScreenWidth != screenWidth) layoutText(screenWidth)
        val padH = PADDING_H_DP * density
        val padV = PADDING_V_DP * density
        val maxWidth = OverlayPillPolicy.maxWidthPx(screenWidth).toFloat()
        val desiredWidth = ceil(min(maxWidth, displayTextWidth + padH * 2)).toInt()
        val metrics = paint.fontMetrics
        val desiredHeight = ceil(metrics.descent - metrics.ascent + padV * 2).toInt()
        setMeasuredDimension(
            resolveSize(desiredWidth, widthMeasureSpec),
            resolveSize(desiredHeight, heightMeasureSpec),
        )
    }

    /**
     * 绘制圆角胶囊底板与单行提示文案
     * @param canvas - 胶囊画布
     */
    override fun onDraw(canvas: Canvas) {
        val padH = PADDING_H_DP * density
        val padV = PADDING_V_DP * density
        background.setBounds(0, 0, width, height)
        background.draw(canvas)
        val baseline = padV - paint.fontMetrics.ascent
        canvas.drawText(displayText, padH, baseline, paint)
    }

    /** 窗口被移除时停止提示计时与动画，避免残留回调操作已移除的窗口 */
    override fun onDetachedFromWindow() {
        handler.removeCallbacks(fadeOutAction)
        endAction = null
        animator.cancel()
        attached = false
        super.onDetachedFromWindow()
    }
}
